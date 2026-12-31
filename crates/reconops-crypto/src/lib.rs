//! `reconops-crypto`: Versioned `AES-256-GCM` Lua script vault, strict no-float RFC 8785 JCS,
//! per-tenant BLAKE3/SHA-256 audit chains, RFC 6962 Ed25519 chained Merkle checkpoints,
//! and constant-time webhook / client-telemetry HMAC utilities.

pub mod audit_merkle;
pub mod fingerprint;
pub mod jcs;
pub mod pin;
pub mod vault;

pub use audit_merkle::{
    AuditChainRecord, AuditChainVerification, AuditCryptoError, GENESIS_PREV_HASH,
    MerkleInclusionProof, MerkleProofStep, MerkleTree, ProofSide, SignedMerkleCheckpoint,
    compute_audit_entry_hash, derive_org_advisory_lock_keys, encode_checkpoint_signing_bytes,
    merkle_leaf_hash, merkle_node_hash, sign_merkle_checkpoint, verify_checkpoint_chain,
    verify_merkle_inclusion, verify_single_checkpoint, verify_tenant_audit_chain,
};
pub use fingerprint::{
    constant_time_eq_str, hash_api_key, hmac_sha256_base64, hmac_sha256_hex, record_blake3_id,
    sign_client_telemetry_hmac, verify_client_telemetry_hmac, verify_gateway_webhook_hmac,
};
pub use jcs::{IJSON_MAX_SAFE_INT, IJSON_MIN_SAFE_INT, JcsError, JcsValue, format_utc_micros};
pub use pin::{PinError, hash_session_pin, verify_session_pin};
pub use vault::{
    EncryptedScriptBlob, MasterKeyRing, SCRIPT_AAD_LEN, SCRIPT_NONCE_LEN, VaultError,
    derive_org_dek, encode_script_aad,
};
