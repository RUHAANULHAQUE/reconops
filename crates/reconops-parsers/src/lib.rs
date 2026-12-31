//! `reconops-parsers`: Pure-Rust streaming CSV (30-row bank preamble scanner), zero-CVE OOXML
//! `.xlsx` (`flate2` `rust_backend`), SWIFT `MT940`, ISO 20022 `CAMT.053`, NDJSON, strict calendar
//! date validator with DLQ routing, and native-Rust fast-path adapters for all 6 Indian PGs
//! (Razorpay, Cashfree, PayU, BillDesk, Paytm, PhonePe) plus switches & corporate banks.

pub mod adapters;
pub mod camt053;
pub mod csv_stream;
pub mod dates;
pub mod mt940;
pub mod xlsx;

pub use adapters::{
    ParsedBatch, detect_gateway_from_headers, parse_bank_statement_table, parse_gateway_csv,
    parse_gateway_settlement_table, parse_ndjson_stream, parse_orders_table,
    parse_switch_attempts_table,
};
pub use camt053::{Camt053ParseResult, parse_camt053};
pub use csv_stream::{
    ParsedRow, ParsedTable, detect_delimiter, extract_utr_from_narration, header_index_map,
    normalize_header_name, parse_csv_line, parse_csv_with_preamble_scan, sanitize_csv_formula,
};
pub use dates::{DateParseError, parse_optional_timestamp, parse_strict_date};
pub use mt940::{Mt940ParseResult, parse_mt940};
pub use xlsx::{XlsxError, build_minimal_xlsx_for_test, extract_zip_entries, parse_xlsx_bytes};
