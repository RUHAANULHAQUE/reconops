//! ERP Voucher Exporters: Tally Prime XML (`<ENVELOPE>`), Zoho Books CSV, and NetSuite CSV.
//!
//! All text fields are XML-escaped or CSV-formula-sanitized, and every gateway (including all 6
//! Indian PGs: Razorpay, Cashfree, PayU, BillDesk, Paytm, PhonePe) is supported uniformly.

use reconops_core::{CurrencyCode, ErpJournalVoucher, MoneyI128};

/// Renders a balanced `ErpJournalVoucher` into Tally Prime importable `<ENVELOPE>` XML.
pub fn render_tally_prime_xml(voucher: &ErpJournalVoucher, company_name: &str) -> String {
    let date_yyyymmdd = voucher.voucher_date.format("%Y%m%d").to_string();
    let gw = xml_escape(voucher.gateway.display_name());
    let company = xml_escape(company_name);
    let mut xml = String::new();
    xml.push_str(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
        <STATICVARIABLES><SVCURRENTCOMPANY>"#,
    );
    xml.push_str(&company);
    xml.push_str("</SVCURRENTCOMPANY></STATICVARIABLES>\n      </REQUESTDESC>\n      <REQUESTDATA>\n");
    xml.push_str(&format!(
        "        <TALLYMESSAGE xmlns:UDF=\"TallyUDF\">\n          <VOUCHER VCHTYPE=\"Journal\" ACTION=\"Create\">\n            <DATE>{date_yyyymmdd}</DATE>\n            <VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>\n            <VOUCHERNUMBER>{}</VOUCHERNUMBER>\n            <NARRATION>ReconOps v2.1 {gw} Settlement Journal ({} entries)</NARRATION>\n",
        voucher.voucher_id, voucher.entry_count
    ));

    for line in &voucher.lines {
        let ledger = xml_escape(&format!("{} - {}", line.account_code, line.account_name));
        // In Tally Prime XML: Debit is negative (`ISDEEMEDPOSITIVE=Yes`), Credit is positive (`No`).
        if line.debit_minor > 0 {
            let amt = MoneyI128::new(line.debit_minor, voucher.currency).to_decimal_string();
            xml.push_str(&format!(
                "            <ALLLEDGERENTRIES.LIST>\n              <LEDGERNAME>{ledger}</LEDGERNAME>\n              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>\n              <AMOUNT>-{amt}</AMOUNT>\n            </ALLLEDGERENTRIES.LIST>\n"
            ));
        }
        if line.credit_minor > 0 {
            let amt = MoneyI128::new(line.credit_minor, voucher.currency).to_decimal_string();
            xml.push_str(&format!(
                "            <ALLLEDGERENTRIES.LIST>\n              <LEDGERNAME>{ledger}</LEDGERNAME>\n              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>\n              <AMOUNT>{amt}</AMOUNT>\n            </ALLLEDGERENTRIES.LIST>\n"
            ));
        }
    }

    xml.push_str(
        "          </VOUCHER>\n        </TALLYMESSAGE>\n      </REQUESTDATA>\n    </IMPORTDATA>\n  </BODY>\n</ENVELOPE>\n",
    );
    xml
}

/// Renders a balanced `ErpJournalVoucher` into Zoho Books Journal CSV (formula-sanitized).
pub fn render_zoho_books_csv(voucher: &ErpJournalVoucher) -> String {
    let mut out = String::from(
        "Journal Date,Reference Number,Journal Number Prefix,Notes,Currency,Account Code,Account Name,Description,Debit,Credit\n",
    );
    let date = voucher.voucher_date.format("%Y-%m-%d").to_string();
    let ref_no = csv_escape(&format!(
        "RECON-{}-{}",
        voucher.gateway.canonical_name().to_ascii_uppercase(),
        voucher.voucher_date.format("%Y%m%d")
    ));
    let notes = csv_escape(&format!(
        "ReconOps v2.1 {} settlement journal ({} entries)",
        voucher.gateway.display_name(),
        voucher.entry_count
    ));
    for line in &voucher.lines {
        let dr = fmt_minor_opt(line.debit_minor, voucher.currency);
        let cr = fmt_minor_opt(line.credit_minor, voucher.currency);
        out.push_str(&format!(
            "{date},{ref_no},JRN,{notes},{},{},{},{},{dr},{cr}\n",
            voucher.currency.as_str(),
            csv_escape(&line.account_code),
            csv_escape(&line.account_name),
            csv_escape(&line.narration),
        ));
    }
    out
}

/// Renders a balanced `ErpJournalVoucher` into Oracle NetSuite Journal Entry CSV (formula-sanitized).
pub fn render_netsuite_csv(voucher: &ErpJournalVoucher, subsidiary: &str) -> String {
    let mut out = String::from(
        "External ID,Subsidiary,Date,Currency,Account,Debit,Credit,Memo,Gateway\n",
    );
    let date = voucher.voucher_date.format("%Y-%m-%d").to_string();
    let ext_id = csv_escape(&voucher.voucher_id.to_string());
    let sub = csv_escape(subsidiary);
    let gw = csv_escape(voucher.gateway.display_name());
    for line in &voucher.lines {
        let dr = fmt_minor_opt(line.debit_minor, voucher.currency);
        let cr = fmt_minor_opt(line.credit_minor, voucher.currency);
        out.push_str(&format!(
            "{ext_id},{sub},{date},{},{},{dr},{cr},{},{gw}\n",
            voucher.currency.as_str(),
            csv_escape(&format!("{} {}", line.account_code, line.account_name)),
            csv_escape(&line.narration),
        ));
    }
    out
}

fn fmt_minor_opt(minor: i128, ccy: CurrencyCode) -> String {
    if minor == 0 {
        "0.00".to_string()
    } else {
        MoneyI128::new(minor, ccy).to_decimal_string()
    }
}

pub fn xml_escape(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// RFC-4180 CSV field quoting combined with spreadsheet formula-injection neutralization.
pub fn csv_escape(raw: &str) -> String {
    let trimmed = raw.trim_start();
    let safe = if let Some(first) = trimmed.chars().next() {
        if matches!(first, '=' | '@' | '\t' | '\r') {
            format!("'{raw}")
        } else if matches!(first, '+' | '-') {
            let rest = &trimmed[1..];
            let pure_num = !rest.is_empty()
                && rest
                    .chars()
                    .all(|c| c.is_ascii_digit() || c == '.' || c == ',');
            if pure_num {
                raw.to_string()
            } else {
                format!("'{raw}")
            }
        } else {
            raw.to_string()
        }
    } else {
        raw.to_string()
    };

    if safe.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", safe.replace('"', "\"\""))
    } else {
        safe
    }
}
