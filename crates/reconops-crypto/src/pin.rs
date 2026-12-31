//! Argon2id local session-lock PIN hashing and constant-time verification for the
//! shared-Linux `reconops` TUI idle auto-lock mechanism.

use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use rand::Rng;
use subtle::ConstantTimeEq;
use thiserror::Error;
use zeroize::Zeroizing;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum PinError {
    #[error("session lock PIN must be at least 4 characters")]
    TooShort,
    #[error("argon2 derivation failed: {0}")]
    Argon2(String),
    #[error("malformed stored PIN hash")]
    MalformedHash,
}

/// Derives an Argon2id salted verifier string (`v2$argon2id$<salt_b64>$<hash_b64>`)
/// for unlocking an idle-locked `reconops` TUI session.
pub fn hash_session_pin(pin: &str) -> Result<String, PinError> {
    if pin.len() < 4 {
        return Err(PinError::TooShort);
    }
    let mut salt = [0u8; 16];
    rand::rng().fill_bytes(&mut salt);
    let out = derive_raw_argon2id(pin.as_bytes(), &salt)?;
    Ok(format!(
        "v2$argon2id${}${}",
        B64.encode(salt),
        B64.encode(*out)
    ))
}

/// Constant-time verification of a candidate PIN against a stored verifier string.
pub fn verify_session_pin(pin: &str, stored: &str) -> Result<bool, PinError> {
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() != 4 || parts[0] != "v2" || parts[1] != "argon2id" {
        return Err(PinError::MalformedHash);
    }
    let salt = B64
        .decode(parts[2])
        .map_err(|_| PinError::MalformedHash)?;
    let expected = B64
        .decode(parts[3])
        .map_err(|_| PinError::MalformedHash)?;
    if salt.len() != 16 || expected.len() != 32 {
        return Err(PinError::MalformedHash);
    }
    let actual = derive_raw_argon2id(pin.as_bytes(), &salt)?;
    Ok(bool::from(actual.as_slice().ct_eq(expected.as_slice())))
}

fn derive_raw_argon2id(pin: &[u8], salt: &[u8]) -> Result<Zeroizing<[u8; 32]>, PinError> {
    // 16 MiB, 2 iterations, 1 lane: fast enough for interactive TUI unlock on modest devboxes,
    // strong enough to resist offline brute-force against 4-8+ char PINs.
    let params = Params::new(16 * 1024, 2, 1, Some(32))
        .map_err(|e| PinError::Argon2(e.to_string()))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = Zeroizing::new([0u8; 32]);
    argon2
        .hash_password_into(pin, salt, &mut *out)
        .map_err(|e| PinError::Argon2(e.to_string()))?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_pin_hashes_and_verifies_in_constant_time() {
        let h = hash_session_pin("849201").unwrap();
        assert!(verify_session_pin("849201", &h).unwrap());
        assert!(!verify_session_pin("849202", &h).unwrap());
        assert!(hash_session_pin("123").is_err());
    }
}
