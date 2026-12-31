//! ISO 20022 `CAMT.053` XML corporate bank statement parser.
//!
//! Handles `<Acct><Id>` IBAN/Othr extraction, multiple `<TxDtls>` splits within a single `<Ntry>`,
//! `<CdtDbtInd>` (`CRDT`/`DBIT`) + `<RvslInd>true</RvslInd>` sign flipping, `<BookgDt>`/`<ValDt>`
//! (`<Dt>` and `<DtTm>`), `<Amt Ccy="...">`, and `<EndToEndId>`/`<TxId>`/`<Ustrd>` UTR extraction.

use crate::csv_stream::extract_utr_from_narration;
use crate::dates::parse_strict_date;
use crate::xlsx::unescape_xml;
use chrono::Utc;
use reconops_core::{
    BankDirection, BankStatement, CurrencyCode, DlqRecord, MoneyI128, normalize_utr,
    parse_accounting_amount,
};
use reconops_crypto::record_blake3_id;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct Camt053ParseResult {
    pub statements: Vec<BankStatement>,
    pub dlq: Vec<DlqRecord>,
}

pub fn parse_camt053(
    org_id: Uuid,
    bank_name: &str,
    source_name: &str,
    xml: &str,
) -> Camt053ParseResult {
    let now = Utc::now();
    let mut statements = Vec::new();
    let mut dlq = Vec::new();

    let account_id = extract_block(xml, "Acct")
        .and_then(|acct| {
            extract_tag_value(acct, "IBAN").or_else(|| {
                extract_block(acct, "Othr").and_then(|o| extract_tag_value(o, "Id"))
            })
        })
        .unwrap_or_else(|| "UNKNOWN_CAMT_ACCT".to_string());

    let entries = extract_all_blocks(xml, "Ntry");
    for (idx, ntry) in entries.into_iter().enumerate() {
        let row_num = (idx + 1) as u64;
        let ntry_header = ntry.split("<NtryDtls").next().unwrap_or(ntry);
        let entry_dir_raw =
            extract_tag_value(ntry_header, "CdtDbtInd").unwrap_or_else(|| "CRDT".into());
        let entry_rvsl = extract_tag_value(ntry_header, "RvslInd")
            .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1");

        let val_date_raw = extract_block(ntry_header, "ValDt")
            .and_then(|b| extract_tag_value(b, "Dt").or_else(|| extract_tag_value(b, "DtTm")))
            .or_else(|| {
                extract_block(ntry_header, "BookgDt")
                    .and_then(|b| extract_tag_value(b, "Dt").or_else(|| extract_tag_value(b, "DtTm")))
            });

        let value_date = match val_date_raw.as_deref().map(parse_strict_date) {
            Some(Ok(d)) => d,
            _ => {
                dlq.push(DlqRecord {
                    id: Uuid::now_v7(),
                    org_id,
                    source_name: source_name.to_string(),
                    row_number: row_num,
                    byte_offset: None,
                    reason_code: "CAMT053_INVALID_DATE".into(),
                    error_message: format!("invalid or missing ValDt/BookgDt: {val_date_raw:?}"),
                    raw_payload: ntry.chars().take(400).collect(),
                    replayed: false,
                    created_at: now,
                });
                continue;
            }
        };

        let booking_date = extract_block(ntry_header, "BookgDt")
            .and_then(|b| extract_tag_value(b, "Dt").or_else(|| extract_tag_value(b, "DtTm")))
            .and_then(|raw| parse_strict_date(&raw).ok());

        let (entry_ccy, entry_amt_str) = extract_amt_tag(ntry_header)
            .unwrap_or_else(|| (CurrencyCode::INR, "0".to_string()));

        // Check for multiple `<TxDtls>` splits inside `<NtryDtls>`
        let tx_details = extract_all_blocks(ntry, "TxDtls");
        if tx_details.is_empty() {
            let narr = extract_tag_value(ntry, "AddtlNtryInf").unwrap_or_default();
            let utr = extract_utr_from_narration(&narr)
                .or_else(|| extract_tag_value(ntry, "AcctSvcrRef").and_then(|s| normalize_utr(Some(&s))));
            if let Err(err) = push_camt_statement(
                &mut statements,
                org_id,
                bank_name,
                &account_id,
                entry_ccy,
                &entry_amt_str,
                &entry_dir_raw,
                entry_rvsl,
                value_date,
                booking_date,
                utr,
                narr,
                None,
            ) {
                dlq.push(DlqRecord {
                    id: Uuid::now_v7(),
                    org_id,
                    source_name: source_name.to_string(),
                    row_number: row_num,
                    byte_offset: None,
                    reason_code: "CAMT053_AMOUNT_ERROR".into(),
                    error_message: err,
                    raw_payload: ntry.chars().take(400).collect(),
                    replayed: false,
                    created_at: now,
                });
            }
        } else {
            for (sub_i, tx) in tx_details.into_iter().enumerate() {
                let (tx_ccy, tx_amt_str) =
                    extract_amt_tag(tx).unwrap_or_else(|| (entry_ccy, entry_amt_str.clone()));
                let tx_dir = extract_tag_value(tx, "CdtDbtInd").unwrap_or_else(|| entry_dir_raw.clone());
                let tx_rvsl = extract_tag_value(tx, "RvslInd")
                    .map(|v| v.eq_ignore_ascii_case("true") || v == "1")
                    .unwrap_or(entry_rvsl);
                let end_to_end = extract_tag_value(tx, "EndToEndId");
                let tx_id = extract_tag_value(tx, "TxId");
                let ustrd = extract_tag_value(tx, "Ustrd")
                    .or_else(|| extract_tag_value(ntry, "AddtlNtryInf"))
                    .unwrap_or_default();

                let utr = extract_utr_from_narration(&ustrd)
                    .or_else(|| tx_id.as_deref().and_then(|s| normalize_utr(Some(s))))
                    .or_else(|| end_to_end.as_deref().and_then(|s| normalize_utr(Some(s))));

                if let Err(err) = push_camt_statement(
                    &mut statements,
                    org_id,
                    bank_name,
                    &account_id,
                    tx_ccy,
                    &tx_amt_str,
                    &tx_dir,
                    tx_rvsl,
                    value_date,
                    booking_date,
                    utr,
                    ustrd,
                    Some(format!("{row_num}.{sub_i}")),
                ) {
                    dlq.push(DlqRecord {
                        id: Uuid::now_v7(),
                        org_id,
                        source_name: source_name.to_string(),
                        row_number: row_num,
                        byte_offset: None,
                        reason_code: "CAMT053_TX_AMOUNT_ERROR".into(),
                        error_message: err,
                        raw_payload: tx.chars().take(400).collect(),
                        replayed: false,
                        created_at: now,
                    });
                }
            }
        }
    }

    Camt053ParseResult { statements, dlq }
}

#[allow(clippy::too_many_arguments)]
fn push_camt_statement(
    out: &mut Vec<BankStatement>,
    org_id: Uuid,
    bank_name: &str,
    account_id: &str,
    ccy: CurrencyCode,
    amt_str: &str,
    dir_raw: &str,
    rvsl: bool,
    value_date: chrono::NaiveDate,
    booking_date: Option<chrono::NaiveDate>,
    utr: Option<String>,
    narration: String,
    stmt_ref: Option<String>,
) -> Result<(), String> {
    let amt = parse_accounting_amount(amt_str, ccy).map_err(|e| e.to_string())?;
    let base_is_credit = !dir_raw.eq_ignore_ascii_case("DBIT");
    let effective_is_credit = if rvsl { !base_is_credit } else { base_is_credit };
    let (direction, signed_minor) = if effective_is_credit {
        (BankDirection::Credit, amt.minor.abs())
    } else {
        (BankDirection::Debit, -amt.minor.abs())
    };
    let id = record_blake3_id(
        org_id,
        "camt053",
        account_id,
        &[
            &value_date.to_string(),
            &signed_minor.to_string(),
            utr.as_deref().unwrap_or(""),
            stmt_ref.as_deref().unwrap_or(""),
            &narration,
        ],
    );
    out.push(BankStatement {
        id,
        org_id,
        bank_name: bank_name.to_string(),
        bank_account: account_id.to_string(),
        utr_number: utr,
        direction,
        signed_amount: MoneyI128::new(signed_minor, ccy),
        value_date,
        booking_date,
        narration,
        closing_balance: None,
        statement_ref: stmt_ref,
    });
    Ok(())
}

fn extract_amt_tag(xml: &str) -> Option<(CurrencyCode, String)> {
    let pos = xml.find("<Amt")?;
    let after = &xml[pos..];
    let gt = after.find('>')?;
    let open_tag = &after[..gt];
    let ccy = open_tag
        .find("Ccy=\"")
        .and_then(|p| {
            let rest = &open_tag[p + 5..];
            let end = rest.find('"')?;
            CurrencyCode::from_iso(&rest[..end]).ok()
        })
        .unwrap_or(CurrencyCode::INR);
    let inner = &after[gt + 1..];
    let end = inner.find("</Amt>")?;
    Some((ccy, inner[..end].trim().to_string()))
}

fn extract_block<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let pos = xml.find(&open)?;
    let after = &xml[pos..];
    let gt = after.find('>')?;
    let inner = &after[gt + 1..];
    let end = inner.find(&close)?;
    Some(&inner[..end])
}

fn extract_all_blocks<'a>(xml: &'a str, tag: &str) -> Vec<&'a str> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut blocks = Vec::new();
    let mut cursor = xml;
    while let Some(pos) = cursor.find(&open) {
        let after = &cursor[pos..];
        // Confirm exact tag boundary (`>` or whitespace)
        let boundary = after.as_bytes().get(open.len()).copied().unwrap_or(b' ');
        if boundary != b'>' && boundary != b' ' && boundary != b'/' {
            cursor = &after[open.len()..];
            continue;
        }
        let Some(gt) = after.find('>') else { break };
        let inner = &after[gt + 1..];
        let Some(end) = inner.find(&close) else { break };
        blocks.push(&inner[..end]);
        cursor = &inner[end + close.len()..];
    }
    blocks
}

fn extract_tag_value(xml: &str, tag: &str) -> Option<String> {
    extract_block(xml, tag).map(|s| unescape_xml(s.trim()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_camt053_multi_txdtls_and_reversal_indicator_flip() {
        let xml = r#"
<Document><BkToCstmrStmt><Stmt>
  <Acct><Id><Othr><Id>000405012345</Id></Othr></Id></Acct>
  <Ntry>
    <Amt Ccy="INR">15000.00</Amt>
    <CdtDbtInd>CRDT</CdtDbtInd>
    <ValDt><DtTm>2026-06-15T10:00:00Z</DtTm></ValDt>
    <NtryDtls>
      <TxDtls>
        <Refs><EndToEndId>ICICN2606150001</EndToEndId></Refs>
        <Amt Ccy="INR">10000.00</Amt>
        <RmtInf><Ustrd>CASHFREE PAYOUT UTR:ICICN2606150001</Ustrd></RmtInf>
      </TxDtls>
      <TxDtls>
        <Refs><TxId>ICICN2606150002</TxId></Refs>
        <Amt Ccy="INR">5000.00</Amt>
        <RvslInd>true</RvslInd>
        <RmtInf><Ustrd>REVERSED CREDIT</Ustrd></RmtInf>
      </TxDtls>
    </NtryDtls>
  </Ntry>
</Stmt></BkToCstmrStmt></Document>
"#;
        let res = parse_camt053(Uuid::now_v7(), "ICICI", "icici.xml", xml);
        assert!(res.dlq.is_empty());
        assert_eq!(res.statements.len(), 2);
        assert_eq!(res.statements[0].signed_amount, MoneyI128::inr(1_000_000));
        assert_eq!(res.statements[0].utr_number.as_deref(), Some("ICICN2606150001"));
        // RvslInd=true on CRDT flips to Debit!
        assert_eq!(res.statements[1].direction, BankDirection::Debit);
        assert_eq!(res.statements[1].signed_amount, MoneyI128::inr(-500_000));
    }
}
