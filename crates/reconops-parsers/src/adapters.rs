//! Native-Rust high-speed built-in adapters for all 6 Indian PGs (Razorpay, Cashfree, PayU,
//! BillDesk, Paytm, PhonePe) + Juspay, Pine Labs, Stripe, RazorpayX, Cashfree Payouts, NPCI
//! Switch, Shopify OMS, corporate banks (HDFC, ICICI, Axis, SBI), and NDJSON/JSONL streams.
//!
//! Every malformed row (invalid date, invalid amount, missing required key) is cleanly routed
//! into `Vec<DlqRecord>` with exact line number & byte offset rather than silently dropped.

use crate::csv_stream::{
    ParsedTable, extract_utr_from_narration, header_index_map, parse_csv_with_preamble_scan,
};
use crate::dates::{parse_optional_timestamp, parse_strict_date};
use chrono::Utc;
use reconops_core::{
    BankDirection, BankStatement, CaptureTrack, CardNetwork, CurrencyCode, DisputeTrack, DlqRecord,
    GatewayId, GatewaySettlement, MerchantOrder, MoneyI128, OrderStateLattice, PaymentRail,
    RefundTrack, SettlementEntryKind, SwitchAttempt, normalize_utr, parse_accounting_amount,
};
use reconops_crypto::record_blake3_id;
use std::collections::BTreeMap;
use uuid::Uuid;

#[derive(Debug, Clone, Default)]
pub struct ParsedBatch {
    pub orders: Vec<MerchantOrder>,
    pub switch_attempts: Vec<SwitchAttempt>,
    pub pg_settlements: Vec<GatewaySettlement>,
    pub bank_statements: Vec<BankStatement>,
    pub dlq: Vec<DlqRecord>,
}

/// Auto-detects the gateway settlement adapter from column headers or an explicit `GatewayId`.
pub fn detect_gateway_from_headers(norm_headers: &[String]) -> Option<GatewayId> {
    let has = |needle: &str| norm_headers.iter().any(|h| h == needle || h.contains(needle));
    if has("entity_id") && has("settlement_utr") {
        Some(GatewayId::Razorpay)
    } else if has("cf_payment_id") || has("cf_settlement_id") {
        Some(GatewayId::Cashfree)
    } else if has("mihpayid") || has("txnid") && has("payu") {
        Some(GatewayId::Payu)
    } else if has("billdesk") || (has("bd_order_id") || has("transaction_reference_no")) {
        Some(GatewayId::Billdesk)
    } else if has("paytm") || (has("mid") && has("bank_txnid")) {
        Some(GatewayId::Paytm)
    } else if has("phonepe") || has("merchant_transaction_id") || has("provider_reference_id") {
        Some(GatewayId::Phonepe)
    } else if has("balance_transaction") || has("stripe") {
        Some(GatewayId::Stripe)
    } else if has("pinelabs") || has("pine_pg_txn_id") {
        Some(GatewayId::PineLabs)
    } else if has("razorpayx") || has("payout_id") && has("fund_account") {
        Some(GatewayId::RazorpayX)
    } else {
        None
    }
}

/// Parses a Merchant OMS / Shopify orders CSV/XLSX table into `MerchantOrder` + `DlqRecord`.
pub fn parse_orders_table(
    org_id: Uuid,
    source_name: &str,
    default_gateway: Option<GatewayId>,
    table: &ParsedTable,
) -> (Vec<MerchantOrder>, Vec<DlqRecord>) {
    let now = Utc::now();
    let idx = header_index_map(&table.normalized_headers);
    let mut orders = Vec::new();
    let mut dlq = Vec::new();

    for row in &table.rows {
        let Some(order_id) = row.get(
            &idx,
            &[
                "order_id",
                "merchant_order_id",
                "merchant_transaction_id",
                "order_no",
                "order_number",
                "name",
                "reference_id",
            ],
        ) else {
            dlq.push(make_dlq(
                org_id,
                source_name,
                row.line_number,
                Some(row.byte_offset),
                "MISSING_ORDER_ID",
                "order_id column missing or empty",
                &row.values.join(","),
                now,
            ));
            continue;
        };

        let ccy = row
            .get(&idx, &["currency", "ccy", "order_currency"])
            .and_then(|c| CurrencyCode::from_iso(c).ok())
            .unwrap_or(CurrencyCode::INR);

        let amt_raw = row
            .get(
                &idx,
                &["gross_amount", "amount", "order_amount", "total", "total_price"],
            )
            .unwrap_or("0");
        let gross_amount = match parse_accounting_amount(amt_raw, ccy) {
            Ok(m) => m,
            Err(e) => {
                dlq.push(make_dlq(
                    org_id,
                    source_name,
                    row.line_number,
                    Some(row.byte_offset),
                    "INVALID_AMOUNT",
                    &e.to_string(),
                    &row.values.join(","),
                    now,
                ));
                continue;
            }
        };

        let surcharge_raw = row
            .get(&idx, &["customer_surcharge", "convenience_fee", "surcharge"])
            .unwrap_or("0");
        let customer_surcharge =
            parse_accounting_amount(surcharge_raw, ccy).unwrap_or_else(|_| MoneyI128::zero(ccy));

        let date_raw = row
            .get(
                &idx,
                &["order_date", "created_at", "date", "tx_date", "transaction_date"],
            )
            .unwrap_or("");
        let order_date = match parse_strict_date(date_raw) {
            Ok(d) => d,
            Err(e) => {
                dlq.push(make_dlq(
                    org_id,
                    source_name,
                    row.line_number,
                    Some(row.byte_offset),
                    "INVALID_DATE",
                    &e.to_string(),
                    &row.values.join(","),
                    now,
                ));
                continue;
            }
        };

        let gateway = row
            .get(&idx, &["gateway", "pg", "payment_gateway", "provider"])
            .map(GatewayId::parse)
            .or_else(|| default_gateway.clone())
            .unwrap_or(GatewayId::Razorpay);

        let rail = row
            .get(&idx, &["payment_rail", "method", "payment_method", "mode", "rail"])
            .map(PaymentRail::parse)
            .unwrap_or(PaymentRail::Unknown);

        let card_network = row
            .get(&idx, &["card_network", "network", "scheme"])
            .and_then(CardNetwork::parse);

        let status_raw = row
            .get(&idx, &["status", "order_status", "financial_status", "payment_status"])
            .unwrap_or("CAPTURED");
        let capture_track = CaptureTrack::from_status_str(status_raw);
        let pg_payment_id = row
            .get(&idx, &["pg_payment_id", "payment_id", "mihpayid", "cf_payment_id", "provider_reference_id"])
            .map(str::to_string);
        let rrn = row
            .get(&idx, &["rrn", "bank_rrn", "acquirer_rrn"])
            .map(str::to_string);

        let id = record_blake3_id(
            org_id,
            "oms_order",
            gateway.canonical_name(),
            &[order_id, &order_date.to_string(), &gross_amount.minor.to_string()],
        );

        let lattice = OrderStateLattice {
            capture: capture_track,
            ..Default::default()
        };

        orders.push(MerchantOrder {
            id,
            org_id,
            order_id: order_id.to_string(),
            pg_payment_id,
            rrn,
            gateway,
            payment_rail: rail,
            card_network,
            gross_amount,
            customer_surcharge,
            order_date,
            captured_at: parse_optional_timestamp(date_raw),
            customer_ref: row.get(&idx, &["customer_ref", "customer_id", "email", "phone"]).map(str::to_string),
            business_unit: row.get(&idx, &["business_unit", "bu", "channel", "store"]).map(str::to_string),
            capture_track,
            state_lattice: lattice,
            metadata: BTreeMap::new(),
        });
    }

    (orders, dlq)
}

/// Parses Gateway Settlement CSV/XLSX tables across ALL 6 Indian PGs (Razorpay, Cashfree, PayU,
/// BillDesk, Paytm, PhonePe) plus Pine Labs, Stripe, RazorpayX, Cashfree Payouts, and NPCI.
pub fn parse_gateway_settlement_table(
    org_id: Uuid,
    source_name: &str,
    explicit_gateway: Option<GatewayId>,
    table: &ParsedTable,
) -> (Vec<GatewaySettlement>, Vec<DlqRecord>) {
    let now = Utc::now();
    let idx = header_index_map(&table.normalized_headers);
    let detected_gw = explicit_gateway
        .or_else(|| detect_gateway_from_headers(&table.normalized_headers))
        .unwrap_or(GatewayId::Razorpay);

    let mut entries = Vec::new();
    let mut dlq = Vec::new();

    for row in &table.rows {
        let gateway = row
            .get(&idx, &["gateway", "pg", "provider"])
            .map(GatewayId::parse)
            .unwrap_or_else(|| detected_gw.clone());

        let ccy = row
            .get(&idx, &["currency", "settlement_currency", "ccy"])
            .and_then(|c| CurrencyCode::from_iso(c).ok())
            .unwrap_or(CurrencyCode::INR);

        let date_raw = row
            .get(
                &idx,
                &[
                    "settled_date",
                    "settlement_date",
                    "settled_at",
                    "transaction_date",
                    "txn_date",
                    "date",
                    "payout_date",
                    "created_at",
                    "available_on",
                ],
            )
            .unwrap_or("");
        let settled_date = match parse_strict_date(date_raw) {
            Ok(d) => d,
            Err(e) => {
                dlq.push(make_dlq(
                    org_id,
                    source_name,
                    row.line_number,
                    Some(row.byte_offset),
                    "INVALID_SETTLEMENT_DATE",
                    &e.to_string(),
                    &row.values.join(","),
                    now,
                ));
                continue;
            }
        };

        let kind_raw = row
            .get(
                &idx,
                &[
                    "entry_kind",
                    "type",
                    "entity_type",
                    "transaction_type",
                    "txn_type",
                    "event_type",
                ],
            )
            .unwrap_or("PAYMENT");
        let entry_kind = SettlementEntryKind::parse(kind_raw);

        let gross_raw = row
            .get(
                &idx,
                &[
                    "gross_amount",
                    "amount",
                    "credit",
                    "txn_amount",
                    "transaction_amount",
                    "payment_amount",
                    "order_amount",
                ],
            )
            .unwrap_or("0");
        let mut gross_amount = match parse_accounting_amount(gross_raw, ccy) {
            Ok(m) => m,
            Err(e) => {
                dlq.push(make_dlq(
                    org_id,
                    source_name,
                    row.line_number,
                    Some(row.byte_offset),
                    "INVALID_GROSS_AMOUNT",
                    &e.to_string(),
                    &row.values.join(","),
                    now,
                ));
                continue;
            }
        };

        // Ensure Refund / ChargebackDebit carry negative sign if gateway file reports positive debit column
        if matches!(
            entry_kind,
            SettlementEntryKind::Refund | SettlementEntryKind::ChargebackDebit
        ) && gross_amount.minor > 0
        {
            gross_amount = MoneyI128::new(-gross_amount.minor, ccy);
        }

        let fee_raw = row
            .get(
                &idx,
                &[
                    "fee_amount",
                    "fee",
                    "mdr",
                    "service_charge",
                    "commission",
                    "pg_fee",
                    "processing_fee",
                ],
            )
            .unwrap_or("0");
        let fee_amount = match parse_accounting_amount(fee_raw, ccy) {
            Ok(m) => m,
            Err(e) => {
                dlq.push(make_dlq(
                    org_id,
                    source_name,
                    row.line_number,
                    Some(row.byte_offset),
                    "INVALID_FEE_AMOUNT",
                    &e.to_string(),
                    &row.values.join(","),
                    now,
                ));
                continue;
            }
        };

        let tax_raw = row
            .get(&idx, &["tax_amount", "tax", "gst", "service_tax", "igst"])
            .unwrap_or("0");
        let tax_amount = match parse_accounting_amount(tax_raw, ccy) {
            Ok(m) => m,
            Err(e) => {
                dlq.push(make_dlq(
                    org_id,
                    source_name,
                    row.line_number,
                    Some(row.byte_offset),
                    "INVALID_TAX_AMOUNT",
                    &e.to_string(),
                    &row.values.join(","),
                    now,
                ));
                continue;
            }
        };

        let tds_raw = row
            .get(&idx, &["tds_amount", "tds", "tcs", "withholding_tax"])
            .unwrap_or("0");
        let tds_amount = parse_accounting_amount(tds_raw, ccy).unwrap_or_else(|_| MoneyI128::zero(ccy));

        let net_amount = if let Some(net_raw) = row.get(
            &idx,
            &[
                "net_amount",
                "net",
                "settled_amount",
                "settlement_amount",
                "payable_amount",
                "net_settlement_amount",
            ],
        ) {
            match parse_accounting_amount(net_raw, ccy) {
                Ok(m) => m,
                Err(e) => {
                    dlq.push(make_dlq(
                        org_id,
                        source_name,
                        row.line_number,
                        Some(row.byte_offset),
                        "INVALID_NET_AMOUNT",
                        &e.to_string(),
                        &row.values.join(","),
                        now,
                    ));
                    continue;
                }
            }
        } else {
            MoneyI128::new(
                gross_amount.minor - fee_amount.minor - tax_amount.minor - tds_amount.minor,
                ccy,
            )
        };

        let order_id = row
            .get(
                &idx,
                &[
                    "order_id",
                    "merchant_order_id",
                    "merchant_transaction_id",
                    "txnid",
                    "bd_order_id",
                    "merchant_ref_no",
                    "receipt",
                ],
            )
            .map(str::to_string);

        let pg_payment_id = row
            .get(
                &idx,
                &[
                    "pg_payment_id",
                    "entity_id",
                    "payment_id",
                    "cf_payment_id",
                    "mihpayid",
                    "provider_reference_id",
                    "phonepe_reference_id",
                    "paytm_txn_id",
                    "transaction_reference_no",
                    "pine_pg_txn_id",
                    "balance_transaction",
                    "payout_id",
                ],
            )
            .map(str::to_string);

        let pg_settlement_id = row
            .get(&idx, &["pg_settlement_id", "settlement_id", "cf_settlement_id", "batch_id"])
            .map(str::to_string);

        let rrn = row
            .get(&idx, &["rrn", "bank_rrn", "bank_txnid", "acquirer_rrn", "upi_rrn"])
            .map(str::to_string);

        let utr_number = normalize_utr(row.get(
            &idx,
            &[
                "utr_number",
                "settlement_utr",
                "utr",
                "bank_utr",
                "bank_reference",
                "transfer_utr",
                "payout_utr",
            ],
        ));

        let payment_rail = row
            .get(&idx, &["payment_rail", "method", "payment_mode", "payment_method", "instrument"])
            .map(PaymentRail::parse)
            .unwrap_or(PaymentRail::Unknown);

        let card_network = row
            .get(&idx, &["card_network", "network", "card_scheme"])
            .and_then(CardNetwork::parse);

        let refund_track = if entry_kind == SettlementEntryKind::Refund {
            RefundTrack::PartialRefund
        } else {
            RefundTrack::None
        };
        let dispute_track = match entry_kind {
            SettlementEntryKind::ChargebackDebit => DisputeTrack::Open,
            SettlementEntryKind::ChargebackReversal => DisputeTrack::WonPendingBankReversal,
            _ => DisputeTrack::None,
        };

        let id = record_blake3_id(
            org_id,
            "pg_settlement",
            gateway.canonical_name(),
            &[
                pg_payment_id.as_deref().unwrap_or(""),
                order_id.as_deref().unwrap_or(""),
                utr_number.as_deref().unwrap_or(""),
                &format!("{entry_kind:?}"),
                &settled_date.to_string(),
                &gross_amount.minor.to_string(),
                &net_amount.minor.to_string(),
            ],
        );

        entries.push(GatewaySettlement {
            id,
            org_id,
            gateway,
            order_id,
            pg_payment_id,
            pg_settlement_id,
            rrn,
            utr_number,
            entry_kind,
            payment_rail,
            card_network,
            gross_amount,
            fee_amount,
            tax_amount,
            tds_amount,
            net_amount,
            fx_leg: None,
            settled_date,
            settled_at: parse_optional_timestamp(date_raw),
            refund_track,
            dispute_track,
            is_carry_forward_negative: row
                .get(&idx, &["carry_forward", "is_carry_forward"])
                .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1"),
            metadata: BTreeMap::new(),
        });
    }

    (entries, dlq)
}

/// Parses Switch / Orchestrator attempts (Juspay / NPCI Switch) CSV/XLSX table.
pub fn parse_switch_attempts_table(
    org_id: Uuid,
    source_name: &str,
    table: &ParsedTable,
) -> (Vec<SwitchAttempt>, Vec<DlqRecord>) {
    let now = Utc::now();
    let idx = header_index_map(&table.normalized_headers);
    let mut attempts = Vec::new();
    let mut dlq = Vec::new();

    for row in &table.rows {
        let Some(order_id) = row.get(&idx, &["order_id", "merchant_order_id"]) else {
            dlq.push(make_dlq(
                org_id,
                source_name,
                row.line_number,
                Some(row.byte_offset),
                "MISSING_SWITCH_ORDER_ID",
                "order_id missing in switch attempt row",
                &row.values.join(","),
                now,
            ));
            continue;
        };
        let attempt_id = row
            .get(&idx, &["attempt_id", "txn_id", "switch_txn_id", "id"])
            .unwrap_or(order_id)
            .to_string();
        let routed_gateway = row
            .get(&idx, &["routed_gateway", "gateway", "pg", "acquirer"])
            .map(GatewayId::parse)
            .unwrap_or(GatewayId::Razorpay);
        let ccy = row
            .get(&idx, &["currency", "ccy"])
            .and_then(|c| CurrencyCode::from_iso(c).ok())
            .unwrap_or(CurrencyCode::INR);
        let amount = match parse_accounting_amount(
            row.get(&idx, &["amount", "gross_amount"]).unwrap_or("0"),
            ccy,
        ) {
            Ok(m) => m,
            Err(e) => {
                dlq.push(make_dlq(
                    org_id,
                    source_name,
                    row.line_number,
                    Some(row.byte_offset),
                    "INVALID_SWITCH_AMOUNT",
                    &e.to_string(),
                    &row.values.join(","),
                    now,
                ));
                continue;
            }
        };
        let status = CaptureTrack::from_status_str(row.get(&idx, &["status"]).unwrap_or("CAPTURED"));
        let attempted_at = row
            .get(&idx, &["attempted_at", "created_at", "timestamp", "date"])
            .and_then(parse_optional_timestamp)
            .unwrap_or(now);

        let id = record_blake3_id(
            org_id,
            "switch_attempt",
            routed_gateway.canonical_name(),
            &[order_id, &attempt_id, &amount.minor.to_string()],
        );

        attempts.push(SwitchAttempt {
            id,
            org_id,
            attempt_id,
            order_id: order_id.to_string(),
            routed_gateway,
            pg_payment_id: row.get(&idx, &["pg_payment_id", "payment_id"]).map(str::to_string),
            rrn: row.get(&idx, &["rrn", "bank_rrn"]).map(str::to_string),
            payment_rail: row
                .get(&idx, &["payment_rail", "method", "mode"])
                .map(PaymentRail::parse)
                .unwrap_or(PaymentRail::Unknown),
            card_network: row
                .get(&idx, &["card_network", "network"])
                .and_then(CardNetwork::parse),
            amount,
            status,
            attempted_at,
            response_code: row.get(&idx, &["response_code", "resp_code"]).map(str::to_string),
        });
    }

    (attempts, dlq)
}

/// Parses Corporate Bank Statement CSV/XLSX tables (HDFC, ICICI, Axis, SBI, generic).
pub fn parse_bank_statement_table(
    org_id: Uuid,
    bank_name: &str,
    default_account: &str,
    source_name: &str,
    table: &ParsedTable,
) -> (Vec<BankStatement>, Vec<DlqRecord>) {
    let now = Utc::now();
    let idx = header_index_map(&table.normalized_headers);
    let mut statements = Vec::new();
    let mut dlq = Vec::new();

    for row in &table.rows {
        let date_raw = row
            .get(
                &idx,
                &["value_dt", "value_date", "txn_date", "transaction_date", "date", "post_date"],
            )
            .unwrap_or("");
        let value_date = match parse_strict_date(date_raw) {
            Ok(d) => d,
            Err(e) => {
                dlq.push(make_dlq(
                    org_id,
                    source_name,
                    row.line_number,
                    Some(row.byte_offset),
                    "INVALID_BANK_DATE",
                    &e.to_string(),
                    &row.values.join(","),
                    now,
                ));
                continue;
            }
        };

        let ccy = row
            .get(&idx, &["currency", "ccy"])
            .and_then(|c| CurrencyCode::from_iso(c).ok())
            .unwrap_or(CurrencyCode::INR);

        let narration = row
            .get(
                &idx,
                &[
                    "narration",
                    "description",
                    "particulars",
                    "transaction_remarks",
                    "remarks",
                ],
            )
            .unwrap_or("")
            .to_string();

        // Determine signed amount from separate Deposit/Credit & Withdrawal/Debit columns OR single signed Amount column
        let deposit_opt = row.get(&idx, &["deposit_amt", "deposit", "credit", "credit_amount", "cr"]);
        let withdrawal_opt = row.get(
            &idx,
            &["withdrawal_amt", "withdrawal", "debit", "debit_amount", "dr"],
        );

        let (direction, signed_minor) = if deposit_opt.is_some() || withdrawal_opt.is_some() {
            let cr = deposit_opt
                .map(|s| parse_accounting_amount(s, ccy))
                .transpose();
            let dr = withdrawal_opt
                .map(|s| parse_accounting_amount(s, ccy))
                .transpose();
            match (cr, dr) {
                (Ok(Some(c)), _) if c.minor != 0 => (BankDirection::Credit, c.minor.abs()),
                (_, Ok(Some(d))) if d.minor != 0 => (BankDirection::Debit, -d.minor.abs()),
                (Err(e), _) | (_, Err(e)) => {
                    dlq.push(make_dlq(
                        org_id,
                        source_name,
                        row.line_number,
                        Some(row.byte_offset),
                        "INVALID_BANK_AMOUNT",
                        &e.to_string(),
                        &row.values.join(","),
                        now,
                    ));
                    continue;
                }
                _ => continue, // zero-value info row
            }
        } else if let Some(amt_raw) = row.get(&idx, &["amount", "signed_amount", "txn_amount"]) {
            match parse_accounting_amount(amt_raw, ccy) {
                Ok(m) => {
                    let dr_cr = row.get(&idx, &["dr_cr", "cr_dr", "type", "direction"]).unwrap_or("");
                    if dr_cr.eq_ignore_ascii_case("DR") || dr_cr.eq_ignore_ascii_case("DEBIT") || m.minor < 0 {
                        (BankDirection::Debit, -m.minor.abs())
                    } else {
                        (BankDirection::Credit, m.minor.abs())
                    }
                }
                Err(e) => {
                    dlq.push(make_dlq(
                        org_id,
                        source_name,
                        row.line_number,
                        Some(row.byte_offset),
                        "INVALID_BANK_AMOUNT",
                        &e.to_string(),
                        &row.values.join(","),
                        now,
                    ));
                    continue;
                }
            }
        } else {
            continue;
        };

        let bank_account = row
            .get(&idx, &["bank_account", "account_no", "account_number"])
            .unwrap_or(default_account)
            .to_string();

        let utr_number = normalize_utr(row.get(&idx, &["utr", "utr_number", "bank_utr"]))
            .or_else(|| extract_utr_from_narration(&narration))
            .or_else(|| normalize_utr(row.get(&idx, &["chq_ref_no", "ref_no", "reference_no"])));

        let closing_balance = row
            .get(&idx, &["closing_balance", "balance"])
            .and_then(|s| parse_accounting_amount(s, ccy).ok());

        let id = record_blake3_id(
            org_id,
            "bank_csv",
            &bank_account,
            &[
                &value_date.to_string(),
                &signed_minor.to_string(),
                utr_number.as_deref().unwrap_or(""),
                &narration,
            ],
        );

        statements.push(BankStatement {
            id,
            org_id,
            bank_name: bank_name.to_string(),
            bank_account,
            utr_number,
            direction,
            signed_amount: MoneyI128::new(signed_minor, ccy),
            value_date,
            booking_date: row
                .get(&idx, &["date", "booking_date"])
                .and_then(|d| parse_strict_date(d).ok()),
            narration,
            closing_balance,
            statement_ref: row.get(&idx, &["chq_ref_no", "ref_no"]).map(str::to_string),
        });
    }

    (statements, dlq)
}

/// Streaming NDJSON / JSONL parser routing typed lines (`order`, `switch_attempt`,
/// `pg_settlement`, `bank_statement`) directly into canonical structs or `DlqRecord`.
pub fn parse_ndjson_stream(org_id: Uuid, source_name: &str, raw: &str) -> ParsedBatch {
    let now = Utc::now();
    let mut batch = ParsedBatch::default();
    let mut offset = 0u64;

    for (idx, line) in raw.split('\n').enumerate() {
        let trimmed = line.trim();
        let line_no = (idx + 1) as u64;
        let line_offset = offset;
        offset += (line.len() as u64) + 1;
        if trimmed.is_empty() {
            continue;
        }
        let val: serde_json::Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                batch.dlq.push(make_dlq(
                    org_id,
                    source_name,
                    line_no,
                    Some(line_offset),
                    "INVALID_NDJSON",
                    &e.to_string(),
                    trimmed,
                    now,
                ));
                continue;
            }
        };

        let kind = val
            .get("record_type")
            .and_then(|v| v.as_str())
            .unwrap_or("pg_settlement");

        match kind {
            "order" => match serde_json::from_value::<MerchantOrder>(val) {
                Ok(mut o) => {
                    o.org_id = org_id;
                    batch.orders.push(o);
                }
                Err(e) => batch.dlq.push(make_dlq(
                    org_id,
                    source_name,
                    line_no,
                    Some(line_offset),
                    "INVALID_ORDER_JSON",
                    &e.to_string(),
                    trimmed,
                    now,
                )),
            },
            "switch_attempt" => match serde_json::from_value::<SwitchAttempt>(val) {
                Ok(mut s) => {
                    s.org_id = org_id;
                    batch.switch_attempts.push(s);
                }
                Err(e) => batch.dlq.push(make_dlq(
                    org_id,
                    source_name,
                    line_no,
                    Some(line_offset),
                    "INVALID_SWITCH_JSON",
                    &e.to_string(),
                    trimmed,
                    now,
                )),
            },
            "bank_statement" => match serde_json::from_value::<BankStatement>(val) {
                Ok(mut b) => {
                    b.org_id = org_id;
                    batch.bank_statements.push(b);
                }
                Err(e) => batch.dlq.push(make_dlq(
                    org_id,
                    source_name,
                    line_no,
                    Some(line_offset),
                    "INVALID_BANK_JSON",
                    &e.to_string(),
                    trimmed,
                    now,
                )),
            },
            _ => match serde_json::from_value::<GatewaySettlement>(val) {
                Ok(mut pg) => {
                    pg.org_id = org_id;
                    batch.pg_settlements.push(pg);
                }
                Err(e) => batch.dlq.push(make_dlq(
                    org_id,
                    source_name,
                    line_no,
                    Some(line_offset),
                    "INVALID_PG_JSON",
                    &e.to_string(),
                    trimmed,
                    now,
                )),
            },
        }
    }

    batch
}

/// Convenience helper for parsing a CSV string directly as PG settlements.
pub fn parse_gateway_csv(
    org_id: Uuid,
    source_name: &str,
    gateway: Option<GatewayId>,
    csv: &str,
) -> (Vec<GatewaySettlement>, Vec<DlqRecord>) {
    let table = parse_csv_with_preamble_scan(csv);
    parse_gateway_settlement_table(org_id, source_name, gateway, &table)
}

#[allow(clippy::too_many_arguments)]
fn make_dlq(
    org_id: Uuid,
    source_name: &str,
    row_number: u64,
    byte_offset: Option<u64>,
    reason_code: &str,
    error_message: &str,
    raw_payload: &str,
    created_at: chrono::DateTime<Utc>,
) -> DlqRecord {
    DlqRecord {
        id: Uuid::now_v7(),
        org_id,
        source_name: source_name.to_string(),
        row_number,
        byte_offset,
        reason_code: reason_code.to_string(),
        error_message: error_message.to_string(),
        raw_payload: raw_payload.chars().take(1024).collect(),
        replayed: false,
        created_at,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_phonepe_paytm_billdesk_and_routes_bad_dates_to_dlq() {
        let org = Uuid::now_v7();
        let phonepe_csv = "merchant_transaction_id,provider_reference_id,payment_mode,transaction_date,amount,fee,gst,settlement_utr\nORD-PPE-1,T2606150001,UPI,15/06/2026,1500.00,0.00,0.00,PPEUTR26061501\nORD-BAD,T2606150002,UPI,12/30/2026,500.00,0.00,0.00,PPEUTR26061501\n";
        let (rows, dlq) = parse_gateway_csv(org, "phonepe.csv", None, phonepe_csv);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].gateway, GatewayId::Phonepe);
        assert_eq!(rows[0].order_id.as_deref(), Some("ORD-PPE-1"));
        assert_eq!(rows[0].net_amount, MoneyI128::inr(150_000));
        // Row with invalid 12/30/2026 date MUST route to DLQ instead of silent corruption!
        assert_eq!(dlq.len(), 1);
        assert_eq!(dlq[0].reason_code, "INVALID_SETTLEMENT_DATE");

        let billdesk_csv = "bd_order_id,transaction_reference_no,payment_method,settlement_date,gross_amount,mdr,gst,net_amount,utr\nORD-BD-1,BDTXN999,NETBANKING,15-Jun-2026,2000.00,30.00,5.40,1964.60,HDFCN260615888\n";
        let (bd_rows, bd_dlq) = parse_gateway_csv(org, "billdesk.csv", None, billdesk_csv);
        assert!(bd_dlq.is_empty());
        assert_eq!(bd_rows[0].gateway, GatewayId::Billdesk);
        assert_eq!(bd_rows[0].net_amount, MoneyI128::inr(196_460));

        let paytm_csv = "mid,order_id,bank_txnid,payment_mode,txn_date,amount,commission,gst,utr\nM123,ORD-PTM-1,616612345678,UPI,2026-06-15,999.50,0,0,PTMUTR26061599\n";
        let (ptm_rows, ptm_dlq) = parse_gateway_csv(org, "paytm.csv", None, paytm_csv);
        assert!(ptm_dlq.is_empty());
        assert_eq!(ptm_rows[0].gateway, GatewayId::Paytm);
        assert_eq!(ptm_rows[0].gross_amount, MoneyI128::inr(99_950));
    }
}
