//! Strict calendar date & timestamp parsing for Indian gateways, corporate bank statements,
//! SWIFT MT940, ISO 20022 CAMT.053, and Excel serial dates.
//!
//! Eliminates v1's silent invalid-date bug (`12/30/2026` parsed as month 30): every invalid
//! calendar date returns `Err(DateParseError)` so the row is safely quarantined to the DLQ.

use chrono::{DateTime, NaiveDate, Utc};
use thiserror::Error;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum DateParseError {
    #[error("empty date field")]
    Empty,
    #[error("invalid calendar date '{0}'")]
    InvalidDate(String),
}

/// Strictly parses Indian & ISO dates into `NaiveDate`.
/// Supported formats:
/// - ISO-8601 date or timestamp (`2026-06-15`, `2026-06-15T14:30:00Z`, `2026-06-15 14:30:00+05:30`)
/// - Compact `YYYYMMDD` (`20260615`)
/// - Indian `DD/MM/YYYY`, `DD-MM-YYYY`, `DD.MM.YYYY` (strictly day-first; `12/30/2026` is REJECTED!)
/// - Named month `DD-MMM-YYYY`, `DD MMM YYYY`, `DD-MMM-YY` (e.g. `15-Jun-2026`, `02-MAR-26`)
/// - Short `DD/MM/YY`, `DD-MM-YY` (2000..2099)
/// - Pure integer Excel serial date (`25569..=73050`, 1970..2100)
pub fn parse_strict_date(raw: &str) -> Result<NaiveDate, DateParseError> {
    let s = raw.trim().trim_matches('"').trim();
    if s.is_empty() {
        return Err(DateParseError::Empty);
    }

    // 1. ISO-8601 RFC3339 timestamp -> convert to IST (+05:30) or keep UTC date
    if s.len() >= 10 && s.as_bytes()[4] == b'-' && s.as_bytes()[7] == b'-' {
        if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
            return Ok(dt.date_naive());
        }
        if let Ok(d) = NaiveDate::parse_from_str(&s[..10], "%Y-%m-%d") {
            return Ok(d);
        }
        return Err(DateParseError::InvalidDate(raw.to_string()));
    }

    // 2. Compact 8-digit YYYYMMDD
    if s.len() == 8 && s.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(d) = NaiveDate::parse_from_str(s, "%Y%m%d") {
            return Ok(d);
        }
        return Err(DateParseError::InvalidDate(raw.to_string()));
    }

    // 3. Pure integer Excel serial date (5 digits, e.g. 46188 = 2026-06-15)
    if (4..=5).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(serial) = s.parse::<i64>()
            && (25_569..=73_050).contains(&serial) {
                // Excel epoch: 1899-12-30 (accounts for Excel's 1900 leap-year bug)
                let epoch = NaiveDate::from_ymd_opt(1899, 12, 30).unwrap();
                if let Some(d) = epoch.checked_add_days(chrono::Days::new(serial as u64)) {
                    return Ok(d);
                }
            }
        return Err(DateParseError::InvalidDate(raw.to_string()));
    }

    // Strip optional trailing time component (`15/06/2026 14:22:10`)
    let date_token = s.split([' ', 'T']).next().unwrap_or(s);

    // 4. Named month formats: DD-MMM-YYYY, DD-MMM-YY, DD/MMM/YYYY
    for fmt in ["%d-%b-%Y", "%d-%b-%y", "%d/%b/%Y", "%d/%b/%y", "%d %b %Y"] {
        if let Ok(d) = NaiveDate::parse_from_str(date_token, fmt) {
            return Ok(d);
        }
    }
    if let Ok(d) = NaiveDate::parse_from_str(s, "%d %b %Y") {
        return Ok(d);
    }

    // 5. Strict Indian DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, DD/MM/YY, DD-MM-YY
    for sep in ['/', '-', '.'] {
        let parts: Vec<&str> = date_token.split(sep).collect();
        if parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) {
            let p0: u32 = parts[0]
                .parse()
                .map_err(|_| DateParseError::InvalidDate(raw.to_string()))?;
            let p1: u32 = parts[1]
                .parse()
                .map_err(|_| DateParseError::InvalidDate(raw.to_string()))?;
            let p2: i32 = parts[2]
                .parse()
                .map_err(|_| DateParseError::InvalidDate(raw.to_string()))?;

            // Detect YYYY/MM/DD vs DD/MM/YYYY strictly by 4-digit year placement
            if parts[0].len() == 4 {
                let year = p0 as i32;
                return NaiveDate::from_ymd_opt(year, p1, p2 as u32)
                    .ok_or_else(|| DateParseError::InvalidDate(raw.to_string()));
            }
            let year = if parts[2].len() == 2 {
                2000 + p2
            } else if parts[2].len() == 4 {
                p2
            } else {
                return Err(DateParseError::InvalidDate(raw.to_string()));
            };
            // Strict DD/MM/YYYY — month > 12 (like 12/30/2026) is REJECTED and sent to DLQ!
            return NaiveDate::from_ymd_opt(year, p1, p0)
                .ok_or_else(|| DateParseError::InvalidDate(raw.to_string()));
        }
    }

    Err(DateParseError::InvalidDate(raw.to_string()))
}

/// Parses an ISO/RFC3339 or common gateway timestamp into UTC `DateTime<Utc>`.
pub fn parse_optional_timestamp(raw: &str) -> Option<DateTime<Utc>> {
    let s = raw.trim().trim_matches('"').trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.with_timezone(&Utc));
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S") {
        return Some(naive.and_utc());
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(s, "%d/%m/%Y %H:%M:%S") {
        return Some(naive.and_utc());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_dates_that_v1_silently_corrupted() {
        assert_eq!(
            parse_strict_date("15/06/2026").unwrap(),
            NaiveDate::from_ymd_opt(2026, 6, 15).unwrap()
        );
        assert_eq!(
            parse_strict_date("15-Jun-2026").unwrap(),
            NaiveDate::from_ymd_opt(2026, 6, 15).unwrap()
        );
        assert_eq!(
            parse_strict_date("2026-06-15T18:30:00Z").unwrap(),
            NaiveDate::from_ymd_opt(2026, 6, 15).unwrap()
        );
        assert_eq!(
            parse_strict_date("46188").unwrap(),
            NaiveDate::from_ymd_opt(2026, 6, 15).unwrap()
        );
        // v1 bug: 12/30/2026 (US MM/DD/YYYY with month 30) MUST error -> DLQ!
        assert!(parse_strict_date("12/30/2026").is_err());
        assert!(parse_strict_date("31/02/2026").is_err());
        assert!(parse_strict_date("not-a-date").is_err());
    }
}
