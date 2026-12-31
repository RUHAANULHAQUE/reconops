//! Domain-scoped BLAKE3-256 idempotency fingerprinting, API-key hashing, constant-time webhook
//! HMAC verification, and client telemetry HMAC binding.

use base64::Engine as _;
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256, Sha512};
use subtle::ConstantTimeEq;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

/// Deterministic BLAKE3-256 fingerprint scoped strictly by `(org_id, source_kind, account, canonical_fields)`.
/// Replaces v1's collision-prone 64-bit FNV-1a across multi-million-row streams.
pub fn record_blake3_id(
    org_id: Uuid,
    source_kind: &str,
    account: &str,
    canonical_fields: &[&str],
) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"RECONOPS_REC_ID_V2.1");
    hasher.update(org_id.as_bytes());
    hasher.update(&(source_kind.len() as u32).to_be_bytes());
    hasher.update(source_kind.as_bytes());
    let norm_acct = account.trim().to_ascii_uppercase();
    hasher.update(&(norm_acct.len() as u32).to_be_bytes());
    hasher.update(norm_acct.as_bytes());
    for field in canonical_fields {
        let trimmed = field.trim();
        hasher.update(&(trimmed.len() as u32).to_be_bytes());
        hasher.update(trimmed.as_bytes());
    }
    hasher.finalize().to_hex().to_string()
}

/// Computes the BLAKE3-256 hex hash of an API key or bootstrap token for PostgreSQL lookup.
pub fn hash_api_key(raw_key: &str) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"RECONOPS_API_KEY_V2.1");
    hasher.update(raw_key.trim().as_bytes());
    hasher.finalize().to_hex().to_string()
}

/// Computes a constant-time HMAC-SHA256 hex digest.
pub fn hmac_sha256_hex(secret: &[u8], payload: &[u8]) -> String {
    let mut mac = <HmacSha256 as KeyInit>::new_from_slice(secret)
        .expect("HMAC-SHA256 accepts keys of any length");
    mac.update(payload);
    hex::encode(mac.finalize().into_bytes())
}

/// Computes a constant-time HMAC-SHA256 standard base64 digest.
pub fn hmac_sha256_base64(secret: &[u8], payload: &[u8]) -> String {
    let mut mac = <HmacSha256 as KeyInit>::new_from_slice(secret)
        .expect("HMAC-SHA256 accepts keys of any length");
    mac.update(payload);
    base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes())
}

/// Constant-time comparison of two UTF-8 strings (e.g. hex/base64 HMAC signatures).
pub fn constant_time_eq_str(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    ab.len() == bb.len() && bool::from(ab.ct_eq(bb))
}

/// Verifies Razorpay, Cashfree, PhonePe, PayU, Stripe, or generic webhook HMAC signatures in constant time.
pub fn verify_gateway_webhook_hmac(
    gateway: &str,
    secret: &[u8],
    raw_body: &[u8],
    signature_header: &str,
    timestamp_header: Option<&str>,
) -> bool {
    let sig = signature_header.trim();
    if sig.is_empty() || secret.is_empty() {
        return false;
    }
    match gateway.trim().to_ascii_lowercase().as_str() {
        "cashfree" => {
            let Some(ts) = timestamp_header.map(str::trim).filter(|s| !s.is_empty()) else {
                return false;
            };
            let mut combined = Vec::with_capacity(ts.len() + raw_body.len());
            combined.extend_from_slice(ts.as_bytes());
            combined.extend_from_slice(raw_body);
            let expected = hmac_sha256_base64(secret, &combined);
            constant_time_eq_str(sig, &expected)
        }
        "phonepe" => {
            // PhonePe X-VERIFY = SHA256(base64_body + salt_key) + "###" + salt_index
            let digest_part = sig.split("###").next().unwrap_or(sig);
            let mut h = Sha256::new();
            h.update(raw_body);
            h.update(secret);
            let expected = hex::encode(h.finalize());
            constant_time_eq_str(&digest_part.to_ascii_lowercase(), &expected)
        }
        "payu" => {
            let mut h = Sha512::new();
            h.update(raw_body);
            h.update(b"|");
            h.update(secret);
            let expected = hex::encode(h.finalize());
            constant_time_eq_str(&sig.to_ascii_lowercase(), &expected)
        }
        "stripe" => {
            // Stripe-Signature: t=<ts>,v1=<hex>
            let mut ts = timestamp_header.unwrap_or("").trim();
            let mut v1 = sig;
            if sig.contains("v1=") {
                for part in sig.split(',') {
                    if let Some(t) = part.trim().strip_prefix("t=") {
                        ts = t;
                    } else if let Some(v) = part.trim().strip_prefix("v1=") {
                        v1 = v;
                    }
                }
            }
            if ts.is_empty() {
                return false;
            }
            let mut combined = Vec::with_capacity(ts.len() + 1 + raw_body.len());
            combined.extend_from_slice(ts.as_bytes());
            combined.push(b'.');
            combined.extend_from_slice(raw_body);
            let expected = hmac_sha256_hex(secret, &combined);
            constant_time_eq_str(&v1.to_ascii_lowercase(), &expected)
        }
        _ => {
            // Razorpay, BillDesk, Paytm, Juspay, Pine Labs, generic HMAC-SHA256 hex
            let expected = hmac_sha256_hex(secret, raw_body);
            constant_time_eq_str(&sig.to_ascii_lowercase(), &expected)
        }
    }
}

/// Signs client-reported host telemetry (`linux_uid`, `os_user`, `hostname`, `pid`) + request metadata
/// using the operator's API key so remote hops cannot tamper with telemetry headers undetected.
pub fn sign_client_telemetry_hmac(
    api_key: &str,
    method: &str,
    path: &str,
    timestamp_unix: i64,
    telemetry_jcs: &str,
) -> String {
    let payload = format!(
        "RECONOPS_TELEMETRY_V2.1\n{}\n{}\n{}\n{}",
        method.to_ascii_uppercase(),
        path,
        timestamp_unix,
        telemetry_jcs
    );
    hmac_sha256_hex(api_key.as_bytes(), payload.as_bytes())
}

pub fn verify_client_telemetry_hmac(
    api_key: &str,
    method: &str,
    path: &str,
    timestamp_unix: i64,
    telemetry_jcs: &str,
    provided_sig: &str,
) -> bool {
    let expected = sign_client_telemetry_hmac(api_key, method, path, timestamp_unix, telemetry_jcs);
    constant_time_eq_str(&provided_sig.trim().to_ascii_lowercase(), &expected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blake3_fingerprints_isolate_orgs_and_accounts() {
        let org1 = Uuid::new_v4();
        let org2 = Uuid::new_v4();
        let id1 = record_blake3_id(org1, "bank", "HDFC-01", &["2026-12-29", "UTR123", "10000"]);
        let id2 = record_blake3_id(org1, "bank", "ICICI-02", &["2026-12-29", "UTR123", "10000"]);
        let id3 = record_blake3_id(org2, "bank", "HDFC-01", &["2026-12-29", "UTR123", "10000"]);
        assert_eq!(id1.len(), 64);
        assert_ne!(id1, id2);
        assert_ne!(id1, id3);
    }

    #[test]
    fn verifies_razorpay_cashfree_and_stripe_webhooks() {
        let body = br#"{"event":"settlement.processed"}"#;
        let secret = b"whsec_test_123";
        let rzp_sig = hmac_sha256_hex(secret, body);
        assert!(verify_gateway_webhook_hmac("razorpay", secret, body, &rzp_sig, None));
        assert!(!verify_gateway_webhook_hmac("razorpay", secret, body, "deadbeef", None));

        let ts = "1735600000";
        let mut cf_payload = ts.as_bytes().to_vec();
        cf_payload.extend_from_slice(body);
        let cf_sig = hmac_sha256_base64(secret, &cf_payload);
        assert!(verify_gateway_webhook_hmac("cashfree", secret, body, &cf_sig, Some(ts)));

        let mut st_payload = format!("{ts}.").into_bytes();
        st_payload.extend_from_slice(body);
        let st_sig = format!("t={ts},v1={}", hmac_sha256_hex(secret, &st_payload));
        assert!(verify_gateway_webhook_hmac("stripe", secret, body, &st_sig, None));
    }
}
