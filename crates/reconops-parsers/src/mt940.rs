//! SWIFT MT940 corporate bank statement parser (`:25:`, `:60F:`, `:61:` with `RC`/`RD`/`C`/`D`
//! and Subfield 9 reference, multi-line `:86:` narrative + UTR extraction, zero-float `i128` amounts).

use crate::csv_stream::extract_utr_from_narration;
use chrono::{NaiveDate, Utc};
use reconops_core::{
    BankDirection, BankStatement, CurrencyCode, DlqRecord, MoneyI128, normalize_utr,
    parse_accounting_amount,
};
use reconops_crypto::record_blake3_id;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct Mt940ParseResult {
    pub statements: Vec<BankStatement>,
    pub dlq: Vec<DlqRecord>,
}

/// Parses a SWIFT MT940 statement file into canonical `BankStatement` records + DLQ errors.
pub fn parse_mt940(org_id: Uuid, bank_name: &str, source_name: &str, raw: &str) -> Mt940ParseResult {
    let now = Utc::now();
    let mut statements = Vec::new();
    let mut dlq = Vec::new();

    let mut account_id = "UNKNOWN_MT940_ACCT".to_string();
    let mut currency = CurrencyCode::INR;

    // Group MT940 tagged blocks (`:TAG:value` with multi-line continuations)
    let mut tags: Vec<(u64, String, String)> = Vec::new();
    for (idx, raw_line) in raw.lines().enumerate() {
        let line = raw_line.trim_end_matches('\r');
        if line.starts_with(':')
            && let Some(second_colon) = line[1..].find(':') {
                let tag = line[1..1 + second_colon].to_string();
                let val = line[2 + second_colon..].to_string();
                tags.push(((idx + 1) as u64, tag, val));
                continue;
            }
        if let Some(last) = tags.last_mut()
            && !line.is_empty() && line != "-" {
                last.2.push(' ');
                last.2.push_str(line.trim());
            }
    }

    let mut i = 0usize;
    while i < tags.len() {
        let (line_no, tag, val) = &tags[i];
        match tag.as_str() {
            "25" => {
                account_id = val.trim().to_string();
            }
            "60F" | "60M" => {
                // Format: C/D + YYMMDD + 3-letter CCY + amount (e.g., C260615INR500000,00)
                let v = val.trim();
                if v.len() >= 10
                    && let Ok(c) = CurrencyCode::from_iso(&v[7..10]) {
                        currency = c;
                    }
            }
            "61" => {
                // Collect following `:86:` tag if present
                let mut narration = String::new();
                if i + 1 < tags.len() && tags[i + 1].1 == "86" {
                    narration = tags[i + 1].2.trim().to_string();
                    i += 1;
                }
                match parse_mt940_61_line(org_id, bank_name, &account_id, currency, val, &narration) {
                    Ok(stmt) => statements.push(stmt),
                    Err(msg) => dlq.push(DlqRecord {
                        id: Uuid::now_v7(),
                        org_id,
                        source_name: source_name.to_string(),
                        row_number: *line_no,
                        byte_offset: None,
                        reason_code: "MT940_LINE_PARSE_ERROR".into(),
                        error_message: msg,
                        raw_payload: format!(":61:{val} | :86:{narration}"),
                        replayed: false,
                        created_at: now,
                    }),
                }
            }
            _ => {}
        }
        i += 1;
    }

    Mt940ParseResult { statements, dlq }
}

fn parse_mt940_61_line(
    org_id: Uuid,
    bank_name: &str,
    account_id: &str,
    currency: CurrencyCode,
    tag61: &str,
    narration: &str,
) -> Result<BankStatement, String> {
    let s = tag61.trim();
    if s.len() < 12 {
        return Err("MT940 :61: line too short".into());
    }
    // Value date YYMMDD
    let yy: i32 = s[0..2].parse().map_err(|_| "invalid YY in :61:")?;
    let mm: u32 = s[2..4].parse().map_err(|_| "invalid MM in :61:")?;
    let dd: u32 = s[4..6].parse().map_err(|_| "invalid DD in :61:")?;
    let value_date =
        NaiveDate::from_ymd_opt(2000 + yy, mm, dd).ok_or_else(|| format!("invalid :61: date {}", &s[0..6]))?;

    let mut pos = 6usize;
    // Optional 4-digit entry date MMDD
    if s.len() >= pos + 4 && s[pos..pos + 4].bytes().all(|b| b.is_ascii_digit()) {
        pos += 4;
    }

    // Direction: RC (reversal of credit -> Debit), RD (reversal of debit -> Credit), C (Credit), D (Debit)
    let rest = &s[pos..];
    let (direction, after_dir) = if let Some(r) = rest.strip_prefix("RC") {
        (BankDirection::Debit, r)
    } else if let Some(r) = rest.strip_prefix("RD") {
        (BankDirection::Credit, r)
    } else if let Some(r) = rest.strip_prefix('C') {
        (BankDirection::Credit, r)
    } else if let Some(r) = rest.strip_prefix('D') {
        (BankDirection::Debit, r)
    } else {
        return Err(format!("missing C/D/RC/RD indicator in :61: '{s}'"));
    };

    // Optional 1-letter funds code (e.g., 'R' or 'N' before digit)
    let after_funds = if after_dir
        .as_bytes()
        .first()
        .is_some_and(|b| b.is_ascii_alphabetic())
    {
        &after_dir[1..]
    } else {
        after_dir
    };

    // Amount digits + comma decimal until transaction type code (e.g. NTRF, NMSC, FCHG)
    let amt_end = after_funds
        .find(|c: char| !c.is_ascii_digit() && c != ',' && c != '.')
        .unwrap_or(after_funds.len());
    let amt_raw = &after_funds[..amt_end];
    if amt_raw.is_empty() {
        return Err(format!("missing amount in :61: '{s}'"));
    }
    let parsed_amt = parse_accounting_amount(amt_raw, currency)
        .map_err(|e| format!("invalid MT940 amount '{amt_raw}': {e}"))?;
    let signed_minor = match direction {
        BankDirection::Credit => parsed_amt.minor.abs(),
        BankDirection::Debit => -parsed_amt.minor.abs(),
    };

    // Remainder contains 4-char tx type (e.g. NTRF) + customer ref + `//` bank ref + optional Subfield 9
    let tail = &after_funds[amt_end..];
    let ref_part = if tail.len() > 4 { &tail[4..] } else { tail };
    let bank_ref = ref_part
        .split("//")
        .nth(1)
        .map(|r| r.split_whitespace().next().unwrap_or(r))
        .and_then(|r| normalize_utr(Some(r)));
    let cust_ref = ref_part
        .split("//")
        .next()
        .and_then(|r| normalize_utr(Some(r)));

    let utr = extract_utr_from_narration(narration)
        .or(bank_ref)
        .or(cust_ref);

    let full_narr = if narration.is_empty() {
        ref_part.trim().to_string()
    } else {
        narration.to_string()
    };

    let id = record_blake3_id(
        org_id,
        "mt940",
        account_id,
        &[
            &value_date.to_string(),
            &signed_minor.to_string(),
            utr.as_deref().unwrap_or(""),
            &full_narr,
        ],
    );

    Ok(BankStatement {
        id,
        org_id,
        bank_name: bank_name.to_string(),
        bank_account: account_id.to_string(),
        utr_number: utr,
        direction,
        signed_amount: MoneyI128::new(signed_minor, currency),
        value_date,
        booking_date: Some(value_date),
        narration: full_narr,
        closing_balance: None,
        statement_ref: Some(ref_part.trim().to_string()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_swift_mt940_credits_reversals_and_multiline_86() {
        let mt940 = "\
:20:STMT20260615
:25:50200011223344
:60F:C260615INR100000,00
:61:2606150615C125000,50NTRFNONREF//HDFCN26061500111
:86:NEFT CR RAZORPAY SETTLEMENT
UTR:HDFCN26061500111
:61:2606150615RC5000,00NTRFNONREF//HDFCN26061500112
:86:REVERSAL CLAWBACK
:62F:C260615INR220000,50
";
        let res = parse_mt940(Uuid::now_v7(), "HDFC", "hdfc.mt940", mt940);
        assert!(res.dlq.is_empty());
        assert_eq!(res.statements.len(), 2);
        assert_eq!(res.statements[0].signed_amount, MoneyI128::inr(12_500_050));
        assert_eq!(res.statements[0].utr_number.as_deref(), Some("HDFCN26061500111"));
        // RC = reversal of credit -> Debit (-500,000 paise)
        assert_eq!(res.statements[1].direction, BankDirection::Debit);
        assert_eq!(res.statements[1].signed_amount, MoneyI128::inr(-500_000));
    }
}
