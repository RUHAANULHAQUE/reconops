//! PostgreSQL Audit Hash-Chain & Chained Ed25519 Merkle Checkpoint Store (RFC v2.1 §7.2):
//! - Serializes per-tenant chain tips using a 64-bit two-argument `pg_advisory_xact_lock(k1, k2)`
//!   derived from `BLAKE3("reconops-audit-lock-v2" || org_id)`.
//! - Stores `before_jcs`, `after_jcs`, and `telemetry_jcs` strictly as canonical `TEXT` (never `jsonb`).
//! - Verifies full tenant audit chains and mints chained Ed25519 RFC 6962 Merkle checkpoints.

use chrono::Utc;
use ed25519_dalek::{SigningKey, VerifyingKey};
use reconops_crypto::{
    AuditChainRecord, AuditChainVerification, AuditCryptoError, GENESIS_PREV_HASH, JcsValue,
    MerkleTree, SignedMerkleCheckpoint, compute_audit_entry_hash, derive_org_advisory_lock_keys,
    format_utc_micros, sign_merkle_checkpoint, verify_checkpoint_chain, verify_tenant_audit_chain,
};
use sqlx::{Postgres, Transaction};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum AuditPgError {
    #[error("database error: {0}")]
    Db(#[from] sqlx::Error),
    #[error("JCS canonicalization error: {0}")]
    Jcs(#[from] reconops_crypto::JcsError),
    #[error("audit cryptographic verification error: {0}")]
    Crypto(#[from] AuditCryptoError),
    #[error("audit chain integrity failure: {0}")]
    ChainInvalid(String),
    #[error("corrupt Merkle checkpoint byte width in database")]
    CorruptCheckpointBytes,
}

#[derive(Debug, Clone)]
pub struct NewAuditEntry<'a> {
    pub org_id: Uuid,
    pub action: &'a str,
    pub actor_id: &'a str,
    pub entity_type: &'a str,
    pub entity_id: &'a str,
    pub before: &'a JcsValue,
    pub after: &'a JcsValue,
    pub telemetry: &'a JcsValue,
}

#[allow(clippy::too_many_arguments)]
fn build_canonical_entry_jcs(
    seq_no: i64,
    action: &str,
    actor_id: &str,
    entity_type: &str,
    entity_id: &str,
    before_jcs: &str,
    after_jcs: &str,
    telemetry_jcs: &str,
    created_at_utc: &str,
) -> Result<String, reconops_crypto::JcsError> {
    JcsValue::Object(vec![
        ("seq_no".into(), JcsValue::safe_int(seq_no)?),
        ("action".into(), JcsValue::Str(action.to_string())),
        ("actor_id".into(), JcsValue::Str(actor_id.to_string())),
        ("entity_type".into(), JcsValue::Str(entity_type.to_string())),
        ("entity_id".into(), JcsValue::Str(entity_id.to_string())),
        ("before_jcs".into(), JcsValue::Str(before_jcs.to_string())),
        ("after_jcs".into(), JcsValue::Str(after_jcs.to_string())),
        ("telemetry_jcs".into(), JcsValue::Str(telemetry_jcs.to_string())),
        ("created_at_utc".into(), JcsValue::Str(created_at_utc.to_string())),
    ])
    .to_jcs_string()
}

/// Appends one cryptographically chained audit entry inside an already tenant-scoped transaction
/// (`SHARED_RLS` or `DEDICATED_SCHEMA`), holding `pg_advisory_xact_lock(k1, k2)` per `org_id`.
pub async fn append_audit_entry(
    tx: &mut Transaction<'_, Postgres>,
    entry: &NewAuditEntry<'_>,
) -> Result<AuditChainRecord, AuditPgError> {
    let (k1, k2) = derive_org_advisory_lock_keys(entry.org_id);
    sqlx::query("SELECT pg_advisory_xact_lock($1, $2)")
        .bind(k1)
        .bind(k2)
        .execute(&mut **tx)
        .await?;

    let tip: Option<(i64, String)> = sqlx::query_as(
        "SELECT seq_no, entry_hash FROM audit_logs WHERE org_id = $1 ORDER BY seq_no DESC LIMIT 1",
    )
    .bind(entry.org_id)
    .fetch_optional(&mut **tx)
    .await?;

    let (seq_no, prev_hash) = match tip {
        Some((s, h)) => (s + 1, h),
        None => (1i64, GENESIS_PREV_HASH.to_string()),
    };

    let before_jcs = entry.before.to_jcs_string()?;
    let after_jcs = entry.after.to_jcs_string()?;
    let telemetry_jcs = entry.telemetry.to_jcs_string()?;
    let created_at_utc = format_utc_micros(Utc::now());

    let entry_jcs = build_canonical_entry_jcs(
        seq_no,
        entry.action,
        entry.actor_id,
        entry.entity_type,
        entry.entity_id,
        &before_jcs,
        &after_jcs,
        &telemetry_jcs,
        &created_at_utc,
    )?;
    let entry_hash = compute_audit_entry_hash(entry.org_id, &prev_hash, &entry_jcs);

    sqlx::query(
        "INSERT INTO audit_logs (
            id, org_id, seq_no, action, actor_id, entity_type, entity_id,
            before_jcs, after_jcs, telemetry_jcs, prev_hash, entry_hash, created_at_utc
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)",
    )
    .bind(Uuid::now_v7())
    .bind(entry.org_id)
    .bind(seq_no)
    .bind(entry.action)
    .bind(entry.actor_id)
    .bind(entry.entity_type)
    .bind(entry.entity_id)
    .bind(&before_jcs)
    .bind(&after_jcs)
    .bind(&telemetry_jcs)
    .bind(&prev_hash)
    .bind(&entry_hash)
    .bind(&created_at_utc)
    .execute(&mut **tx)
    .await?;

    Ok(AuditChainRecord {
        id: seq_no,
        org_id: entry.org_id,
        prev_hash,
        entry_hash,
        entry_jcs,
    })
}

/// Fetches all audit log rows for `org_id` in strict `seq_no` order and verifies the entire hash chain.
pub async fn load_and_verify_audit_chain(
    tx: &mut Transaction<'_, Postgres>,
    org_id: Uuid,
) -> Result<(Vec<AuditChainRecord>, AuditChainVerification), AuditPgError> {
    #[allow(clippy::type_complexity)]
    let rows: Vec<(
        i64,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
    )> = sqlx::query_as(
        "SELECT seq_no, action, actor_id, entity_type, entity_id,
                before_jcs, after_jcs, telemetry_jcs, prev_hash, entry_hash, created_at_utc
         FROM audit_logs
         WHERE org_id = $1
         ORDER BY seq_no ASC",
    )
    .bind(org_id)
    .fetch_all(&mut **tx)
    .await?;

    let mut records = Vec::with_capacity(rows.len());
    for r in rows {
        let entry_jcs = build_canonical_entry_jcs(
            r.0, &r.1, &r.2, &r.3, &r.4, &r.5, &r.6, &r.7, &r.10,
        )?;
        records.push(AuditChainRecord {
            id: r.0,
            org_id,
            prev_hash: r.8,
            entry_hash: r.9,
            entry_jcs,
        });
    }

    let verification = verify_tenant_audit_chain(org_id, &records);
    if !verification.valid {
        return Err(AuditPgError::ChainInvalid(
            verification
                .reason
                .unwrap_or_else(|| "unknown chain verification failure".into()),
        ));
    }
    Ok((records, verification))
}

/// Mints and persists a chained Ed25519 RFC 6962 Merkle checkpoint over the current tenant's
/// `audit_logs` tip inside an advisory-locked tenant transaction.
pub async fn mint_merkle_checkpoint(
    tx: &mut Transaction<'_, Postgres>,
    org_id: Uuid,
    signing_key: &SigningKey,
) -> Result<SignedMerkleCheckpoint, AuditPgError> {
    let (k1, k2) = derive_org_advisory_lock_keys(org_id);
    sqlx::query("SELECT pg_advisory_xact_lock($1, $2)")
        .bind(k1)
        .bind(k2)
        .execute(&mut **tx)
        .await?;

    let (records, _) = load_and_verify_audit_chain(tx, org_id).await?;
    let leaf_payloads: Vec<Vec<u8>> = records
        .iter()
        .map(|r| r.entry_hash.as_bytes().to_vec())
        .collect();
    let leaf_slices: Vec<&[u8]> = leaf_payloads.iter().map(|v| v.as_slice()).collect();
    let tree = MerkleTree::from_leaves(&leaf_slices)?;

    let prev: Option<(i64, Vec<u8>)> = sqlx::query_as(
        "SELECT checkpoint_seq, merkle_root FROM merkle_checkpoints WHERE org_id = $1 ORDER BY checkpoint_seq DESC LIMIT 1",
    )
    .bind(org_id)
    .fetch_optional(&mut **tx)
    .await?;

    let (checkpoint_seq, prev_merkle_root) = match prev {
        Some((s, root_bytes)) => {
            let arr: [u8; 32] = root_bytes
                .try_into()
                .map_err(|_| AuditPgError::CorruptCheckpointBytes)?;
            ((s + 1) as u64, arr)
        }
        None => (1u64, [0u8; 32]),
    };

    let ckpt = sign_merkle_checkpoint(
        signing_key,
        org_id,
        checkpoint_seq,
        records.len() as u64,
        prev_merkle_root,
        tree.root(),
    );

    sqlx::query(
        "INSERT INTO merkle_checkpoints (
            checkpoint_id, org_id, checkpoint_seq, tree_size,
            prev_merkle_root, merkle_root, signer_pubkey, ed25519_signature
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(Uuid::now_v7())
    .bind(ckpt.org_id)
    .bind(ckpt.checkpoint_seq as i64)
    .bind(ckpt.tree_size as i64)
    .bind(ckpt.prev_merkle_root.as_slice())
    .bind(ckpt.merkle_root.as_slice())
    .bind(ckpt.public_key.as_slice())
    .bind(ckpt.signature.as_slice())
    .execute(&mut **tx)
    .await?;

    Ok(ckpt)
}

/// Loads and cryptographically verifies the entire chained sequence of Ed25519 Merkle checkpoints
/// for `org_id`.
pub async fn load_and_verify_merkle_checkpoints(
    tx: &mut Transaction<'_, Postgres>,
    org_id: Uuid,
    expected_pubkey: Option<&VerifyingKey>,
) -> Result<Vec<SignedMerkleCheckpoint>, AuditPgError> {
    type MerkleCheckpointRow = (i64, i64, Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>);
    let rows: Vec<MerkleCheckpointRow> = sqlx::query_as(
        "SELECT checkpoint_seq, tree_size, prev_merkle_root, merkle_root, signer_pubkey, ed25519_signature
         FROM merkle_checkpoints
         WHERE org_id = $1
         ORDER BY checkpoint_seq ASC",
    )
    .bind(org_id)
    .fetch_all(&mut **tx)
    .await?;

    let mut checkpoints = Vec::with_capacity(rows.len());
    for r in rows {
        checkpoints.push(SignedMerkleCheckpoint {
            org_id,
            checkpoint_seq: r.0 as u64,
            tree_size: r.1 as u64,
            prev_merkle_root: r
                .2
                .try_into()
                .map_err(|_| AuditPgError::CorruptCheckpointBytes)?,
            merkle_root: r
                .3
                .try_into()
                .map_err(|_| AuditPgError::CorruptCheckpointBytes)?,
            public_key: r
                .4
                .try_into()
                .map_err(|_| AuditPgError::CorruptCheckpointBytes)?,
            signature: r.5,
        });
    }
    verify_checkpoint_chain(org_id, &checkpoints, expected_pubkey)?;
    Ok(checkpoints)
}
