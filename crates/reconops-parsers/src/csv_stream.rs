//! Streaming RFC-4180 CSV parser with UTF-8 BOM stripping, 30-row Indian bank preamble scanner,
//! narration UTR extractor, and CSV formula-injection sanitizer.

use reconops_core::normalize_utr;
use regex::Regex;
use std::collections::BTreeMap;
use std::sync::OnceLock;

/// Parses a single CSV/TSV line following RFC-4180 quoted field semantics.
pub fn parse_csv_line(line: &str, delimiter: u8) -> Vec<String> {
    let bytes = line.as_bytes();
    let mut fields = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut i = 0;

    while i < bytes.len() {
        let b = bytes[i];
        if in_quotes {
            if b == b'"' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'"' {
                    cur.push('"');
                    i += 2;
                    continue;
                }
                in_quotes = false;
                i += 1;
                continue;
            }
            // Safe UTF-8 char step
            let ch = line[i..].chars().next().unwrap();
            cur.push(ch);
            i += ch.len_utf8();
        } else if b == b'"' && cur.is_empty() {
            in_quotes = true;
            i += 1;
        } else if b == delimiter {
            fields.push(cur.trim().to_string());
            cur.clear();
            i += 1;
        } else {
            let ch = line[i..].chars().next().unwrap();
            cur.push(ch);
            i += ch.len_utf8();
        }
    }
    fields.push(cur.trim().to_string());
    fields
}

/// Detects delimiter (comma, tab, semicolon, pipe) from header candidates.
pub fn detect_delimiter(sample_lines: &[&str]) -> u8 {
    let candidates = *b",\t;|";
    let mut best = b',';
    let mut best_score = 0usize;
    for delim in candidates {
        let score: usize = sample_lines
            .iter()
            .take(30)
            .map(|l| l.bytes().filter(|&b| b == delim).count())
            .max()
            .unwrap_or(0);
        if score > best_score {
            best_score = score;
            best = delim;
        }
    }
    best
}

/// Parsed tabular sheet after preamble scanning.
#[derive(Debug, Clone)]
pub struct ParsedTable {
    pub header_row_index: usize,
    pub headers: Vec<String>,
    /// Normalized lowercase snake-case headers for O(1) lookup.
    pub normalized_headers: Vec<String>,
    pub rows: Vec<ParsedRow>,
}

#[derive(Debug, Clone)]
pub struct ParsedRow {
    /// 1-indexed line number in the original file.
    pub line_number: u64,
    pub byte_offset: u64,
    pub values: Vec<String>,
}

impl ParsedRow {
    pub fn get<'a>(&'a self, header_idx: &BTreeMap<String, usize>, candidates: &[&str]) -> Option<&'a str> {
        for cand in candidates {
            if let Some(&idx) = header_idx.get(*cand)
                && let Some(v) = self.values.get(idx) {
                    let t = v.trim();
                    if !t.is_empty() {
                        return Some(t);
                    }
                }
        }
        None
    }
}

pub fn normalize_header_name(raw: &str) -> String {
    let trimmed = raw.trim().trim_start_matches('\u{feff}');
    let mut out = String::with_capacity(trimmed.len());
    let mut prev_us = false;
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_us = false;
        } else if !prev_us && !out.is_empty() {
            out.push('_');
            prev_us = true;
        }
    }
    out.trim_end_matches('_').to_string()
}

/// Scans up to the first 30 lines of an Indian bank/PG CSV to skip corporate metadata preambles
/// (account title, branch address, date-range banner) and locate the real tabular header row.
pub fn parse_csv_with_preamble_scan(input: &str) -> ParsedTable {
    let cleaned = input.strip_prefix('\u{feff}').unwrap_or(input);
    let mut line_offsets: Vec<(u64, &str)> = Vec::new();
    let mut offset = 0u64;
    for raw_line in cleaned.split('\n') {
        let trimmed = raw_line.trim_end_matches('\r');
        line_offsets.push((offset, trimmed));
        offset += (raw_line.len() as u64) + 1;
    }

    let sample: Vec<&str> = line_offsets.iter().take(30).map(|(_, l)| *l).collect();
    let delimiter = detect_delimiter(&sample);

    // Header heuristic: look across first 30 lines for the line with the most known finance keywords
    // and at least 3 columns.
    let keywords = [
        "order", "payment", "amount", "gross", "net", "fee", "tax", "gst", "utr", "date",
        "narration", "description", "particulars", "credit", "debit", "withdrawal", "deposit",
        "balance", "settlement", "gateway", "status", "rrn", "merchant", "transaction", "txn",
        "chq", "ref", "value_date", "entity", "type",
    ];

    let mut header_idx = 0usize;
    let mut best_score = 0usize;
    for (idx, (_, line)) in line_offsets.iter().take(30).enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let cols = parse_csv_line(line, delimiter);
        if cols.len() < 3 {
            continue;
        }
        let mut score = cols.len();
        for c in &cols {
            let norm = normalize_header_name(c);
            if keywords.iter().any(|kw| norm.contains(kw)) {
                score += 10;
            }
        }
        if score > best_score {
            best_score = score;
            header_idx = idx;
        }
    }

    let headers = line_offsets
        .get(header_idx)
        .map(|(_, l)| parse_csv_line(l, delimiter))
        .unwrap_or_default();
    let normalized_headers: Vec<String> = headers.iter().map(|h| normalize_header_name(h)).collect();

    let mut rows = Vec::new();
    for (idx, (byte_off, line)) in line_offsets.iter().enumerate().skip(header_idx + 1) {
        if line.trim().is_empty() {
            continue;
        }
        // Skip Indian bank footer separator lines (`********`, `--------`, `Total`)
        let t = line.trim();
        if t.bytes().all(|b| b == b'*' || b == b'-' || b == b'=' || b == b',') {
            continue;
        }
        let values = parse_csv_line(line, delimiter);
        if values.iter().all(|v| v.trim().is_empty()) {
            continue;
        }
        rows.push(ParsedRow {
            line_number: (idx + 1) as u64,
            byte_offset: *byte_off,
            values,
        });
    }

    ParsedTable {
        header_row_index: header_idx,
        headers,
        normalized_headers,
        rows,
    }
}

pub fn header_index_map(normalized_headers: &[String]) -> BTreeMap<String, usize> {
    let mut map = BTreeMap::new();
    for (i, h) in normalized_headers.iter().enumerate() {
        map.entry(h.clone()).or_insert(i);
    }
    map
}

/// Sanitizes cell text for safe CSV/Excel export (neutralizes spreadsheet formula injection
/// payloads starting with `=`, `+`, `-`, `@`, `\t`, `\r` unless strictly numeric).
pub fn sanitize_csv_formula(cell: &str) -> String {
    let trimmed = cell.trim_start();
    if let Some(first) = trimmed.chars().next() {
        if matches!(first, '=' | '@' | '\t' | '\r') {
            return format!("'{cell}");
        }
        if matches!(first, '+' | '-') {
            let rest = &trimmed[1..];
            let is_pure_number = !rest.is_empty()
                && rest
                    .chars()
                    .all(|c| c.is_ascii_digit() || c == '.' || c == ',');
            if !is_pure_number {
                return format!("'{cell}");
            }
        }
    }
    cell.to_string()
}

/// Extracts Indian NEFT / RTGS / IMPS / UPI / PG Settlement UTR references from free-text bank
/// narrations (HDFC, ICICI, Axis, SBI, Yes Bank, Kotak, etc.).
pub fn extract_utr_from_narration(narration: &str) -> Option<String> {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    let regexes = PATTERNS.get_or_init(|| {
        vec![
            // Explicit UTR / Ref label: UTR:HDFCN2605100001 or UTR/YESB260510123456
            Regex::new(r"(?i)\b(?:UTR|REF|RRN)[:/\s-]+([A-Z0-9]{10,24})\b").unwrap(),
            // Indian bank NEFT/RTGS standard 16-22 char IFSC-prefixed UTR (HDFC, ICIC, UTIB, SBIN, YESB, KKBK, AXIS, RATN, IDFB)
            Regex::new(r"\b((?:HDFC|ICIC|UTIB|SBIN|YESB|KKBK|AXIS|RATN|IDFB|BARB|PUNB|CNRB|INDB)[A-Z0-9]{8,18})\b").unwrap(),
            // Gateway-prefixed UTRs (RZP, CF, PPE, PAYU, BDK, PTM)
            Regex::new(r"\b((?:RZP|CF|PPE|PAYU|PTM|BDK)[A-Z0-9]{8,18})\b").unwrap(),
            // NEFT/RTGS/IMPS slash-delimited bank narrations (e.g., NEFT CR-HDFC0000240-RAZORPAY-N166261234567890)
            Regex::new(r"(?i)\b(?:NEFT|RTGS|IMPS|UPI)[/\-\s]+([A-Z0-9]{12,22})\b").unwrap(),
            // Pure 12-digit IMPS/UPI RRN fallback
            Regex::new(r"\b(\d{12})\b").unwrap(),
        ]
    });

    let upper = narration.to_ascii_uppercase();
    for re in regexes {
        if let Some(caps) = re.captures(&upper)
            && let Some(m) = caps.get(1)
                && let Some(utr) = normalize_utr(Some(m.as_str())) {
                    return Some(utr);
                }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_indian_bank_preamble_and_extracts_utr() {
        let hdfc_csv = "\u{feff}HDFC BANK LIMITED\nAccount No: 50200011223344\nStatement From 01/06/2026 To 30/06/2026\n\nDate,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance\n15/06/2026,\"NEFT CR-RAZORPAY-HDFCN26061500991\",0001,15/06/2026,,\"1,25,000.00\",\"5,00,000.00\"\n";
        let tbl = parse_csv_with_preamble_scan(hdfc_csv);
        assert_eq!(tbl.header_row_index, 4);
        assert_eq!(tbl.rows.len(), 1);
        assert_eq!(
            extract_utr_from_narration(&tbl.rows[0].values[1]),
            Some("HDFCN26061500991".to_string())
        );
    }

    #[test]
    fn neutralizes_csv_formula_injection_while_preserving_negative_numbers() {
        assert_eq!(sanitize_csv_formula("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
        assert_eq!(sanitize_csv_formula("@SUM(A1:A10)"), "'@SUM(A1:A10)");
        assert_eq!(sanitize_csv_formula("+1+1"), "'+1+1");
        assert_eq!(sanitize_csv_formula("-1250.50"), "-1250.50");
    }
}
