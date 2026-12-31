//! 3-Pass 4-Way Reconciliation Matcher:
//! - Pass 1: Deterministic exact matching (`order_id`, `pg_payment_id`, `rrn`) across OMS, Switch, PG, and Bank UTR.
//! - Pass 2: Composite `(org_id, gateway, utr_number)` clearing verification, fee/tax/TDS/FX auditing,
//!   cross-gateway retry `DUPLICATE_DEBIT` detection, and RBI calendar grace-window classification.
//! - Pass 3: Bounded amount + date-window fuzzy matching emitting `SUGGESTED_MATCH` candidates for
//!   human Maker-Checker confirmation (never auto-closing financial books).

use crate::calendar::TenantBankingCalendar;
use crate::fees::{FeeRule, compute_expected_fees, select_best_fee_rule};
use crate::lattice::{CaptureTrack, SettlementTrack};
use crate::money::{CurrencyCode, MoneyI128};
use crate::state_machine::{IncrementalClearingState, OrderFourWayGraph, ReconBatchCheckpoint};
use crate::types::{
    BankStatement, ExceptionType, ExposureSide, GatewayId, GatewaySettlement, MerchantOrder,
    ReconException, SettlementEntryKind, Severity, SwitchAttempt, UtrClearingKey, normalize_utr,
};
use chrono::{NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatcherConfig {
    pub org_id: Uuid,
    pub as_of_date: NaiveDate,
    pub default_currency: CurrencyCode,
    /// Allowed bank UTR variance in minor units (default 100 paise = ₹1.00).
    pub bank_tolerance_minor: i128,
    /// Allowed Pass-3 fuzzy amount variance in minor units (default 100 paise = ₹1.00).
    pub fuzzy_amount_tolerance_minor: i128,
    /// Allowed Pass-3 fuzzy date delta in calendar days (default 3 days).
    pub fuzzy_date_window_days: i64,
    /// Allowed FX variance in minor units before raising `FX_RATE_VARIANCE`.
    pub fx_tolerance_minor: i128,
}

impl MatcherConfig {
    pub fn new(org_id: Uuid, as_of_date: NaiveDate) -> Self {
        Self {
            org_id,
            as_of_date,
            default_currency: CurrencyCode::INR,
            bank_tolerance_minor: 100,
            fuzzy_amount_tolerance_minor: 100,
            fuzzy_date_window_days: 3,
            fx_tolerance_minor: 500,
        }
    }
}

/// Pass-3 fuzzy match candidate awaiting Maker-Checker confirmation (never auto-settled).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SuggestedMatchCandidate {
    pub id: Uuid,
    pub org_id: Uuid,
    pub order_id: String,
    pub pg_entry_id: String,
    pub gateway: GatewayId,
    pub order_amount: MoneyI128,
    pub pg_amount: MoneyI128,
    pub date_diff_days: i64,
    /// Integer confidence score `0..=100` (pure integer heuristic; zero AI/ML).
    pub confidence_score: u8,
    pub rationale: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReconciliationOutput {
    pub checkpoint: ReconBatchCheckpoint,
    pub graphs: Vec<OrderFourWayGraph>,
    pub exceptions: Vec<ReconException>,
    pub suggested_matches: Vec<SuggestedMatchCandidate>,
    pub clearing_state: IncrementalClearingState,
}

/// Executes full 3-pass 4-way reconciliation over OMS Orders, Switch Attempts, PG Settlements,
/// and Corporate Bank Statements, folding into `clearing_state`.
#[allow(clippy::too_many_arguments)]
pub fn run_four_way_reconciliation(
    config: &MatcherConfig,
    calendar: &TenantBankingCalendar,
    fee_rules: &[FeeRule],
    orders: &[MerchantOrder],
    switch_attempts: &[SwitchAttempt],
    pg_entries: &[GatewaySettlement],
    bank_statements: &[BankStatement],
    existing_state: Option<IncrementalClearingState>,
) -> ReconciliationOutput {
    let now = Utc::now();
    let mut state = existing_state.unwrap_or_default();
    let mut exceptions: Vec<ReconException> = Vec::new();
    let mut suggested_matches: Vec<SuggestedMatchCandidate> = Vec::new();

    // Step 0: Feed all bank statements & PG entries into incremental UTR state
    for stmt in bank_statements {
        state.ingest_bank_statement(stmt.clone(), config.bank_tolerance_minor, now);
    }
    for pg in pg_entries {
        state.ingest_pg_settlement(pg, config.bank_tolerance_minor, now);
    }

    // Build order graphs & fast exact indices for Pass 1
    let mut graphs_by_order_id: BTreeMap<String, OrderFourWayGraph> = BTreeMap::new();
    let mut order_by_pg_pay_id: BTreeMap<String, String> = BTreeMap::new();
    let mut order_by_rrn: BTreeMap<String, String> = BTreeMap::new();

    for o in orders {
        if let Some(pid) = &o.pg_payment_id
            && !pid.trim().is_empty() {
                order_by_pg_pay_id.insert(pid.trim().to_string(), o.order_id.clone());
            }
        if let Some(rrn) = &o.rrn
            && !rrn.trim().is_empty() {
                order_by_rrn.insert(rrn.trim().to_string(), o.order_id.clone());
            }
        graphs_by_order_id.insert(o.order_id.clone(), OrderFourWayGraph::new(o.clone()));
    }

    // Attach Leg 2 (Switch Attempts) to Leg 1 (OMS Orders)
    for sw in switch_attempts {
        if let Some(g) = graphs_by_order_id.get_mut(&sw.order_id) {
            if let Some(pid) = &sw.pg_payment_id
                && !pid.trim().is_empty() {
                    order_by_pg_pay_id.insert(pid.trim().to_string(), sw.order_id.clone());
                }
            if let Some(rrn) = &sw.rrn
                && !rrn.trim().is_empty() {
                    order_by_rrn.insert(rrn.trim().to_string(), sw.order_id.clone());
                }
            g.switch_attempts.push(sw.clone());
        } else if sw.status == CaptureTrack::Captured {
            exceptions.push(ReconException {
                id: Uuid::now_v7(),
                org_id: config.org_id,
                exception_type: ExceptionType::UnmatchedSwitchAttempt,
                severity: Severity::P1High,
                exposure_side: ExposureSide::UnallocatedCashLiability,
                gateway: Some(sw.routed_gateway.clone()),
                order_id: Some(sw.order_id.clone()),
                pg_payment_id: sw.pg_payment_id.clone(),
                utr_number: None,
                expected_amount: MoneyI128::zero(sw.amount.currency),
                actual_amount: sw.amount,
                variance_amount: MoneyI128::new(-sw.amount.minor, sw.amount.currency),
                summary: format!(
                    "Captured switch attempt {} on {} has no OMS order {}",
                    sw.attempt_id, sw.routed_gateway, sw.order_id
                ),
                details: BTreeMap::from([("attempt_id".into(), sw.attempt_id.clone())]),
                detected_at: now,
            });
        }
    }

    // Pass 1: Attach Leg 3 (PG Settlements) by exact order_id -> pg_payment_id -> rrn
    let mut orphan_pg_entries: Vec<&GatewaySettlement> = Vec::new();
    for pg in pg_entries {
        let matched_oid = pg
            .order_id
            .as_deref()
            .filter(|id| graphs_by_order_id.contains_key(*id))
            .map(str::to_string)
            .or_else(|| {
                pg.pg_payment_id
                    .as_deref()
                    .and_then(|pid| order_by_pg_pay_id.get(pid.trim()).cloned())
            })
            .or_else(|| {
                pg.rrn
                    .as_deref()
                    .and_then(|r| order_by_rrn.get(r.trim()).cloned())
            });

        if let Some(oid) = matched_oid {
            if let Some(g) = graphs_by_order_id.get_mut(&oid) {
                if let Some(utr) = normalize_utr(pg.utr_number.as_deref()) {
                    g.linked_utrs.insert(UtrClearingKey {
                        org_id: pg.org_id,
                        gateway: pg.gateway.clone(),
                        utr_number: utr,
                    });
                }
                g.gateway_entries.push(pg.clone());
            }
        } else {
            orphan_pg_entries.push(pg);
        }
    }

    // Pass 2: Evaluate each 4-way Order graph
    let mut unmatched_captured_orders: Vec<String> = Vec::new();
    let mut four_way_verified_orders = 0u64;

    for (oid, graph) in &mut graphs_by_order_id {
        let order = &graph.order;
        if !order.capture_track.is_captured_active() {
            // Non-captured order should not have positive settled payments
            let stray_payments: i128 = graph
                .gateway_entries
                .iter()
                .filter(|e| e.entry_kind == SettlementEntryKind::Payment && e.gross_amount.minor > 0)
                .map(|e| e.gross_amount.minor)
                .sum();
            if stray_payments > 0 {
                exceptions.push(ReconException {
                    id: Uuid::now_v7(),
                    org_id: config.org_id,
                    exception_type: ExceptionType::DuplicateDebit,
                    severity: Severity::P0Critical,
                    exposure_side: ExposureSide::UnallocatedCashLiability,
                    gateway: Some(order.gateway.clone()),
                    order_id: Some(oid.clone()),
                    pg_payment_id: order.pg_payment_id.clone(),
                    utr_number: None,
                    expected_amount: MoneyI128::zero(order.gross_amount.currency),
                    actual_amount: MoneyI128::new(stray_payments, order.gross_amount.currency),
                    variance_amount: MoneyI128::new(-stray_payments, order.gross_amount.currency),
                    summary: format!(
                        "Non-captured/failed order {oid} received positive PG settlement of {}",
                        MoneyI128::new(stray_payments, order.gross_amount.currency)
                    ),
                    details: BTreeMap::new(),
                    detected_at: now,
                });
            }
            continue;
        }

        // Terminal lock guard: written-off or manually resolved orders do not resurrect as open exceptions
        if matches!(
            order.state_lattice.settlement,
            SettlementTrack::ResolvedClosed | SettlementTrack::WrittenOff
        ) {
            continue;
        }

        // Check cross-gateway double-debit across Switch attempts / PG settlements (P0)
        if let Some((excess, entry_ids)) = graph.duplicate_debit_excess() {
            exceptions.push(ReconException {
                id: Uuid::now_v7(),
                org_id: config.org_id,
                exception_type: ExceptionType::DuplicateDebit,
                severity: Severity::P0Critical,
                exposure_side: ExposureSide::UnallocatedCashLiability,
                gateway: Some(order.gateway.clone()),
                order_id: Some(oid.clone()),
                pg_payment_id: order.pg_payment_id.clone(),
                utr_number: None,
                expected_amount: order.gross_amount,
                actual_amount: MoneyI128::new(
                    order.gross_amount.minor.saturating_add(excess),
                    order.gross_amount.currency,
                ),
                variance_amount: MoneyI128::new(-excess, order.gross_amount.currency),
                summary: format!(
                    "Duplicate customer debit across gateway settlements for order {oid}: [{}]",
                    entry_ids.join(", ")
                ),
                details: BTreeMap::from([("duplicate_entries".into(), entry_ids.join(","))]),
                detected_at: now,
            });
        } else {
            let multi_sw = graph.multi_gateway_captured_switch_attempts();
            if !multi_sw.is_empty() {
                let gws: Vec<String> = multi_sw
                    .iter()
                    .map(|a| format!("{}:{}", a.routed_gateway, a.attempt_id))
                    .collect();
                exceptions.push(ReconException {
                    id: Uuid::now_v7(),
                    org_id: config.org_id,
                    exception_type: ExceptionType::DuplicateDebit,
                    severity: Severity::P0Critical,
                    exposure_side: ExposureSide::UnallocatedCashLiability,
                    gateway: Some(order.gateway.clone()),
                    order_id: Some(oid.clone()),
                    pg_payment_id: order.pg_payment_id.clone(),
                    utr_number: None,
                    expected_amount: order.gross_amount,
                    actual_amount: MoneyI128::new(
                        order.gross_amount.minor.saturating_mul(multi_sw.len() as i128),
                        order.gross_amount.currency,
                    ),
                    variance_amount: MoneyI128::new(
                        -order.gross_amount.minor.saturating_mul((multi_sw.len() - 1) as i128),
                        order.gross_amount.currency,
                    ),
                    summary: format!(
                        "Multi-gateway switch double-capture detected for order {oid}: [{}]",
                        gws.join(", ")
                    ),
                    details: BTreeMap::from([("switch_attempts".into(), gws.join(","))]),
                    detected_at: now,
                });
            }
        }

        // No PG entries attached -> either within SLA grace (`DELAYED_SETTLEMENT`) or overdue (`MISSING_IN_PG`)
        if graph.gateway_entries.is_empty() {
            unmatched_captured_orders.push(oid.clone());
            let within_grace = calendar.is_within_grace_window(
                &order.gateway,
                order.payment_rail,
                order.order_date,
                config.as_of_date,
            );
            let elapsed_bdays = calendar.business_days_between(order.order_date, config.as_of_date);
            let (exc_type, sev) = if within_grace {
                (ExceptionType::DelayedSettlement, Severity::P3Low)
            } else {
                (ExceptionType::MissingInPg, Severity::P1High)
            };
            exceptions.push(ReconException {
                id: Uuid::now_v7(),
                org_id: config.org_id,
                exception_type: exc_type,
                severity: sev,
                exposure_side: ExposureSide::ReceivableAtRisk,
                gateway: Some(order.gateway.clone()),
                order_id: Some(oid.clone()),
                pg_payment_id: order.pg_payment_id.clone(),
                utr_number: None,
                expected_amount: order.gross_amount,
                actual_amount: MoneyI128::zero(order.gross_amount.currency),
                variance_amount: order.gross_amount,
                summary: format!(
                    "Order {oid} ({}) not found in {} settlement ({elapsed_bdays} business days elapsed)",
                    order.gross_amount, order.gateway
                ),
                details: BTreeMap::from([("elapsed_business_days".into(), elapsed_bdays.to_string())]),
                detected_at: now,
            });
            continue;
        }

        // Compare Payment gross sum against OMS gross (+ customer surcharge) & audit fees/FX
        let mut payment_gross_sum = 0i128;
        let mut all_utrs_bank_verified = !graph.linked_utrs.is_empty();

        for pg in &graph.gateway_entries {
            if pg.entry_kind == SettlementEntryKind::Payment {
                payment_gross_sum = payment_gross_sum.saturating_add(pg.gross_amount.minor);

                // Fee / Tax / TDS audit against highest-precedence tenant FeeRule
                if let Some(rule) = select_best_fee_rule(
                    fee_rules,
                    &pg.gateway,
                    pg.payment_rail,
                    pg.card_network.or(order.card_network),
                    pg.gross_amount.currency,
                    pg.settled_date,
                )
                    && let Ok(expected) = compute_expected_fees(rule, pg.gross_amount) {
                        let fee_diff = pg.fee_amount.minor - expected.total_fee.minor;
                        if fee_diff > expected.tolerance_minor {
                            exceptions.push(ReconException {
                                id: Uuid::now_v7(),
                                org_id: config.org_id,
                                exception_type: ExceptionType::FeeOvercharge,
                                severity: Severity::P2Medium,
                                exposure_side: ExposureSide::ReceivableAtRisk,
                                gateway: Some(pg.gateway.clone()),
                                order_id: Some(oid.clone()),
                                pg_payment_id: pg.pg_payment_id.clone(),
                                utr_number: pg.utr_number.clone(),
                                expected_amount: expected.total_fee,
                                actual_amount: pg.fee_amount,
                                variance_amount: MoneyI128::new(fee_diff, pg.fee_amount.currency),
                                summary: format!(
                                    "Fee overcharge on {oid} ({}): PG charged {} vs rule '{}' {}",
                                    pg.gateway, pg.fee_amount, rule.name, expected.total_fee
                                ),
                                details: BTreeMap::from([("rule_name".into(), rule.name.clone())]),
                                detected_at: now,
                            });
                        }
                        let tax_diff = pg.tax_amount.minor - expected.gst_tax.minor;
                        if tax_diff.abs() > expected.tolerance_minor {
                            exceptions.push(ReconException {
                                id: Uuid::now_v7(),
                                org_id: config.org_id,
                                exception_type: ExceptionType::TaxVariance,
                                severity: Severity::P2Medium,
                                exposure_side: if tax_diff > 0 {
                                    ExposureSide::ReceivableAtRisk
                                } else {
                                    ExposureSide::OperationalOnly
                                },
                                gateway: Some(pg.gateway.clone()),
                                order_id: Some(oid.clone()),
                                pg_payment_id: pg.pg_payment_id.clone(),
                                utr_number: pg.utr_number.clone(),
                                expected_amount: expected.gst_tax,
                                actual_amount: pg.tax_amount,
                                variance_amount: MoneyI128::new(tax_diff, pg.tax_amount.currency),
                                summary: format!(
                                    "GST variance on {oid}: PG charged {} vs expected {}",
                                    pg.tax_amount, expected.gst_tax
                                ),
                                details: BTreeMap::new(),
                                detected_at: now,
                            });
                        }
                        let expected_tds_total = expected.tds_194o.minor + expected.tcs_sec52.minor;
                        let tds_diff = pg.tds_amount.minor - expected_tds_total;
                        if tds_diff.abs() > expected.tolerance_minor {
                            exceptions.push(ReconException {
                                id: Uuid::now_v7(),
                                org_id: config.org_id,
                                exception_type: ExceptionType::TdsVariance,
                                severity: Severity::P2Medium,
                                exposure_side: ExposureSide::ReceivableAtRisk,
                                gateway: Some(pg.gateway.clone()),
                                order_id: Some(oid.clone()),
                                pg_payment_id: pg.pg_payment_id.clone(),
                                utr_number: pg.utr_number.clone(),
                                expected_amount: MoneyI128::new(expected_tds_total, pg.tds_amount.currency),
                                actual_amount: pg.tds_amount,
                                variance_amount: MoneyI128::new(tds_diff, pg.tds_amount.currency),
                                summary: format!(
                                    "TDS/TCS withholding variance on {oid}: PG withheld {} vs expected {}",
                                    pg.tds_amount,
                                    MoneyI128::new(expected_tds_total, pg.tds_amount.currency)
                                ),
                                details: BTreeMap::new(),
                                detected_at: now,
                            });
                        }
                    }

                // Cross-border FX variance check
                if let Some(fx) = &pg.fx_leg
                    && let Ok(delta) = fx.realized_fx_delta()
                        && delta.minor.abs() > config.fx_tolerance_minor {
                            exceptions.push(ReconException {
                                id: Uuid::now_v7(),
                                org_id: config.org_id,
                                exception_type: ExceptionType::FxRateVariance,
                                severity: Severity::P2Medium,
                                exposure_side: if delta.minor < 0 {
                                    ExposureSide::ReceivableAtRisk
                                } else {
                                    ExposureSide::OperationalOnly
                                },
                                gateway: Some(pg.gateway.clone()),
                                order_id: Some(oid.clone()),
                                pg_payment_id: pg.pg_payment_id.clone(),
                                utr_number: pg.utr_number.clone(),
                                expected_amount: fx.expected_settle_amount().unwrap_or(fx.settle_amount),
                                actual_amount: fx.settle_amount,
                                variance_amount: MoneyI128::new(-delta.minor, fx.settle_amount.currency),
                                summary: format!(
                                    "Cross-border FX variance on {oid}: realized delta {}",
                                    delta.format_signed()
                                ),
                                details: BTreeMap::new(),
                                detected_at: now,
                            });
                        }
            }
        }

        let expected_gross = order
            .gross_amount
            .minor
            .saturating_add(order.customer_surcharge.minor);
        if payment_gross_sum > 0 && (expected_gross - payment_gross_sum).abs() > config.bank_tolerance_minor {
            let diff = expected_gross - payment_gross_sum;
            exceptions.push(ReconException {
                id: Uuid::now_v7(),
                org_id: config.org_id,
                exception_type: ExceptionType::AmountMismatch,
                severity: Severity::P1High,
                exposure_side: if diff > 0 {
                    ExposureSide::ReceivableAtRisk
                } else {
                    ExposureSide::UnallocatedCashLiability
                },
                gateway: Some(order.gateway.clone()),
                order_id: Some(oid.clone()),
                pg_payment_id: order.pg_payment_id.clone(),
                utr_number: None,
                expected_amount: MoneyI128::new(expected_gross, order.gross_amount.currency),
                actual_amount: MoneyI128::new(payment_gross_sum, order.gross_amount.currency),
                variance_amount: MoneyI128::new(diff, order.gross_amount.currency),
                summary: format!(
                    "Order {oid} gross mismatch: OMS {} vs PG {}",
                    MoneyI128::new(expected_gross, order.gross_amount.currency),
                    MoneyI128::new(payment_gross_sum, order.gross_amount.currency)
                ),
                details: BTreeMap::new(),
                detected_at: now,
            });
            all_utrs_bank_verified = false;
        }

        // Verify all linked UTRs against incremental clearing state
        for utr_key in &graph.linked_utrs {
            if let Some(st) = state.utr_states.get(utr_key) {
                if !st.bank_verified {
                    all_utrs_bank_verified = false;
                }
            } else {
                all_utrs_bank_verified = false;
            }
        }

        if all_utrs_bank_verified && graph.duplicate_debit_excess().is_none() {
            four_way_verified_orders += 1;
            graph.order.state_lattice.settlement = SettlementTrack::FourWayVerified;
        }
    }

    // Pass 2b: Check UTR-level bank settlement integrity across all composite `(org, gateway, utr)` keys
    for (utr_key, st) in &state.utr_states {
        if st.applied_pg_entry_ids.is_empty() {
            continue;
        }
        if st.applied_bank_entry_ids.is_empty() {
            if st.expected_pg_net < 0 && st.has_negative_carry_forward {
                // Valid negative settlement carried forward into gateway payable balance (2190),
                // no immediate bank debit expected unless unverified.
                continue;
            }
            let within_grace = calendar.is_within_grace_window(
                &utr_key.gateway,
                crate::types::PaymentRail::Unknown,
                st.first_seen_date,
                config.as_of_date,
            );
            exceptions.push(ReconException {
                id: Uuid::now_v7(),
                org_id: config.org_id,
                exception_type: if within_grace {
                    ExceptionType::DelayedSettlement
                } else {
                    ExceptionType::MissingInBank
                },
                severity: if within_grace {
                    Severity::P3Low
                } else {
                    Severity::P0Critical
                },
                exposure_side: if st.expected_pg_net >= 0 {
                    ExposureSide::ReceivableAtRisk
                } else {
                    ExposureSide::UnallocatedCashLiability
                },
                gateway: Some(utr_key.gateway.clone()),
                order_id: None,
                pg_payment_id: None,
                utr_number: Some(utr_key.utr_number.clone()),
                expected_amount: MoneyI128::new(st.expected_pg_net, st.currency),
                actual_amount: MoneyI128::zero(st.currency),
                variance_amount: MoneyI128::new(st.expected_pg_net, st.currency),
                summary: format!(
                    "UTR {} ({}) settled {} in PG ({} entries) but missing from bank statement",
                    utr_key.utr_number,
                    utr_key.gateway,
                    MoneyI128::new(st.expected_pg_net, st.currency),
                    st.applied_pg_entry_ids.len()
                ),
                details: BTreeMap::from([(
                    "pg_entry_count".into(),
                    st.applied_pg_entry_ids.len().to_string(),
                )]),
                detected_at: now,
            });
        } else if !st.bank_verified {
            let var = st.variance_minor();
            exceptions.push(ReconException {
                id: Uuid::now_v7(),
                org_id: config.org_id,
                exception_type: ExceptionType::BankAmountMismatch,
                severity: Severity::P0Critical,
                exposure_side: if var > 0 {
                    ExposureSide::ReceivableAtRisk
                } else {
                    ExposureSide::UnallocatedCashLiability
                },
                gateway: Some(utr_key.gateway.clone()),
                order_id: None,
                pg_payment_id: None,
                utr_number: Some(utr_key.utr_number.clone()),
                expected_amount: MoneyI128::new(st.expected_pg_net, st.currency),
                actual_amount: MoneyI128::new(st.confirmed_bank_amount, st.currency),
                variance_amount: MoneyI128::new(var, st.currency),
                summary: format!(
                    "UTR {} ({}) bank amount mismatch: PG expected {} vs Bank {}",
                    utr_key.utr_number,
                    utr_key.gateway,
                    MoneyI128::new(st.expected_pg_net, st.currency),
                    MoneyI128::new(st.confirmed_bank_amount, st.currency)
                ),
                details: BTreeMap::new(),
                detected_at: now,
            });
        }
    }

    // Pass 2c: Unidentified bank credits (bank-first arrivals never claimed by any PG)
    for staged in state.bank_arrivals.values() {
        if staged.bound_gateway.is_none() {
            let total: i128 = staged.statements.iter().map(|s| s.signed_amount.minor).sum();
            let ccy = staged
                .statements
                .first()
                .map(|s| s.signed_amount.currency)
                .unwrap_or(config.default_currency);
            exceptions.push(ReconException {
                id: Uuid::now_v7(),
                org_id: config.org_id,
                exception_type: ExceptionType::UnidentifiedBankCredit,
                severity: Severity::P1High,
                exposure_side: ExposureSide::UnallocatedCashLiability,
                gateway: None,
                order_id: None,
                pg_payment_id: None,
                utr_number: Some(staged.key.utr_number.clone()),
                expected_amount: MoneyI128::zero(ccy),
                actual_amount: MoneyI128::new(total, ccy),
                variance_amount: MoneyI128::new(-total, ccy),
                summary: format!(
                    "Bank statement UTR {} ({}) of {} has no matching gateway settlement",
                    staged.key.utr_number,
                    staged.key.bank_account,
                    MoneyI128::new(total, ccy)
                ),
                details: BTreeMap::from([("bank_account".into(), staged.key.bank_account.clone())]),
                detected_at: now,
            });
        }
    }

    // Pass 3: Bounded amount + date-window fuzzy matching between unmatched captured orders
    // and orphan PG payment entries -> emits SUGGESTED_MATCH for Maker-Checker (NEVER auto-closes).
    let mut matched_orphan_ids: BTreeSet<String> = BTreeSet::new();
    let mut claimed_orders_pass3: BTreeSet<String> = BTreeSet::new();

    for pg in &orphan_pg_entries {
        if pg.entry_kind != SettlementEntryKind::Payment {
            continue;
        }
        let mut best: Option<(&MerchantOrder, i128, i64, u8)> = None;
        for oid in &unmatched_captured_orders {
            if claimed_orders_pass3.contains(oid) {
                continue;
            }
            let Some(graph) = graphs_by_order_id.get(oid) else {
                continue;
            };
            let order = &graph.order;
            if order.gateway != pg.gateway || order.gross_amount.currency != pg.gross_amount.currency {
                continue;
            }
            let amt_diff = (order.gross_amount.minor - pg.gross_amount.minor).abs();
            let date_diff = (pg.settled_date - order.order_date).num_days();
            if amt_diff <= config.fuzzy_amount_tolerance_minor
                && date_diff >= -1
                && date_diff <= config.fuzzy_date_window_days
            {
                let mut score = 70u8;
                if amt_diff == 0 {
                    score = score.saturating_add(15);
                }
                if date_diff.abs() <= 1 {
                    score = score.saturating_add(10);
                }
                if order.payment_rail == pg.payment_rail {
                    score = score.saturating_add(5);
                }
                let better = match best {
                    None => true,
                    Some((_, b_amt, b_days, b_score)) => {
                        score > b_score
                            || (score == b_score && amt_diff < b_amt)
                            || (score == b_score && amt_diff == b_amt && date_diff.abs() < b_days.abs())
                    }
                };
                if better {
                    best = Some((order, amt_diff, date_diff, score));
                }
            }
        }

        if let Some((order, amt_diff, date_diff, score)) = best {
            matched_orphan_ids.insert(pg.id.clone());
            claimed_orders_pass3.insert(order.order_id.clone());
            let cand = SuggestedMatchCandidate {
                id: Uuid::now_v7(),
                org_id: config.org_id,
                order_id: order.order_id.clone(),
                pg_entry_id: pg.id.clone(),
                gateway: pg.gateway.clone(),
                order_amount: order.gross_amount,
                pg_amount: pg.gross_amount,
                date_diff_days: date_diff,
                confidence_score: score,
                rationale: format!(
                    "Pass-3 heuristic: same gateway ({}), amount diff {} minor, date diff {}d, rail match={}",
                    pg.gateway,
                    amt_diff,
                    date_diff,
                    order.payment_rail == pg.payment_rail
                ),
            };
            exceptions.push(ReconException {
                id: Uuid::now_v7(),
                org_id: config.org_id,
                exception_type: ExceptionType::SuggestedMatch,
                severity: Severity::P2Medium,
                exposure_side: ExposureSide::OperationalOnly,
                gateway: Some(pg.gateway.clone()),
                order_id: Some(order.order_id.clone()),
                pg_payment_id: pg.pg_payment_id.clone(),
                utr_number: pg.utr_number.clone(),
                expected_amount: order.gross_amount,
                actual_amount: pg.gross_amount,
                variance_amount: MoneyI128::new(
                    order.gross_amount.minor - pg.gross_amount.minor,
                    order.gross_amount.currency,
                ),
                summary: format!(
                    "Pass-3 SUGGESTED_MATCH ({score}%): order {} <-> PG entry {} (requires Maker-Checker)",
                    order.order_id, pg.id
                ),
                details: BTreeMap::from([("candidate_id".into(), cand.id.to_string())]),
                detected_at: now,
            });
            suggested_matches.push(cand);
        }
    }

    // Remaining unmatched orphan PG entries -> ORPHAN_PG_SETTLEMENT
    for pg in orphan_pg_entries {
        if matched_orphan_ids.contains(&pg.id) {
            continue;
        }
        exceptions.push(ReconException {
            id: Uuid::now_v7(),
            org_id: config.org_id,
            exception_type: ExceptionType::OrphanPgSettlement,
            severity: Severity::P1High,
            exposure_side: ExposureSide::UnallocatedCashLiability,
            gateway: Some(pg.gateway.clone()),
            order_id: pg.order_id.clone(),
            pg_payment_id: pg.pg_payment_id.clone(),
            utr_number: pg.utr_number.clone(),
            expected_amount: MoneyI128::zero(pg.gross_amount.currency),
            actual_amount: pg.gross_amount,
            variance_amount: MoneyI128::new(-pg.gross_amount.minor, pg.gross_amount.currency),
            summary: format!(
                "Orphan PG settlement {} on {} ({}) has no matching OMS order",
                pg.id, pg.gateway, pg.gross_amount
            ),
            details: BTreeMap::new(),
            detected_at: now,
        });
    }

    // Aggregate strictly non-netted Receivable-at-Risk vs Unallocated-Cash-Liability
    let mut receivable_at_risk_minor = 0i128;
    let mut unallocated_liability_minor = 0i128;
    for ex in &exceptions {
        if ex.variance_amount.currency == config.default_currency {
            match ex.exposure_side {
                ExposureSide::ReceivableAtRisk => {
                    receivable_at_risk_minor =
                        receivable_at_risk_minor.saturating_add(ex.variance_amount.minor.abs());
                }
                ExposureSide::UnallocatedCashLiability => {
                    unallocated_liability_minor =
                        unallocated_liability_minor.saturating_add(ex.variance_amount.minor.abs());
                }
                ExposureSide::OperationalOnly => {}
            }
        }
    }

    let checkpoint_id = Uuid::now_v7();
    let date_s = config.as_of_date.to_string();
    let total_s = orders.len().to_string();
    let verified_s = four_way_verified_orders.to_string();
    let recv_s = receivable_at_risk_minor.to_string();
    let unalloc_s = unallocated_liability_minor.to_string();
    let cp_digest = reconops_crypto::record_blake3_id(
        config.org_id,
        "recon-checkpoint",
        &date_s,
        &[&total_s, &verified_s, &recv_s, &unalloc_s],
    );

    let checkpoint = ReconBatchCheckpoint {
        checkpoint_id,
        org_id: config.org_id,
        cutoff_date: config.as_of_date,
        created_at: now,
        currency: config.default_currency,
        total_orders: orders.len() as u64,
        four_way_verified_orders,
        switch_attempts_checked: switch_attempts.len() as u64,
        pg_entries_checked: pg_entries.len() as u64,
        bank_lines_checked: bank_statements.len() as u64,
        open_exceptions: exceptions.len() as u64,
        suggested_matches_pending: suggested_matches.len() as u64,
        receivable_at_risk: MoneyI128::new(receivable_at_risk_minor, config.default_currency),
        unallocated_cash_liability: MoneyI128::new(
            unallocated_liability_minor,
            config.default_currency,
        ),
        checkpoint_blake3: cp_digest,
    };

    ReconciliationOutput {
        checkpoint,
        graphs: graphs_by_order_id.into_values().collect(),
        exceptions,
        suggested_matches,
        clearing_state: state,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fees::default_indian_fee_rules;
    use crate::lattice::{DisputeTrack, OrderStateLattice, RefundTrack};
    use crate::types::{BankDirection, PaymentRail};

    #[test]
    fn cross_gateway_retry_double_capture_triggers_p0_duplicate_debit() {
        let org = Uuid::now_v7();
        let d = NaiveDate::from_ymd_opt(2026, 6, 10).unwrap();
        let now = Utc::now();

        let order = MerchantOrder {
            id: "o-1".into(),
            org_id: org,
            order_id: "ORD-DOUBLE-1".into(),
            pg_payment_id: None,
            rrn: None,
            gateway: GatewayId::Juspay,
            payment_rail: PaymentRail::CreditCard,
            card_network: None,
            gross_amount: MoneyI128::inr(500_000),
            customer_surcharge: MoneyI128::inr(0),
            order_date: d,
            captured_at: Some(now),
            customer_ref: Some("cust_1".into()),
            business_unit: Some("retail".into()),
            capture_track: CaptureTrack::Captured,
            state_lattice: OrderStateLattice::default(),
            metadata: BTreeMap::new(),
        };

        let sw1 = SwitchAttempt {
            id: "sw-1".into(),
            org_id: org,
            attempt_id: "ATT-1".into(),
            order_id: "ORD-DOUBLE-1".into(),
            routed_gateway: GatewayId::Razorpay,
            pg_payment_id: Some("pay_rzp_1".into()),
            rrn: None,
            payment_rail: PaymentRail::CreditCard,
            card_network: None,
            amount: MoneyI128::inr(500_000),
            status: CaptureTrack::Captured,
            attempted_at: now,
            response_code: Some("00".into()),
        };
        let sw2 = SwitchAttempt {
            id: "sw-2".into(),
            org_id: org,
            attempt_id: "ATT-2".into(),
            order_id: "ORD-DOUBLE-1".into(),
            routed_gateway: GatewayId::Payu,
            pg_payment_id: Some("pay_payu_2".into()),
            rrn: None,
            payment_rail: PaymentRail::CreditCard,
            card_network: None,
            amount: MoneyI128::inr(500_000),
            status: CaptureTrack::Captured,
            attempted_at: now,
            response_code: Some("00".into()),
        };

        let pg1 = GatewaySettlement {
            id: "pg-rzp".into(),
            org_id: org,
            gateway: GatewayId::Razorpay,
            order_id: Some("ORD-DOUBLE-1".into()),
            pg_payment_id: Some("pay_rzp_1".into()),
            pg_settlement_id: None,
            rrn: None,
            utr_number: Some("UTR11111111".into()),
            entry_kind: SettlementEntryKind::Payment,
            payment_rail: PaymentRail::CreditCard,
            card_network: None,
            gross_amount: MoneyI128::inr(500_000),
            fee_amount: MoneyI128::inr(10_000),
            tax_amount: MoneyI128::inr(1_800),
            tds_amount: MoneyI128::inr(0),
            net_amount: MoneyI128::inr(488_200),
            fx_leg: None,
            settled_date: d,
            settled_at: Some(now),
            refund_track: RefundTrack::None,
            dispute_track: DisputeTrack::None,
            is_carry_forward_negative: false,
            metadata: BTreeMap::new(),
        };
        let pg2 = GatewaySettlement {
            id: "pg-payu".into(),
            org_id: org,
            gateway: GatewayId::Payu,
            order_id: Some("ORD-DOUBLE-1".into()),
            pg_payment_id: Some("pay_payu_2".into()),
            pg_settlement_id: None,
            rrn: None,
            utr_number: Some("UTR22222222".into()),
            entry_kind: SettlementEntryKind::Payment,
            payment_rail: PaymentRail::CreditCard,
            card_network: None,
            gross_amount: MoneyI128::inr(500_000),
            fee_amount: MoneyI128::inr(10_000),
            tax_amount: MoneyI128::inr(1_800),
            tds_amount: MoneyI128::inr(0),
            net_amount: MoneyI128::inr(488_200),
            fx_leg: None,
            settled_date: d,
            settled_at: Some(now),
            refund_track: RefundTrack::None,
            dispute_track: DisputeTrack::None,
            is_carry_forward_negative: false,
            metadata: BTreeMap::new(),
        };

        let out = run_four_way_reconciliation(
            &MatcherConfig::new(org, d),
            &TenantBankingCalendar::india_rbi_default(),
            &default_indian_fee_rules(),
            &[order],
            &[sw1, sw2],
            &[pg1, pg2],
            &[],
            None,
        );

        assert!(out
            .exceptions
            .iter()
            .any(|e| e.exception_type == ExceptionType::DuplicateDebit && e.severity == Severity::P0Critical));
        assert_eq!(out.checkpoint.four_way_verified_orders, 0);
    }

    #[test]
    fn pass3_emits_suggested_match_without_auto_verifying_books() {
        let org = Uuid::now_v7();
        let d1 = NaiveDate::from_ymd_opt(2026, 6, 10).unwrap();
        let d2 = NaiveDate::from_ymd_opt(2026, 6, 11).unwrap();
        let now = Utc::now();

        let order = MerchantOrder {
            id: "o-fuzzy".into(),
            org_id: org,
            order_id: "ORD-MISSING-REF".into(),
            pg_payment_id: None,
            rrn: None,
            gateway: GatewayId::Phonepe,
            payment_rail: PaymentRail::Upi,
            card_network: None,
            gross_amount: MoneyI128::inr(249_900),
            customer_surcharge: MoneyI128::inr(0),
            order_date: d1,
            captured_at: Some(now),
            customer_ref: None,
            business_unit: None,
            capture_track: CaptureTrack::Captured,
            state_lattice: OrderStateLattice::default(),
            metadata: BTreeMap::new(),
        };

        let pg = GatewaySettlement {
            id: "pg-orphan-1".into(),
            org_id: org,
            gateway: GatewayId::Phonepe,
            order_id: Some("TRUNCATED_REF".into()),
            pg_payment_id: Some("T26061012345".into()),
            pg_settlement_id: None,
            rrn: None,
            utr_number: Some("PPEUTR260611001".into()),
            entry_kind: SettlementEntryKind::Payment,
            payment_rail: PaymentRail::Upi,
            card_network: None,
            gross_amount: MoneyI128::inr(249_900),
            fee_amount: MoneyI128::inr(0),
            tax_amount: MoneyI128::inr(0),
            tds_amount: MoneyI128::inr(0),
            net_amount: MoneyI128::inr(249_900),
            fx_leg: None,
            settled_date: d2,
            settled_at: Some(now),
            refund_track: RefundTrack::None,
            dispute_track: DisputeTrack::None,
            is_carry_forward_negative: false,
            metadata: BTreeMap::new(),
        };

        let bank = BankStatement {
            id: "b-1".into(),
            org_id: org,
            bank_name: "ICICI".into(),
            bank_account: "000405012345".into(),
            utr_number: Some("PPEUTR260611001".into()),
            direction: BankDirection::Credit,
            signed_amount: MoneyI128::inr(249_900),
            value_date: d2,
            booking_date: Some(d2),
            narration: "PHONEPE SETTLEMENT PPEUTR260611001".into(),
            closing_balance: None,
            statement_ref: None,
        };

        let out = run_four_way_reconciliation(
            &MatcherConfig::new(org, NaiveDate::from_ymd_opt(2026, 6, 15).unwrap()),
            &TenantBankingCalendar::india_rbi_default(),
            &default_indian_fee_rules(),
            &[order],
            &[],
            &[pg],
            &[bank],
            None,
        );

        assert_eq!(out.suggested_matches.len(), 1);
        assert_eq!(out.suggested_matches[0].confidence_score, 100);
        assert_eq!(out.checkpoint.four_way_verified_orders, 0); // NEVER auto-closed!
    }
}
