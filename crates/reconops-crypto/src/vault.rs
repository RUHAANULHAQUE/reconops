//! Versioned `AES-256-GCM` Admin-only Lua script vault.
//!
//! - Supports multi-version key rotation (`MASTER_KEYS[key_version]`) via HKDF-SHA256:
//!   `DEK = HKDF-SHA256(master_key, salt = org_id_16B, info = b"reconops-lua-v2:" || key_version_u32_be)`
//! - Distinguishes `key_version: u32` from monotonic `script_revision: u64`.
//! - Encodes fixed-width 44-byte binary AAD:
//!   `org_id_16B || script_id_16B || key_version_u32_be || script_revision_u64_be`.
//! - Generates a fresh 96-bit CSPRNG nonce on every encryption call.

use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit, Payload},
};
use hkdf::Hkdf;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::HashMap;
use thiserror::Error;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

pub const SCRIPT_AAD_LEN: usize = 44;
pub const SCRIPT_NONCE_LEN: usize = 12;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum VaultError {
    #[error("master key version {0} not found in keyring")]
    UnknownKeyVersion(u32),
    #[error("invalid master key hex length (expected 64 hex chars / 32 bytes)")]
    InvalidMasterKey,
    #[error("invalid nonce length {0} (expected 12 bytes)")]
    InvalidNonceLength(usize),
    #[error("HKDF key derivation failed")]
    HkdfFailed,
    #[error("AES-256-GCM encryption failed")]
    EncryptFailed,
    #[error("AES-256-GCM decryption failed (wrong key, tampered ciphertext, or mismatched AAD)")]
    DecryptFailed,
    #[error("decrypted script payload is not valid UTF-8")]
    InvalidUtf8,
}

/// Encrypted script blob persisted in PostgreSQL `encrypted_scripts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EncryptedScriptBlob {
    pub org_id: Uuid,
    pub script_id: Uuid,
    pub key_version: u32,
    pub script_revision: u64,
    pub nonce: [u8; SCRIPT_NONCE_LEN],
    pub ciphertext: Vec<u8>,
    /// BLAKE3-256 hex digest of plaintext UTF-8 source for provenance `TRANSFORM` edges.
    pub plaintext_blake3_hex: String,
}

/// Multi-version master key ring for zero-downtime key rotation.
#[derive(Clone)]
pub struct MasterKeyRing {
    keys: HashMap<u32, Zeroizing<[u8; 32]>>,
    active_version: u32,
}

impl std::fmt::Debug for MasterKeyRing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MasterKeyRing")
            .field("active_version", &self.active_version)
            .field("loaded_versions", &self.keys.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl MasterKeyRing {
    pub fn new(active_version: u32, master_key: [u8; 32]) -> Self {
        let mut keys = HashMap::new();
        keys.insert(active_version, Zeroizing::new(master_key));
        Self {
            keys,
            active_version,
        }
    }

    pub fn insert_version(&mut self, version: u32, master_key: [u8; 32], make_active: bool) {
        self.keys.insert(version, Zeroizing::new(master_key));
        if make_active {
            self.active_version = version;
        }
    }

    pub fn active_version(&self) -> u32 {
        self.active_version
    }

    /// Parses comma-separated `version:hex64` pairs (e.g. `1:<64hex>,2:<64hex>`) or a single `<64hex>` as v1.
    pub fn from_env_spec(raw: &str) -> Result<Self, VaultError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(VaultError::InvalidMasterKey);
        }
        let mut keys: HashMap<u32, Zeroizing<[u8; 32]>> = HashMap::new();
        let mut max_ver = 0u32;

        if !trimmed.contains(':') {
            let bytes = decode_hex32(trimmed)?;
            keys.insert(1, Zeroizing::new(bytes));
            return Ok(Self {
                keys,
                active_version: 1,
            });
        }

        for part in trimmed.split(',') {
            let p = part.trim();
            if p.is_empty() {
                continue;
            }
            let (ver_str, hex_str) = p.split_once(':').ok_or(VaultError::InvalidMasterKey)?;
            let ver: u32 = ver_str
                .trim()
                .parse()
                .map_err(|_| VaultError::InvalidMasterKey)?;
            if ver == 0 {
                return Err(VaultError::InvalidMasterKey);
            }
            let bytes = decode_hex32(hex_str.trim())?;
            keys.insert(ver, Zeroizing::new(bytes));
            if ver > max_ver {
                max_ver = ver;
            }
        }
        if keys.is_empty() || max_ver == 0 {
            return Err(VaultError::InvalidMasterKey);
        }
        Ok(Self {
            keys,
            active_version: max_ver,
        })
    }

    pub fn get(&self, version: u32) -> Result<&Zeroizing<[u8; 32]>, VaultError> {
        self.keys
            .get(&version)
            .ok_or(VaultError::UnknownKeyVersion(version))
    }

    /// Encrypts Lua source code under the currently active master key version.
    pub fn encrypt_script(
        &self,
        org_id: Uuid,
        script_id: Uuid,
        script_revision: u64,
        plaintext: &str,
    ) -> Result<EncryptedScriptBlob, VaultError> {
        let key_version = self.active_version;
        let master = self.get(key_version)?;
        let dek = derive_org_dek(master, org_id, key_version)?;
        let aad = encode_script_aad(org_id, script_id, key_version, script_revision);

        let mut nonce_bytes = [0u8; SCRIPT_NONCE_LEN];
        rand::rng().fill_bytes(&mut nonce_bytes);

        let cipher = Aes256Gcm::new((&*dek).into());
        let nonce = Nonce::from(nonce_bytes);
        let ciphertext = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext.as_bytes(),
                    aad: &aad,
                },
            )
            .map_err(|_| VaultError::EncryptFailed)?;

        let plaintext_blake3_hex = blake3::hash(plaintext.as_bytes()).to_hex().to_string();

        Ok(EncryptedScriptBlob {
            org_id,
            script_id,
            key_version,
            script_revision,
            nonce: nonce_bytes,
            ciphertext,
            plaintext_blake3_hex,
        })
    }

    /// Decrypts a stored `EncryptedScriptBlob`, strictly verifying its 44-byte AAD and GCM auth tag.
    pub fn decrypt_script(
        &self,
        blob: &EncryptedScriptBlob,
    ) -> Result<Zeroizing<String>, VaultError> {
        let master = self.get(blob.key_version)?;
        let dek = derive_org_dek(master, blob.org_id, blob.key_version)?;
        let aad = encode_script_aad(
            blob.org_id,
            blob.script_id,
            blob.key_version,
            blob.script_revision,
        );

        let cipher = Aes256Gcm::new((&*dek).into());
        let nonce = Nonce::from(blob.nonce);
        let mut pt_bytes = cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: &blob.ciphertext,
                    aad: &aad,
                },
            )
            .map_err(|_| VaultError::DecryptFailed)?;

        match String::from_utf8(pt_bytes.clone()) {
            Ok(s) => {
                pt_bytes.zeroize();
                Ok(Zeroizing::new(s))
            }
            Err(_) => {
                pt_bytes.zeroize();
                Err(VaultError::InvalidUtf8)
            }
        }
    }

    /// Re-encrypts an existing script blob under the active master key version (preserving revision).
    pub fn rotate_script_blob(
        &self,
        blob: &EncryptedScriptBlob,
    ) -> Result<EncryptedScriptBlob, VaultError> {
        let pt = self.decrypt_script(blob)?;
        self.encrypt_script(blob.org_id, blob.script_id, blob.script_revision, &pt)
    }
}

/// Derives a per-organization, per-key-version 256-bit DEK via HKDF-SHA256:
/// `HKDF-SHA256(master_key, salt = org_id_16B, info = b"reconops-lua-v2:" || key_version_u32_be)`.
pub fn derive_org_dek(
    master_key: &[u8; 32],
    org_id: Uuid,
    key_version: u32,
) -> Result<Zeroizing<[u8; 32]>, VaultError> {
    let hk = Hkdf::<Sha256>::new(Some(org_id.as_bytes()), master_key);
    let mut info = [0u8; 20];
    info[..16].copy_from_slice(b"reconops-lua-v2:");
    info[16..20].copy_from_slice(&key_version.to_be_bytes());
    let mut dek = Zeroizing::new([0u8; 32]);
    hk.expand(&info, &mut *dek)
        .map_err(|_| VaultError::HkdfFailed)?;
    Ok(dek)
}

/// Encodes the fixed-width 44-byte binary AAD binding ciphertext to tenant, script, key version, and revision:
/// `org_id_16B || script_id_16B || key_version_u32_be || script_revision_u64_be`.
pub fn encode_script_aad(
    org_id: Uuid,
    script_id: Uuid,
    key_version: u32,
    script_revision: u64,
) -> [u8; SCRIPT_AAD_LEN] {
    let mut aad = [0u8; SCRIPT_AAD_LEN];
    aad[0..16].copy_from_slice(org_id.as_bytes());
    aad[16..32].copy_from_slice(script_id.as_bytes());
    aad[32..36].copy_from_slice(&key_version.to_be_bytes());
    aad[36..44].copy_from_slice(&script_revision.to_be_bytes());
    aad
}

fn decode_hex32(s: &str) -> Result<[u8; 32], VaultError> {
    let bytes = hex::decode(s).map_err(|_| VaultError::InvalidMasterKey)?;
    if bytes.len() != 32 {
        return Err(VaultError::InvalidMasterKey);
    }
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&bytes);
    Ok(arr)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypt_decrypt_rotation_and_cross_tenant_aad_rejection() {
        let mut ring = MasterKeyRing::new(1, [0x11u8; 32]);
        let org_a = Uuid::new_v4();
        let org_b = Uuid::new_v4();
        let script_id = Uuid::new_v4();
        let src = "function compute_fee(m) return m:bps_half_up(180) end";

        let blob_v1 = ring.encrypt_script(org_a, script_id, 1, src).unwrap();
        assert_eq!(blob_v1.key_version, 1);
        assert_eq!(blob_v1.script_revision, 1);
        assert_eq!(&*ring.decrypt_script(&blob_v1).unwrap(), src);

        // Fresh nonce on identical inputs
        let blob_v1_again = ring.encrypt_script(org_a, script_id, 1, src).unwrap();
        assert_ne!(blob_v1.nonce, blob_v1_again.nonce);

        // Cross-tenant transplant MUST fail AAD + DEK check
        let mut transplanted = blob_v1.clone();
        transplanted.org_id = org_b;
        assert_eq!(
            ring.decrypt_script(&transplanted).unwrap_err(),
            VaultError::DecryptFailed
        );

        // Revision rollback transplant MUST fail AAD check
        let mut rollback = blob_v1.clone();
        rollback.script_revision = 2;
        assert_eq!(
            ring.decrypt_script(&rollback).unwrap_err(),
            VaultError::DecryptFailed
        );

        // Key version rotation v1 -> v2
        ring.insert_version(2, [0x22u8; 32], true);
        let rotated = ring.rotate_script_blob(&blob_v1).unwrap();
        assert_eq!(rotated.key_version, 2);
        assert_eq!(rotated.script_revision, 1);
        assert_eq!(&*ring.decrypt_script(&rotated).unwrap(), src);
        // Old v1 blob still decrypts while v1 remains in keyring
        assert_eq!(&*ring.decrypt_script(&blob_v1).unwrap(), src);
    }
}
