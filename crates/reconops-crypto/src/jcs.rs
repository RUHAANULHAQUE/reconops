//! Strict no-float RFC 8785 Canonical JSON (JCS) serializer.
//!
//! Design invariants:
//! - No `f32` or `f64` variant exists at compile time (`JcsValue` forbids floats).
//! - Integer tokens (`SafeInt`) are strictly bounded to I-JSON safe integers `±(2^53 - 1)`.
//! - `i128` monetary values and large counters serialize via `DecimalStr` (canonical base-10 string)
//!   so no JSON consumer or RFC 8785 parser can lose precision.
//! - Object keys are sorted strictly by UTF-16 code-unit order per RFC 8785 §3.2.3.
//! - Output is canonical UTF-8 `TEXT` stored directly in PostgreSQL (never `jsonb`).

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Maximum I-JSON / IEEE-754 exact safe integer: 2^53 - 1 = 9_007_199_254_740_991.
pub const IJSON_MAX_SAFE_INT: i64 = (1i64 << 53) - 1;
/// Minimum I-JSON / IEEE-754 exact safe integer: -(2^53 - 1).
pub const IJSON_MIN_SAFE_INT: i64 = -IJSON_MAX_SAFE_INT;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum JcsError {
    #[error("integer {0} exceeds RFC 8785 / I-JSON safe integer bounds ±(2^53 - 1); encode as DecimalStr")]
    UnsafeInteger(i64),
    #[error("floating-point numbers are strictly forbidden in ReconOps JCS audit payloads")]
    FloatForbidden,
    #[error("duplicate key '{0}' in JCS object")]
    DuplicateKey(String),
}

/// Strictly float-free JSON value tree for RFC 8785 canonical serialization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum JcsValue {
    Null,
    Bool(bool),
    /// Guaranteed within `[IJSON_MIN_SAFE_INT, IJSON_MAX_SAFE_INT]`.
    SafeInt(i64),
    /// Exact string representation (also used for `i128` minor-unit amounts via `JcsValue::i128_str`).
    Str(String),
    Array(Vec<JcsValue>),
    Object(Vec<(String, JcsValue)>),
}

impl JcsValue {
    pub fn safe_int(v: i64) -> Result<Self, JcsError> {
        if !(IJSON_MIN_SAFE_INT..=IJSON_MAX_SAFE_INT).contains(&v) {
            return Err(JcsError::UnsafeInteger(v));
        }
        Ok(Self::SafeInt(v))
    }

    pub fn safe_u64(v: u64) -> Result<Self, JcsError> {
        if v > IJSON_MAX_SAFE_INT as u64 {
            return Err(JcsError::UnsafeInteger(i64::MAX));
        }
        Ok(Self::SafeInt(v as i64))
    }

    /// Encodes an exact `i128` monetary value as a canonical base-10 string token.
    pub fn i128_str(v: i128) -> Self {
        Self::Str(v.to_string())
    }

    /// Formats a UTC timestamp in canonical RFC 3339 microsecond precision (`YYYY-MM-DDTHH:MM:SS.ffffffZ`).
    pub fn timestamp_utc(dt: DateTime<Utc>) -> Self {
        Self::Str(format_utc_micros(dt))
    }

    /// Converts a `serde_json::Value` into `JcsValue`, rejecting all floating-point numbers
    /// and any integer outside `±(2^53 - 1)`.
    pub fn from_json_strict(val: &serde_json::Value) -> Result<Self, JcsError> {
        match val {
            serde_json::Value::Null => Ok(Self::Null),
            serde_json::Value::Bool(b) => Ok(Self::Bool(*b)),
            serde_json::Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    Self::safe_int(i)
                } else if let Some(u) = n.as_u64() {
                    Self::safe_u64(u)
                } else {
                    Err(JcsError::FloatForbidden)
                }
            }
            serde_json::Value::String(s) => Ok(Self::Str(s.clone())),
            serde_json::Value::Array(arr) => {
                let mut out = Vec::with_capacity(arr.len());
                for item in arr {
                    out.push(Self::from_json_strict(item)?);
                }
                Ok(Self::Array(out))
            }
            serde_json::Value::Object(map) => {
                let mut entries = Vec::with_capacity(map.len());
                for (k, v) in map {
                    entries.push((k.clone(), Self::from_json_strict(v)?));
                }
                Ok(Self::Object(entries))
            }
        }
    }

    /// Serializes into canonical RFC 8785 JCS UTF-8 text.
    pub fn to_jcs_string(&self) -> Result<String, JcsError> {
        let mut buf = String::new();
        self.write_jcs(&mut buf)?;
        Ok(buf)
    }

    fn write_jcs(&self, out: &mut String) -> Result<(), JcsError> {
        match self {
            Self::Null => out.push_str("null"),
            Self::Bool(true) => out.push_str("true"),
            Self::Bool(false) => out.push_str("false"),
            Self::SafeInt(v) => {
                if !(IJSON_MIN_SAFE_INT..=IJSON_MAX_SAFE_INT).contains(v) {
                    return Err(JcsError::UnsafeInteger(*v));
                }
                out.push_str(&v.to_string());
            }
            Self::Str(s) => write_escaped_jcs_string(s, out),
            Self::Array(items) => {
                out.push('[');
                for (idx, item) in items.iter().enumerate() {
                    if idx > 0 {
                        out.push(',');
                    }
                    item.write_jcs(out)?;
                }
                out.push(']');
            }
            Self::Object(entries) => {
                let mut sorted: Vec<(&String, &JcsValue)> =
                    entries.iter().map(|(k, v)| (k, v)).collect();
                // RFC 8785 §3.2.3: Sort by UTF-16 code unit sequence.
                sorted.sort_by(|(a, _), (b, _)| cmp_utf16_code_units(a, b));
                for pair in sorted.windows(2) {
                    if pair[0].0 == pair[1].0 {
                        return Err(JcsError::DuplicateKey(pair[0].0.clone()));
                    }
                }
                out.push('{');
                for (idx, (k, v)) in sorted.iter().enumerate() {
                    if idx > 0 {
                        out.push(',');
                    }
                    write_escaped_jcs_string(k, out);
                    out.push(':');
                    v.write_jcs(out)?;
                }
                out.push('}');
            }
        }
        Ok(())
    }
}

/// Canonical UTC microsecond RFC 3339 string (`YYYY-MM-DDTHH:MM:SS.ffffffZ`).
pub fn format_utc_micros(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Micros, true)
}

/// Compares two Rust `&str` values by their UTF-16 code unit sequences per RFC 8785 §3.2.3.
fn cmp_utf16_code_units(a: &str, b: &str) -> std::cmp::Ordering {
    let mut ia = a.encode_utf16();
    let mut ib = b.encode_utf16();
    loop {
        match (ia.next(), ib.next()) {
            (Some(ca), Some(cb)) if ca != cb => return ca.cmp(&cb),
            (Some(_), Some(_)) => continue,
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (Some(_), None) => return std::cmp::Ordering::Greater,
            (None, None) => return std::cmp::Ordering::Equal,
        }
    }
}

/// Escapes strings strictly per RFC 8785 §3.2.2.2:
/// - `\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`
/// - Other control chars `< 0x20` as lowercase `\u00xx`
/// - All other valid Unicode scalars emitted raw as UTF-8.
fn write_escaped_jcs_string(s: &str, out: &mut String) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sorts_keys_by_utf16_code_units_per_rfc8785() {
        // Classic RFC 8785 §3.2.3 test vector:
        // U+E000 (0xE000) sorts AFTER U+1F600 (surrogate pair 0xD83D 0xDE00) in UTF-16,
        // whereas UTF-8 / Unicode scalar order puts U+E000 BEFORE U+1F600!
        let obj = JcsValue::Object(vec![
            ("\u{E000}".to_string(), JcsValue::Str("private".into())),
            ("\u{1F600}".to_string(), JcsValue::Str("emoji".into())),
            ("b".to_string(), JcsValue::SafeInt(2)),
            ("a".to_string(), JcsValue::SafeInt(1)),
        ]);
        let jcs = obj.to_jcs_string().unwrap();
        assert_eq!(
            jcs,
            "{\"a\":1,\"b\":2,\"\u{1F600}\":\"emoji\",\"\u{E000}\":\"private\"}"
        );
    }

    #[test]
    fn rejects_floats_and_unsafe_integers() {
        let with_float = serde_json::json!({ "amount": 12.34 });
        assert_eq!(
            JcsValue::from_json_strict(&with_float),
            Err(JcsError::FloatForbidden)
        );
        assert_eq!(
            JcsValue::safe_int(IJSON_MAX_SAFE_INT + 1),
            Err(JcsError::UnsafeInteger(IJSON_MAX_SAFE_INT + 1))
        );
    }

    #[test]
    fn encodes_i128_as_canonical_decimal_string_and_escapes_controls() {
        let val = JcsValue::Object(vec![
            ("net".into(), JcsValue::i128_str(123_456_789_012_345_678_901i128)),
            ("ctrl".into(), JcsValue::Str("a\x01\n\"\\b".into())),
        ]);
        assert_eq!(
            val.to_jcs_string().unwrap(),
            "{\"ctrl\":\"a\\u0001\\n\\\"\\\\b\",\"net\":\"123456789012345678901\"}"
        );
    }
}
