//! `i128` fixed-point multi-currency money, ISO-4217 exponents, FX conversion, and exact
//! accounting string parser. Zero floating-point arithmetic is permitted anywhere in this module.

use serde::{Deserialize, Serialize};
use std::fmt;
use thiserror::Error;

/// Fixed-point FX rate scale factor: `100_000_000` (10^8).
/// Example: `1 USD = 84.25000000 INR` is encoded as `8_425_000_000i128`.
pub const FX_RATE_SCALE: i128 = 100_000_000;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum MoneyError {
    #[error("currency mismatch: cannot combine {0} and {1}")]
    CurrencyMismatch(CurrencyCode, CurrencyCode),
    #[error("integer overflow during fixed-point monetary operation")]
    Overflow,
    #[error("invalid currency code '{0}'")]
    InvalidCurrency(String),
    #[error("invalid accounting amount string '{0}'")]
    InvalidAmount(String),
    #[error("invalid FX rate {0} (must be positive)")]
    InvalidFxRate(i128),
}

/// ISO-4217 3-letter uppercase currency code with exact minor-unit decimal exponent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct CurrencyCode {
    pub code: [u8; 3],
    pub exponent: u8,
}

impl CurrencyCode {
    pub const INR: Self = Self { code: *b"INR", exponent: 2 };
    pub const USD: Self = Self { code: *b"USD", exponent: 2 };
    pub const EUR: Self = Self { code: *b"EUR", exponent: 2 };
    pub const GBP: Self = Self { code: *b"GBP", exponent: 2 };
    pub const AED: Self = Self { code: *b"AED", exponent: 2 };
    pub const SGD: Self = Self { code: *b"SGD", exponent: 2 };
    pub const JPY: Self = Self { code: *b"JPY", exponent: 0 };
    pub const KWD: Self = Self { code: *b"KWD", exponent: 3 };
    pub const BHD: Self = Self { code: *b"BHD", exponent: 3 };

    pub fn from_iso(raw: &str) -> Result<Self, MoneyError> {
        let s = raw.trim().to_ascii_uppercase();
        let bytes = s.as_bytes();
        if bytes.len() != 3 || !bytes.iter().all(|b| b.is_ascii_uppercase()) {
            return Err(MoneyError::InvalidCurrency(raw.to_string()));
        }
        let code = [bytes[0], bytes[1], bytes[2]];
        let exponent = match &code {
            b"JPY" | b"KRW" | b"VND" | b"CLP" => 0,
            b"KWD" | b"BHD" | b"OMR" | b"JOD" | b"TND" => 3,
            _ => 2,
        };
        Ok(Self { code, exponent })
    }

    pub fn as_str(&self) -> &str {
        std::str::from_utf8(&self.code).unwrap_or("INR")
    }

    pub fn minor_unit_scale(&self) -> i128 {
        10i128.pow(u32::from(self.exponent))
    }
}

impl Default for CurrencyCode {
    fn default() -> Self {
        Self::INR
    }
}

impl fmt::Display for CurrencyCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Exact integer minor-unit monetary value (`i128` paise / cents / fils).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct MoneyI128 {
    pub minor: i128,
    pub currency: CurrencyCode,
}

impl MoneyI128 {
    pub const fn new(minor: i128, currency: CurrencyCode) -> Self {
        Self { minor, currency }
    }

    pub const fn inr(paise: i128) -> Self {
        Self { minor: paise, currency: CurrencyCode::INR }
    }

    pub const fn zero(currency: CurrencyCode) -> Self {
        Self { minor: 0, currency }
    }

    pub fn is_zero(&self) -> bool {
        self.minor == 0
    }

    pub fn abs(self) -> Result<Self, MoneyError> {
        let m = self.minor.checked_abs().ok_or(MoneyError::Overflow)?;
        Ok(Self { minor: m, currency: self.currency })
    }

    pub fn checked_neg(self) -> Result<Self, MoneyError> {
        let m = self.minor.checked_neg().ok_or(MoneyError::Overflow)?;
        Ok(Self { minor: m, currency: self.currency })
    }

    pub fn checked_add(self, rhs: Self) -> Result<Self, MoneyError> {
        if self.currency != rhs.currency {
            return Err(MoneyError::CurrencyMismatch(self.currency, rhs.currency));
        }
        let m = self.minor.checked_add(rhs.minor).ok_or(MoneyError::Overflow)?;
        Ok(Self { minor: m, currency: self.currency })
    }

    pub fn checked_sub(self, rhs: Self) -> Result<Self, MoneyError> {
        if self.currency != rhs.currency {
            return Err(MoneyError::CurrencyMismatch(self.currency, rhs.currency));
        }
        let m = self.minor.checked_sub(rhs.minor).ok_or(MoneyError::Overflow)?;
        Ok(Self { minor: m, currency: self.currency })
    }

    pub fn checked_mul_int(self, factor: i128) -> Result<Self, MoneyError> {
        let m = self.minor.checked_mul(factor).ok_or(MoneyError::Overflow)?;
        Ok(Self { minor: m, currency: self.currency })
    }

    /// Computes `self * bps / 10_000` using symmetric half-away-from-zero integer rounding.
    pub fn bps_half_up(self, bps: i64) -> Result<Self, MoneyError> {
        let prod = self.minor.checked_mul(i128::from(bps)).ok_or(MoneyError::Overflow)?;
        let rounded = div_round_half_up_i128(prod, 10_000)?;
        Ok(Self { minor: rounded, currency: self.currency })
    }

    /// Computes `self * bps / 10_000` using floor division toward zero.
    pub fn bps_trunc(self, bps: i64) -> Result<Self, MoneyError> {
        let prod = self.minor.checked_mul(i128::from(bps)).ok_or(MoneyError::Overflow)?;
        Ok(Self { minor: prod / 10_000, currency: self.currency })
    }

    /// Splits an amount into an exact 50/50 pair `(first, second)` such that `first + second == self`.
    /// Used for exact intra-state CGST + SGST splits (positive debits and negative reversals).
    pub fn split_half(self) -> (Self, Self) {
        let first = self.minor / 2;
        let second = self.minor - first;
        (
            Self { minor: first, currency: self.currency },
            Self { minor: second, currency: self.currency },
        )
    }

    /// Converts `self` into `target` currency using an exact fixed-point FX rate scaled by `10^8`
    /// plus an optional FX markup in basis points (`markup_bps`, e.g. `+150` = +1.50% markup).
    /// Accounts cleanly for different ISO-4217 minor-unit exponents (e.g., `JPY` exp 0 -> `INR` exp 2,
    /// `KWD` exp 3 -> `INR` exp 2).
    pub fn convert_fx(
        self,
        rate_scaled_1e8: i128,
        markup_bps: i32,
        target: CurrencyCode,
    ) -> Result<Self, MoneyError> {
        if rate_scaled_1e8 <= 0 {
            return Err(MoneyError::InvalidFxRate(rate_scaled_1e8));
        }
        // Effective rate with markup: rate * (10_000 + markup_bps) / 10_000
        let markup_num = 10_000i128 + i128::from(markup_bps);
        if markup_num <= 0 {
            return Err(MoneyError::InvalidFxRate(rate_scaled_1e8));
        }
        let eff_rate = div_round_half_up_i128(
            rate_scaled_1e8.checked_mul(markup_num).ok_or(MoneyError::Overflow)?,
            10_000,
        )?;
        let src_scale = self.currency.minor_unit_scale();
        let dst_scale = target.minor_unit_scale();
        let num = self
            .minor
            .checked_mul(eff_rate)
            .ok_or(MoneyError::Overflow)?
            .checked_mul(dst_scale)
            .ok_or(MoneyError::Overflow)?;
        let denom = FX_RATE_SCALE
            .checked_mul(src_scale)
            .ok_or(MoneyError::Overflow)?;
        let converted = div_round_half_up_i128(num, denom)?;
        Ok(Self { minor: converted, currency: target })
    }

    /// Formats as fixed decimal string (e.g., `125050` INR -> `"1250.50"`, `-500` -> `"-5.00"`).
    pub fn to_decimal_string(&self) -> String {
        let neg = self.minor < 0;
        let abs = self.minor.unsigned_abs();
        let exp = usize::from(self.currency.exponent);
        let sign = if neg { "-" } else { "" };
        if exp == 0 {
            return format!("{sign}{abs}");
        }
        let scale = 10u128.pow(exp as u32);
        let major = abs / scale;
        let frac = abs % scale;
        format!("{sign}{major}.{frac:0exp$}")
    }

    /// Formats Indian INR with lakh/crore grouping (e.g. `₹12,45,800.00`), or `CCY 1,234.56` for non-INR.
    pub fn format_display(&self) -> String {
        let neg = self.minor < 0;
        let abs = self.minor.unsigned_abs();
        let exp = usize::from(self.currency.exponent);
        let sign = if neg { "-" } else { "" };
        let scale = 10u128.pow(exp as u32);
        let major = abs / scale;
        let frac = abs % scale;
        let major_str = major.to_string();
        let grouped = if self.currency == CurrencyCode::INR {
            group_indian_digits(&major_str)
        } else {
            group_western_digits(&major_str)
        };
        let sym = if self.currency == CurrencyCode::INR {
            "₹".to_string()
        } else {
            format!("{} ", self.currency.as_str())
        };
        if exp == 0 {
            format!("{sign}{sym}{grouped}")
        } else {
            format!("{sign}{sym}{grouped}.{frac:0exp$}")
        }
    }

    pub fn format_signed(&self) -> String {
        if self.minor > 0 {
            format!("+{}", self.format_display())
        } else {
            self.format_display()
        }
    }
}

impl fmt::Display for MoneyI128 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.format_display())
    }
}

/// Symmetric half-away-from-zero integer division for positive `denom`.
pub fn div_round_half_up_i128(num: i128, denom: i128) -> Result<i128, MoneyError> {
    if denom <= 0 {
        return Err(MoneyError::Overflow);
    }
    let half = denom / 2;
    let adjusted = if num >= 0 {
        num.checked_add(half).ok_or(MoneyError::Overflow)?
    } else {
        num.checked_sub(half).ok_or(MoneyError::Overflow)?
    };
    Ok(adjusted / denom)
}

/// Pure-integer accounting amount parser supporting Indian & international formats:
/// - `₹1,25,000.50`, `Rs. 500`, `INR 1200.00`, `(1,250.50)`, `1,250.50 Dr`, `1250,50` (MT940 comma decimal)
///
/// Never uses `f32`/`f64`.
pub fn parse_accounting_amount(raw: &str, currency: CurrencyCode) -> Result<MoneyI128, MoneyError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(MoneyI128::zero(currency));
    }

    let mut is_neg = false;
    let mut s = trimmed.to_string();

    if s.starts_with('(') && s.ends_with(')') && s.len() >= 2 {
        is_neg = true;
        s = s[1..s.len() - 1].trim().to_string();
    }

    let upper = s.to_ascii_uppercase();
    if upper.ends_with(" DR") || upper.ends_with(" DR.") || upper.ends_with("DR") && !upper.ends_with("INR") {
        // Strip trailing DR / DR.
        let cut = if upper.ends_with("DR.") {
            s.len() - 3
        } else {
            s.len() - 2
        };
        if cut > 0 {
            let before = s.as_bytes()[cut - 1];
            if before.is_ascii_whitespace() || before.is_ascii_digit() || before == b'.' {
                is_neg = true;
                s = s[..cut].trim().to_string();
            }
        }
    } else if upper.ends_with(" CR") || upper.ends_with(" CR.") {
        let cut = if upper.ends_with("CR.") {
            s.len() - 3
        } else {
            s.len() - 2
        };
        s = s[..cut].trim().to_string();
    }

    // Strip currency symbols / prefixes and spaces
    s = s
        .replace('₹', "")
        .replace("Rs.", "")
        .replace("rs.", "")
        .replace("RS.", "")
        .replace("Rs", "")
        .replace("INR", "")
        .replace("USD", "")
        .replace("EUR", "")
        .replace("GBP", "")
        .replace(['$', '€', '£'], "")
        .trim()
        .to_string();

    if let Some(rest) = s.strip_prefix('-') {
        is_neg = !is_neg;
        s = rest.trim().to_string();
    } else if let Some(rest) = s.strip_prefix('+') {
        s = rest.trim().to_string();
    }

    if s.is_empty() {
        return Ok(MoneyI128::zero(currency));
    }

    // Handle European / SWIFT MT940 comma-as-decimal when there is no '.' and exactly one ','
    // followed by 1..=3 digits (e.g., "10000,50" -> "10000.50") while preserving "1,25,000" grouping.
    let normalized = if !s.contains('.') && s.matches(',').count() == 1 {
        let parts: Vec<&str> = s.split(',').collect();
        if parts[1].len() <= 2 && parts[1].chars().all(|c| c.is_ascii_digit()) {
            format!("{}.{}", parts[0], parts[1])
        } else {
            s.replace(',', "")
        }
    } else {
        s.replace(',', "")
    };

    let clean = normalized.replace([' ', '_'], "");
    if clean.is_empty() {
        return Ok(MoneyI128::zero(currency));
    }

    let dot_parts: Vec<&str> = clean.split('.').collect();
    if dot_parts.len() > 2 {
        return Err(MoneyError::InvalidAmount(raw.to_string()));
    }

    let int_part_str = if dot_parts[0].is_empty() { "0" } else { dot_parts[0] };
    if !int_part_str.chars().all(|c| c.is_ascii_digit()) {
        return Err(MoneyError::InvalidAmount(raw.to_string()));
    }
    let major: i128 = int_part_str
        .parse()
        .map_err(|_| MoneyError::InvalidAmount(raw.to_string()))?;

    let exp = usize::from(currency.exponent);
    let scale = currency.minor_unit_scale();
    let mut minor = major.checked_mul(scale).ok_or(MoneyError::Overflow)?;

    if dot_parts.len() == 2 && !dot_parts[1].is_empty() {
        let frac_raw = dot_parts[1];
        if !frac_raw.chars().all(|c| c.is_ascii_digit()) {
            return Err(MoneyError::InvalidAmount(raw.to_string()));
        }
        if exp == 0 {
            // Half-up round first fractional digit
            if frac_raw.as_bytes()[0] >= b'5' {
                minor = minor.checked_add(1).ok_or(MoneyError::Overflow)?;
            }
        } else if frac_raw.len() <= exp {
            let mut padded = frac_raw.to_string();
            while padded.len() < exp {
                padded.push('0');
            }
            let frac_val: i128 = padded
                .parse()
                .map_err(|_| MoneyError::InvalidAmount(raw.to_string()))?;
            minor = minor.checked_add(frac_val).ok_or(MoneyError::Overflow)?;
        } else {
            let head = &frac_raw[..exp];
            let next_digit = frac_raw.as_bytes()[exp];
            let mut frac_val: i128 = head
                .parse()
                .map_err(|_| MoneyError::InvalidAmount(raw.to_string()))?;
            if next_digit >= b'5' {
                frac_val += 1;
            }
            minor = minor.checked_add(frac_val).ok_or(MoneyError::Overflow)?;
        }
    }

    if is_neg {
        minor = minor.checked_neg().ok_or(MoneyError::Overflow)?;
    }

    Ok(MoneyI128::new(minor, currency))
}

/// Multi-currency FX context attached to cross-border payment legs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FxSettlementLeg {
    pub auth_amount: MoneyI128,
    pub settle_amount: MoneyI128,
    /// FX rate scaled by `FX_RATE_SCALE` (`10^8`), mapping `auth_currency -> settle_currency`.
    pub fx_rate_scaled: i128,
    pub fx_markup_bps: i32,
}

impl FxSettlementLeg {
    pub fn same_currency(amount: MoneyI128) -> Self {
        Self {
            auth_amount: amount,
            settle_amount: amount,
            fx_rate_scaled: FX_RATE_SCALE,
            fx_markup_bps: 0,
        }
    }

    pub fn expected_settle_amount(&self) -> Result<MoneyI128, MoneyError> {
        if self.auth_amount.currency == self.settle_amount.currency {
            return Ok(self.auth_amount);
        }
        self.auth_amount
            .convert_fx(self.fx_rate_scaled, self.fx_markup_bps, self.settle_amount.currency)
    }

    /// Positive = realized FX gain (settled > accrued); negative = realized FX loss.
    pub fn realized_fx_delta(&self) -> Result<MoneyI128, MoneyError> {
        let expected = self.expected_settle_amount()?;
        self.settle_amount.checked_sub(expected)
    }
}

fn group_indian_digits(digits: &str) -> String {
    if digits.len() <= 3 {
        return digits.to_string();
    }
    let split = digits.len() - 3;
    let last3 = &digits[split..];
    let rest = &digits[..split];
    let mut parts = Vec::new();
    let mut i = rest.len();
    while i > 2 {
        parts.push(&rest[i - 2..i]);
        i -= 2;
    }
    if i > 0 {
        parts.push(&rest[..i]);
    }
    parts.reverse();
    format!("{},{last3}", parts.join(","))
}

fn group_western_digits(digits: &str) -> String {
    if digits.len() <= 3 {
        return digits.to_string();
    }
    let mut parts = Vec::new();
    let mut i = digits.len();
    while i > 3 {
        parts.push(&digits[i - 3..i]);
        i -= 3;
    }
    if i > 0 {
        parts.push(&digits[..i]);
    }
    parts.reverse();
    parts.join(",")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_indian_and_swift_accounting_strings_without_floats() {
        assert_eq!(parse_accounting_amount("₹12,45,800.75", CurrencyCode::INR).unwrap().minor, 124_580_075);
        assert_eq!(parse_accounting_amount("(1,250.50)", CurrencyCode::INR).unwrap().minor, -125_050);
        assert_eq!(parse_accounting_amount("5,000.25 Dr", CurrencyCode::INR).unwrap().minor, -500_025);
        assert_eq!(parse_accounting_amount("10000,50", CurrencyCode::INR).unwrap().minor, 1_000_050);
        assert_eq!(parse_accounting_amount("999.999", CurrencyCode::KWD).unwrap().minor, 999_999);
        assert_eq!(parse_accounting_amount("100000000000000000000.55", CurrencyCode::INR).unwrap().minor, 10_000_000_000_000_000_000_055i128);
    }

    #[test]
    fn bps_split_and_fx_conversion_exact() {
        let amt = MoneyI128::inr(1_000_000); // ₹10,000.00
        let mdr = amt.bps_half_up(180).unwrap(); // 1.80% = ₹180.00 = 18000p
        assert_eq!(mdr.minor, 18_000);
        let gst = mdr.bps_half_up(1800).unwrap(); // 18% = 3240p
        let (cgst, sgst) = gst.split_half();
        assert_eq!(cgst.minor + sgst.minor, gst.minor);

        // Odd GST split: 181 paise -> 90 + 91 = 181
        let (c, s) = MoneyI128::inr(181).split_half();
        assert_eq!(c.minor, 90);
        assert_eq!(s.minor, 91);
        assert_eq!(c.minor + s.minor, 181);

        // USD 100.00 @ 84.50 INR/USD + 0 bps markup = INR 8,450.00
        let usd = MoneyI128::new(10_000, CurrencyCode::USD);
        let inr = usd.convert_fx(8_450_000_000, 0, CurrencyCode::INR).unwrap();
        assert_eq!(inr, MoneyI128::inr(845_000));
        assert_eq!(inr.format_display(), "₹8,450.00");
        assert_eq!(MoneyI128::inr(124_580_000).format_display(), "₹12,45,800.00");
    }
}
