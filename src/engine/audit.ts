import {
  createCipheriv,
  createDecipheriv,
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';

export const GENESIS_PREV_HASH = '0'.repeat(64);

/**
 * Deterministic RFC 8785 Canonical JSON (JCS) serializer (sorted object keys, no whitespace).
 */
export function toJcsString(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => toJcsString(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${toJcsString(v)}`).join(',')}}`;
}

export interface AuditChainRecord {
  id: number;
  orgId: string;
  action: string;
  actorId: string;
  entityId: string;
  createdAtUtc: string;
  prevHash: string;
  entryHash: string;
  entryJcs: string;
}

export function computeAuditEntryHash(orgId: string, prevHash: string, entryJcs: string): string {
  return createHash('sha256')
    .update(`reconops-audit-v2.1|${orgId}|${prevHash}|${entryJcs}`)
    .digest('hex');
}

export function verifyTenantAuditChain(
  orgId: string,
  records: AuditChainRecord[],
): { valid: boolean; checked: number; reason: string | null } {
  let expectedPrev = GENESIS_PREV_HASH;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.orgId !== orgId) {
      return { valid: false, checked: i, reason: `Record #${rec.id} orgId mismatch` };
    }
    if (rec.prevHash !== expectedPrev) {
      return { valid: false, checked: i, reason: `Record #${rec.id} broken prev_hash link` };
    }
    const recomputed = computeAuditEntryHash(orgId, rec.prevHash, rec.entryJcs);
    if (recomputed !== rec.entryHash) {
      return { valid: false, checked: i, reason: `Record #${rec.id} entry_hash tampered` };
    }
    expectedPrev = rec.entryHash;
  }
  return { valid: true, checked: records.length, reason: null };
}

/**
 * RFC 6962 odd-promotion Merkle Tree root over audit entry hashes.
 */
export function computeMerkleRootHex(leavesHex: string[]): string {
  if (leavesHex.length === 0) {
    return createHash('sha256').update('reconops-empty-merkle').digest('hex');
  }
  let level: Buffer[] = leavesHex.map((leaf) =>
    createHash('sha256').update(Buffer.concat([Buffer.from([0x00]), Buffer.from(leaf, 'utf8')])).digest(),
  );
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) {
        next.push(
          createHash('sha256')
            .update(Buffer.concat([Buffer.from([0x01]), level[i], level[i + 1]]))
            .digest(),
        );
      } else {
        // Odd leaf promoted directly without duplicating (RFC 6962)
        next.push(level[i]);
      }
    }
    level = next;
  }
  return level[0].toString('hex');
}

export interface SignedMerkleCheckpoint {
  checkpointSeq: number;
  orgId: string;
  treeSize: number;
  prevRootHex: string;
  merkleRootHex: string;
  signatureHex: string;
  signedAtUtc: string;
  verified: boolean;
}

export interface Ed25519Keyring {
  privateKey: KeyObject;
  publicKey: KeyObject;
  publicKeyFingerprint: string;
}

export function createEd25519Keyring(): Ed25519Keyring {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pubDer = publicKey.export({ format: 'der', type: 'spki' });
  const publicKeyFingerprint = createHash('sha256').update(pubDer).digest('hex').slice(0, 16);
  return { privateKey, publicKey, publicKeyFingerprint };
}

export function signMerkleCheckpoint(
  keyring: Ed25519Keyring,
  orgId: string,
  checkpointSeq: number,
  treeSize: number,
  prevRootHex: string,
  merkleRootHex: string,
): SignedMerkleCheckpoint {
  const payload = Buffer.from(
    `reconops-merkle-v2.1|${orgId}|${checkpointSeq}|${treeSize}|${prevRootHex}|${merkleRootHex}`,
    'utf8',
  );
  const sig = cryptoSign(null, payload, keyring.privateKey);
  const verified = cryptoVerify(null, payload, keyring.publicKey, sig);
  return {
    checkpointSeq,
    orgId,
    treeSize,
    prevRootHex,
    merkleRootHex,
    signatureHex: sig.toString('hex'),
    signedAtUtc: new Date().toISOString(),
    verified,
  };
}

export function verifyMerkleCheckpoint(
  keyring: Ed25519Keyring,
  ckpt: SignedMerkleCheckpoint,
): boolean {
  const payload = Buffer.from(
    `reconops-merkle-v2.1|${ckpt.orgId}|${ckpt.checkpointSeq}|${ckpt.treeSize}|${ckpt.prevRootHex}|${ckpt.merkleRootHex}`,
    'utf8',
  );
  return cryptoVerify(null, payload, keyring.publicKey, Buffer.from(ckpt.signatureHex, 'hex'));
}

export interface EncryptedLuaScript {
  scriptId: string;
  slug: string;
  scriptKind: string;
  keyVersion: number;
  scriptRevision: number;
  nonceHex: string;
  ciphertextHex: string;
  authTagHex: string;
  plaintextDigestHex: string;
  updatedBy: string;
  updatedAt: string;
}

export class ScriptVault {
  private readonly masterKey: Buffer;
  public readonly keyVersion: number;

  constructor(keyVersion = 1, keyMaterialHex?: string) {
    this.keyVersion = keyVersion;
    this.masterKey = keyMaterialHex
      ? createHash('sha256').update(keyMaterialHex).digest()
      : createHash('sha256').update('reconops-v2.1-dev-master-key-ring').digest();
  }

  private buildAad(orgId: string, scriptId: string, keyVersion: number, revision: number): Buffer {
    return Buffer.from(`${orgId}|${scriptId}|kv=${keyVersion}|rev=${revision}`, 'utf8');
  }

  encrypt(
    orgId: string,
    scriptId: string,
    slug: string,
    scriptKind: string,
    revision: number,
    source: string,
    updatedBy: string,
  ): EncryptedLuaScript {
    const nonce = randomBytes(12);
    const aad = this.buildAad(orgId, scriptId, this.keyVersion, revision);
    const cipher = createCipheriv('aes-256-gcm', this.masterKey, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(source, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const plaintextDigestHex = createHash('sha256').update(source, 'utf8').digest('hex');

    return {
      scriptId,
      slug,
      scriptKind,
      keyVersion: this.keyVersion,
      scriptRevision: revision,
      nonceHex: nonce.toString('hex'),
      ciphertextHex: ciphertext.toString('hex'),
      authTagHex: authTag.toString('hex'),
      plaintextDigestHex,
      updatedBy,
      updatedAt: new Date().toISOString(),
    };
  }

  decrypt(orgId: string, blob: EncryptedLuaScript): string {
    const aad = this.buildAad(orgId, blob.scriptId, blob.keyVersion, blob.scriptRevision);
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.masterKey,
      Buffer.from(blob.nonceHex, 'hex'),
    );
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(blob.authTagHex, 'hex'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(blob.ciphertextHex, 'hex')),
      decipher.final(),
    ]);
    return plain.toString('utf8');
  }
}
