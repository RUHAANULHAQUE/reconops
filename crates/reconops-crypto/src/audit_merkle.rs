//! Per-tenant BLAKE3/SHA-256 audit hash chaining, 64-bit PostgreSQL advisory lock key derivation,
//! RFC 6962 domain-separated Merkle trees (odd-node promotion), and Ed25519 chained checkpoints.

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

pub const GENESIS_PREV_HASH: &str = "GENESIS";
const AUDIT_DOMAIN: &[u8] = b"RECONOPS_AUDIT_V2.1";
const LOCK_DOMAIN: &[u8] = b"reconops-audit-lock-v2";
const CKPT_DOMAIN: &[u8] = b"RECONOPS_MERKLE_CKPT_V2";

#[derive(Debug, Error, PartialEq, Eq)]
pub enum AuditCryptoError {
    #[error("empty merkle leaf slice cannot build a checkpoint root")]
    EmptyTree,
    #[error("leaf index {index} out of bounds for tree size {tree_size}")]
    LeafOutOfBounds { index: usize, tree_size: usize },
    #[error("broken audit hash chain at entry #{id}: {reason}")]
    BrokenHashChain { id: i64, reason: String },
    #[error("invalid Ed25519 verifying key bytes")]
    InvalidPublicKey,
    #[error("invalid Ed25519 signature bytes")]
    InvalidSignature,
    #[error("Ed25519 signature verification failed on checkpoint seq={seq}")]
    SignatureVerificationFailed { seq: u64 },
    #[error("broken checkpoint chain at seq={seq}: expected prev_merkle_root mismatch")]
    BrokenCheckpointChain { seq: u64 },
    #[error("non-monotonic checkpoint sequence at seq={seq}")]
    NonMonotonicCheckpointSeq { seq: u64 },
}

/// Computes the deterministic per-tenant audit entry hash over canonical RFC 8785 JCS text:
/// `BLAKE3("RECONOPS_AUDIT_V2.1" || org_id_16B || prev_hash_bytes || SHA256(entry_jcs))`
pub fn compute_audit_entry_hash(org_id: Uuid, prev_hash: &str, entry_jcs: &str) -> String {
    let jcs_sha = Sha256::digest(entry_jcs.as_bytes());
    let mut hasher = blake3::Hasher::new();
    hasher.update(AUDIT_DOMAIN);
    hasher.update(org_id.as_bytes());
    hasher.update(prev_hash.as_bytes());
    hasher.update(&jcs_sha);
    hasher.finalize().to_hex().to_string()
}

/// Derives a collision-resistant 64-bit two-argument PostgreSQL advisory lock key pair `(k1, k2)`
/// scoped strictly per `org_id` for `SELECT pg_advisory_xact_lock($1, $2)`.
pub fn derive_org_advisory_lock_keys(org_id: Uuid) -> (i32, i32) {
    let mut hasher = blake3::Hasher::new();
    hasher.update(LOCK_DOMAIN);
    hasher.update(org_id.as_bytes());
    let digest = hasher.finalize();
    let b = digest.as_bytes();
    let k1 = i32::from_be_bytes([b[0], b[1], b[2], b[3]]);
    let k2 = i32::from_be_bytes([b[4], b[5], b[6], b[7]]);
    (k1, k2)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditChainRecord {
    pub id: i64,
    pub org_id: Uuid,
    pub prev_hash: String,
    pub entry_hash: String,
    pub entry_jcs: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditChainVerification {
    pub valid: bool,
    pub checked: usize,
    pub broken_at_id: Option<i64>,
    pub reason: Option<String>,
}

/// Verifies a single tenant's ordered audit log hash chain from `GENESIS`.
pub fn verify_tenant_audit_chain(
    org_id: Uuid,
    rows: &[AuditChainRecord],
) -> AuditChainVerification {
    let mut expected_prev = GENESIS_PREV_HASH.to_string();
    for (idx, row) in rows.iter().enumerate() {
        if row.org_id != org_id {
            return AuditChainVerification {
                valid: false,
                checked: idx + 1,
                broken_at_id: Some(row.id),
                reason: Some(format!("cross-tenant org_id mismatch at entry #{}", row.id)),
            };
        }
        if row.prev_hash != expected_prev {
            return AuditChainVerification {
                valid: false,
                checked: idx + 1,
                broken_at_id: Some(row.id),
                reason: Some(format!(
                    "prev_hash link mismatch at entry #{} (expected {}, got {})",
                    row.id,
                    &expected_prev[..expected_prev.len().min(12)],
                    &row.prev_hash[..row.prev_hash.len().min(12)]
                )),
            };
        }
        let recomputed = compute_audit_entry_hash(org_id, &row.prev_hash, &row.entry_jcs);
        if row.entry_hash != recomputed {
            return AuditChainVerification {
                valid: false,
                checked: idx + 1,
                broken_at_id: Some(row.id),
                reason: Some(format!(
                    "entry_hash mismatch at entry #{} — canonical JCS payload tampered",
                    row.id
                )),
            };
        }
        expected_prev = row.entry_hash.clone();
    }
    AuditChainVerification {
        valid: true,
        checked: rows.len(),
        broken_at_id: None,
        reason: None,
    }
}

/// RFC 6962 domain-separated leaf hash: `BLAKE3(0x00 || leaf_bytes)`.
pub fn merkle_leaf_hash(leaf_bytes: &[u8]) -> [u8; 32] {
    let mut h = blake3::Hasher::new();
    h.update(&[0x00]);
    h.update(leaf_bytes);
    *h.finalize().as_bytes()
}

/// RFC 6962 domain-separated internal node hash: `BLAKE3(0x01 || left || right)`.
pub fn merkle_node_hash(left: &[u8; 32], right: &[u8; 32]) -> [u8; 32] {
    let mut h = blake3::Hasher::new();
    h.update(&[0x01]);
    h.update(left);
    h.update(right);
    *h.finalize().as_bytes()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProofSide {
    Left,
    Right,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MerkleProofStep {
    pub side: ProofSide,
    pub sibling_hash: [u8; 32],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MerkleInclusionProof {
    pub leaf_index: usize,
    pub tree_size: usize,
    pub steps: Vec<MerkleProofStep>,
}

/// RFC 6962-style binary BLAKE3 Merkle tree with odd-node promotion (never duplicates odd nodes).
#[derive(Debug, Clone)]
pub struct MerkleTree {
    levels: Vec<Vec<[u8; 32]>>,
}

impl MerkleTree {
    pub fn from_leaves<T: AsRef<[u8]>>(leaves: &[T]) -> Result<Self, AuditCryptoError> {
        if leaves.is_empty() {
            return Err(AuditCryptoError::EmptyTree);
        }
        let leaf_hashes: Vec<[u8; 32]> = leaves
            .iter()
            .map(|l| merkle_leaf_hash(l.as_ref()))
            .collect();
        let mut levels = vec![leaf_hashes];

        while levels.last().map_or(0, Vec::len) > 1 {
            let cur = levels.last().expect("non-empty levels");
            let mut next = Vec::with_capacity(cur.len().div_ceil(2));
            let mut i = 0;
            while i < cur.len() {
                if i + 1 < cur.len() {
                    next.push(merkle_node_hash(&cur[i], &cur[i + 1]));
                } else {
                    // RFC 6962 odd-node promotion (no second-preimage self-duplication!)
                    next.push(cur[i]);
                }
                i += 2;
            }
            levels.push(next);
        }

        Ok(Self { levels })
    }

    pub fn root(&self) -> [u8; 32] {
        self.levels
            .last()
            .and_then(|l| l.first())
            .copied()
            .unwrap_or([0u8; 32])
    }

    pub fn tree_size(&self) -> usize {
        self.levels.first().map_or(0, Vec::len)
    }

    pub fn prove_inclusion(&self, leaf_index: usize) -> Result<MerkleInclusionProof, AuditCryptoError> {
        let tree_size = self.tree_size();
        if leaf_index >= tree_size {
            return Err(AuditCryptoError::LeafOutOfBounds {
                index: leaf_index,
                tree_size,
            });
        }
        let mut steps = Vec::new();
        let mut idx = leaf_index;
        for level in &self.levels[..self.levels.len() - 1] {
            if idx.is_multiple_of(2) {
                if idx + 1 < level.len() {
                    steps.push(MerkleProofStep {
                        side: ProofSide::Right,
                        sibling_hash: level[idx + 1],
                    });
                }
                // Else odd node was promoted directly — no sibling step required.
            } else {
                steps.push(MerkleProofStep {
                    side: ProofSide::Left,
                    sibling_hash: level[idx - 1],
                });
            }
            idx /= 2;
        }
        Ok(MerkleInclusionProof {
            leaf_index,
            tree_size,
            steps,
        })
    }
}

/// Offline verification of a Merkle inclusion proof against a signed checkpoint `expected_root`.
pub fn verify_merkle_inclusion(
    leaf_bytes: &[u8],
    proof: &MerkleInclusionProof,
    expected_root: &[u8; 32],
) -> bool {
    let mut cur = merkle_leaf_hash(leaf_bytes);
    for step in &proof.steps {
        cur = match step.side {
            ProofSide::Left => merkle_node_hash(&step.sibling_hash, &cur),
            ProofSide::Right => merkle_node_hash(&cur, &step.sibling_hash),
        };
    }
    cur == *expected_root
}

/// Chained Ed25519 checkpoint envelope signed over `(org_id, checkpoint_seq, tree_size, prev_merkle_root, merkle_root)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedMerkleCheckpoint {
    pub org_id: Uuid,
    pub checkpoint_seq: u64,
    pub tree_size: u64,
    pub prev_merkle_root: [u8; 32],
    pub merkle_root: [u8; 32],
    pub public_key: [u8; 32],
    pub signature: Vec<u8>,
}

pub fn encode_checkpoint_signing_bytes(
    org_id: Uuid,
    checkpoint_seq: u64,
    tree_size: u64,
    prev_merkle_root: &[u8; 32],
    merkle_root: &[u8; 32],
) -> Vec<u8> {
    let mut msg = Vec::with_capacity(CKPT_DOMAIN.len() + 16 + 8 + 8 + 32 + 32);
    msg.extend_from_slice(CKPT_DOMAIN);
    msg.extend_from_slice(org_id.as_bytes());
    msg.extend_from_slice(&checkpoint_seq.to_be_bytes());
    msg.extend_from_slice(&tree_size.to_be_bytes());
    msg.extend_from_slice(prev_merkle_root);
    msg.extend_from_slice(merkle_root);
    msg
}

pub fn sign_merkle_checkpoint(
    signing_key: &SigningKey,
    org_id: Uuid,
    checkpoint_seq: u64,
    tree_size: u64,
    prev_merkle_root: [u8; 32],
    merkle_root: [u8; 32],
) -> SignedMerkleCheckpoint {
    let msg = encode_checkpoint_signing_bytes(
        org_id,
        checkpoint_seq,
        tree_size,
        &prev_merkle_root,
        &merkle_root,
    );
    let sig: Signature = signing_key.sign(&msg);
    SignedMerkleCheckpoint {
        org_id,
        checkpoint_seq,
        tree_size,
        prev_merkle_root,
        merkle_root,
        public_key: signing_key.verifying_key().to_bytes(),
        signature: sig.to_bytes().to_vec(),
    }
}

pub fn verify_single_checkpoint(
    ckpt: &SignedMerkleCheckpoint,
    expected_pubkey: Option<&VerifyingKey>,
) -> Result<(), AuditCryptoError> {
    let vk = match expected_pubkey {
        Some(k) => *k,
        None => VerifyingKey::from_bytes(&ckpt.public_key)
            .map_err(|_| AuditCryptoError::InvalidPublicKey)?,
    };
    if vk.to_bytes() != ckpt.public_key {
        return Err(AuditCryptoError::InvalidPublicKey);
    }
    let sig_arr: [u8; 64] = ckpt
        .signature
        .as_slice()
        .try_into()
        .map_err(|_| AuditCryptoError::InvalidSignature)?;
    let sig = Signature::from_bytes(&sig_arr);
    let msg = encode_checkpoint_signing_bytes(
        ckpt.org_id,
        ckpt.checkpoint_seq,
        ckpt.tree_size,
        &ckpt.prev_merkle_root,
        &ckpt.merkle_root,
    );
    vk.verify(&msg, &sig)
        .map_err(|_| AuditCryptoError::SignatureVerificationFailed {
            seq: ckpt.checkpoint_seq,
        })
}

/// Verifies an ordered chain of signed Ed25519 Merkle checkpoints for a tenant.
pub fn verify_checkpoint_chain(
    org_id: Uuid,
    checkpoints: &[SignedMerkleCheckpoint],
    expected_pubkey: Option<&VerifyingKey>,
) -> Result<(), AuditCryptoError> {
    let mut prev_root = [0u8; 32];
    for (expected_seq, ckpt) in (1u64..).zip(checkpoints.iter()) {
        if ckpt.org_id != org_id || ckpt.checkpoint_seq != expected_seq {
            return Err(AuditCryptoError::NonMonotonicCheckpointSeq {
                seq: ckpt.checkpoint_seq,
            });
        }
        if ckpt.prev_merkle_root != prev_root {
            return Err(AuditCryptoError::BrokenCheckpointChain {
                seq: ckpt.checkpoint_seq,
            });
        }
        verify_single_checkpoint(ckpt, expected_pubkey)?;
        prev_root = ckpt.merkle_root;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merkle_tree_odd_promotion_and_chained_ed25519_checkpoints() {
        let org_id = Uuid::new_v4();
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let vk = sk.verifying_key();

        // 5 leaves -> exercises odd-node promotion across multiple layers
        let leaves = vec!["leaf0", "leaf1", "leaf2", "leaf3", "leaf4"];
        let tree1 = MerkleTree::from_leaves(&leaves).unwrap();
        for (i, l) in leaves.iter().enumerate() {
            let proof = tree1.prove_inclusion(i).unwrap();
            assert!(verify_merkle_inclusion(l.as_bytes(), &proof, &tree1.root()));
            assert!(!verify_merkle_inclusion(b"tampered", &proof, &tree1.root()));
        }

        // Domain separation prevents second-preimage attack (treating internal node concatenation as leaf)
        let h0 = merkle_leaf_hash(b"leaf0");
        let h1 = merkle_leaf_hash(b"leaf1");
        let mut forged = [0u8; 64];
        forged[..32].copy_from_slice(&h0);
        forged[32..].copy_from_slice(&h1);
        assert_ne!(merkle_leaf_hash(&forged), merkle_node_hash(&h0, &h1));

        let ckpt1 = sign_merkle_checkpoint(&sk, org_id, 1, 5, [0u8; 32], tree1.root());
        let tree2 = MerkleTree::from_leaves(&["leaf5", "leaf6", "leaf7"]).unwrap();
        let ckpt2 = sign_merkle_checkpoint(&sk, org_id, 2, 3, ckpt1.merkle_root, tree2.root());

        assert!(verify_checkpoint_chain(org_id, &[ckpt1.clone(), ckpt2.clone()], Some(&vk)).is_ok());

        // Reordering checkpoints MUST fail
        assert!(verify_checkpoint_chain(org_id, &[ckpt2, ckpt1], Some(&vk)).is_err());
    }

    #[test]
    fn per_tenant_audit_chain_detects_single_character_jcs_tampering() {
        let org_id = Uuid::new_v4();
        let jcs1 = r#"{"action":"INGEST","amount":"10000"}"#;
        let h1 = compute_audit_entry_hash(org_id, GENESIS_PREV_HASH, jcs1);
        let jcs2 = r#"{"action":"WRITEOFF","amount":"500000"}"#;
        let h2 = compute_audit_entry_hash(org_id, &h1, jcs2);

        let chain = vec![
            AuditChainRecord {
                id: 1,
                org_id,
                prev_hash: GENESIS_PREV_HASH.into(),
                entry_hash: h1.clone(),
                entry_jcs: jcs1.into(),
            },
            AuditChainRecord {
                id: 2,
                org_id,
                prev_hash: h1,
                entry_hash: h2,
                entry_jcs: jcs2.into(),
            },
        ];
        assert!(verify_tenant_audit_chain(org_id, &chain).valid);

        let mut tampered = chain.clone();
        tampered[1].entry_jcs = r#"{"action":"WRITEOFF","amount":"500001"}"#.into();
        let res = verify_tenant_audit_chain(org_id, &tampered);
        assert!(!res.valid);
        assert_eq!(res.broken_at_id, Some(2));
    }
}
