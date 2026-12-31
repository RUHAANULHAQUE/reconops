//! Incremental 4-way UTR & Order State Machine with composite `(org_id, gateway, utr_number)`
//! clearing state and bank-first arrival staging.
//!
//! Eliminates v1's Shared-UTR incremental bug (99/100 orders arriving Day 1 + 1 order Day 2)
//! and supports `1 Order -> 0..N Switch Attempts -> 0..M Gateway Entries -> 0..K UTR Nodes`.

use crate::lattice::{CaptureTrack, LatticeDelta, OrderStateLattice, SettlementTrack};
use crate::money::{CurrencyCode, MoneyI128};
use crate::types::{
    BankArrivalKey, BankStatement, GatewayId, GatewaySettlement, MerchantOrder, SettlementEntryKind,
    SwitchAttempt, UtrClearingKey, normalize_utr,
};
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

/// Persistent incremental clearing accumulator keyed strictly by `(org_id, gateway, utr_number)`.
/// Avoids IFT internal bank reference collisions across distinct gateways and guarantees that
/// Day-1 + Day-2 partial arrivals under one shared UTR converge monotonically to `BANK_VERIFIED`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UtrClearingState {
    pub key: UtrClearingKey,
    pub currency: CurrencyCode,
    /// Deduplicated PG entry IDs already folded into `expected_pg_net`.
    pub applied_pg_entry_ids: BTreeSet<String>,
    /// Deduplicated Bank statement IDs already folded into `confirmed_bank_amount`.
    pub applied_bank_entry_ids: BTreeSet<String>,
    /// Sum of `net_amount` across all deduplicated PG entries sharing this `(org, gateway, utr)`.
    pub expected_pg_net: i128,
    /// Sum of signed bank statement postings (credits positive, confirmed debits negative).
    pub confirmed_bank_amount: i128,
    /// True if any PG entry explicitly flagged a negative balance carry-forward instead of a bank debit.
    pub has_negative_carry_forward: bool,
    pub first_seen_date: NaiveDate,
    pub last_updated_at: DateTime<Utc>,
    pub bank_verified: bool,
}

impl UtrClearingState {
    pub fn new(key: UtrClearingKey, currency: CurrencyCode, date: NaiveDate, now: DateTime<Utc>) -> Self {
        Self {
            key,
            currency,
            applied_pg_entry_ids: BTreeSet::new(),
            applied_bank_entry_ids: BTreeSet::new(),
            expected_pg_net: 0,
            confirmed_bank_amount: 0,
            has_negative_carry_forward: false,
            first_seen_date: date,
            last_updated_at: now,
            bank_verified: false,
        }
    }

    /// Idempotently applies a deduplicated PG settlement entry delta. Returns `true` if newly applied.
    pub fn apply_pg_delta(&mut self, entry: &GatewaySettlement, tolerance_minor: i128, now: DateTime<Utc>) -> bool {
        if !self.applied_pg_entry_ids.insert(entry.id.clone()) {
            return false;
        }
        self.expected_pg_net = self.expected_pg_net.saturating_add(entry.net_amount.minor);
        if entry.is_carry_forward_negative {
            self.has_negative_carry_forward = true;
        }
        self.last_updated_at = now;
        self.recompute_verified(tolerance_minor);
        true
    }

    /// Idempotently applies a deduplicated corporate bank statement delta. Returns `true` if newly applied.
    pub fn apply_bank_delta(&mut self, stmt: &BankStatement, tolerance_minor: i128, now: DateTime<Utc>) -> bool {
        if !self.applied_bank_entry_ids.insert(stmt.id.clone()) {
            return false;
        }
        self.confirmed_bank_amount = self
            .confirmed_bank_amount
            .saturating_add(stmt.signed_amount.minor);
        self.last_updated_at = now;
        self.recompute_verified(tolerance_minor);
        true
    }

    /// Residual variance: `expected_pg_net - confirmed_bank_amount`.
    pub fn variance_minor(&self) -> i128 {
        self.expected_pg_net - self.confirmed_bank_amount
    }

    pub fn recompute_verified(&mut self, tolerance_minor: i128) {
        if !self.applied_pg_entry_ids.is_empty() && !self.applied_bank_entry_ids.is_empty() {
            self.bank_verified = self.variance_minor().abs() <= tolerance_minor;
        } else {
            self.bank_verified = false;
        }
    }
}

/// Bank-first staging entry held when the bank statement arrives before the gateway file identifies
/// which gateway owns the UTR.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BankArrivalStaging {
    pub key: BankArrivalKey,
    pub statements: Vec<BankStatement>,
    pub bound_gateway: Option<GatewayId>,
}

/// Multiplicity-aware 4-way graph for a single merchant order:
/// `1 Order -> 0..N Switch Attempts -> 0..M Gateway Entries -> 0..K UTRs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrderFourWayGraph {
    pub order: MerchantOrder,
    pub switch_attempts: Vec<SwitchAttempt>,
    pub gateway_entries: Vec<GatewaySettlement>,
    pub linked_utrs: BTreeSet<UtrClearingKey>,
}

impl OrderFourWayGraph {
    pub fn new(order: MerchantOrder) -> Self {
        Self {
            order,
            switch_attempts: Vec::new(),
            gateway_entries: Vec::new(),
            linked_utrs: BTreeSet::new(),
        }
    }

    /// Detects cross-gateway or same-gateway `DUPLICATE_DEBIT` (P0):
    /// more than one distinct positive `Payment` capture settled against the same order,
    /// OR multiple captured switch attempts across different gateways that both settled.
    pub fn duplicate_debit_excess(&self) -> Option<(i128, Vec<String>)> {
        let payment_entries: Vec<&GatewaySettlement> = self
            .gateway_entries
            .iter()
            .filter(|e| e.entry_kind == SettlementEntryKind::Payment && e.gross_amount.minor > 0)
            .collect();
        if payment_entries.len() <= 1 {
            return None;
        }
        let total_gross: i128 = payment_entries.iter().map(|e| e.gross_amount.minor).sum();
        let expected_max = self
            .order
            .gross_amount
            .minor
            .saturating_add(self.order.customer_surcharge.minor);
        // Distinct gateways OR total settled payment gross strictly exceeds order amount
        let distinct_gateways: BTreeSet<&GatewayId> =
            payment_entries.iter().map(|e| &e.gateway).collect();
        if distinct_gateways.len() > 1 || total_gross > expected_max {
            let excess = total_gross - expected_max;
            let ids = payment_entries
                .iter()
                .map(|e| format!("{}:{}", e.gateway, e.id))
                .collect();
            return Some((excess.max(0), ids));
        }
        None
    }

    /// Distinct captured switch attempts across gateways (even before PG settlement files arrive).
    pub fn multi_gateway_captured_switch_attempts(&self) -> Vec<&SwitchAttempt> {
        let captured: Vec<&SwitchAttempt> = self
            .switch_attempts
            .iter()
            .filter(|a| a.status == CaptureTrack::Captured)
            .collect();
        let distinct_gws: BTreeSet<&GatewayId> =
            captured.iter().map(|a| &a.routed_gateway).collect();
        if captured.len() > 1 && distinct_gws.len() > 1 {
            captured
        } else {
            Vec::new()
        }
    }
}

/// Live in-memory incremental 4-way clearing engine state (backed by Postgres in `reconopsd`
/// and standalone local memory in `reconops`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct IncrementalClearingState {
    pub utr_states: BTreeMap<UtrClearingKey, UtrClearingState>,
    pub bank_arrivals: BTreeMap<BankArrivalKey, BankArrivalStaging>,
    /// Fast secondary lookup: `(org_id, normalized_utr) -> Vec<BankArrivalKey>`.
    pub bank_utr_index: BTreeMap<(Uuid, String), Vec<BankArrivalKey>>,
    /// Order monotonic state vectors keyed by `(org_id, order_id)`.
    pub order_lattices: BTreeMap<(Uuid, String), OrderStateLattice>,
}

impl IncrementalClearingState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Ingests a corporate bank statement first or after PG settlements.
    /// If matching gateway `UtrClearingState`(s) already exist for `(org_id, utr)`, folds directly;
    /// if multiple gateways claim the same UTR, binds using narration gateway hint or leaves in
    /// staging to avoid silent misattribution.
    pub fn ingest_bank_statement(
        &mut self,
        stmt: BankStatement,
        tolerance_minor: i128,
        now: DateTime<Utc>,
    ) {
        let Some(utr) = normalize_utr(stmt.utr_number.as_deref()) else {
            return;
        };
        let arrival_key = BankArrivalKey {
            org_id: stmt.org_id,
            bank_account: stmt.bank_account.clone(),
            utr_number: utr.clone(),
        };

        // Check existing UtrClearingStates for this org + utr
        let matching_keys: Vec<UtrClearingKey> = self
            .utr_states
            .keys()
            .filter(|k| k.org_id == stmt.org_id && k.utr_number == utr)
            .cloned()
            .collect();

        let bound_gw = if matching_keys.len() == 1 {
            let key = matching_keys[0].clone();
            if let Some(st) = self.utr_states.get_mut(&key) {
                st.apply_bank_delta(&stmt, tolerance_minor, now);
            }
            Some(key.gateway)
        } else if matching_keys.len() > 1 {
            // Disambiguate using narration hint
            let upper_narr = stmt.narration.to_ascii_uppercase();
            matching_keys
                .into_iter()
                .find(|k| upper_narr.contains(&k.gateway.canonical_name().to_ascii_uppercase()))
                .map(|key| {
                    if let Some(st) = self.utr_states.get_mut(&key) {
                        st.apply_bank_delta(&stmt, tolerance_minor, now);
                    }
                    key.gateway
                })
        } else {
            None
        };

        let entry = self
            .bank_arrivals
            .entry(arrival_key.clone())
            .or_insert_with(|| BankArrivalStaging {
                key: arrival_key.clone(),
                statements: Vec::new(),
                bound_gateway: bound_gw.clone(),
            });
        if !entry.statements.iter().any(|s| s.id == stmt.id) {
            entry.statements.push(stmt);
        }
        if entry.bound_gateway.is_none() {
            entry.bound_gateway = bound_gw;
        }
        let idx = self.bank_utr_index.entry((arrival_key.org_id, utr)).or_default();
        if !idx.contains(&arrival_key) {
            idx.push(arrival_key);
        }
    }

    /// Ingests a PG settlement entry, updating `(org_id, gateway, utr)` clearing state and
    /// draining any bank-first staged statements that arrived earlier for that UTR.
    pub fn ingest_pg_settlement(
        &mut self,
        pg: &GatewaySettlement,
        tolerance_minor: i128,
        now: DateTime<Utc>,
    ) {
        // Always update the order's orthogonal monotonic lattice
        if let Some(oid) = &pg.order_id {
            let lat = self
                .order_lattices
                .entry((pg.org_id, oid.clone()))
                .or_default();
            lat.merge(LatticeDelta {
                capture: if pg.entry_kind == SettlementEntryKind::Payment {
                    Some(CaptureTrack::Captured)
                } else {
                    None
                },
                settlement: Some(SettlementTrack::PgSettledPendingBank),
                refund: Some(pg.refund_track),
                dispute: Some(pg.dispute_track),
                settled_gross_floor: if pg.gross_amount.minor > 0 {
                    Some(pg.gross_amount.minor)
                } else {
                    None
                },
                refunded_floor: if pg.entry_kind == SettlementEntryKind::Refund {
                    Some(pg.gross_amount.minor.abs())
                } else {
                    None
                },
            });
        }

        let Some(utr) = normalize_utr(pg.utr_number.as_deref()) else {
            return;
        };
        let key = UtrClearingKey {
            org_id: pg.org_id,
            gateway: pg.gateway.clone(),
            utr_number: utr.clone(),
        };
        let state = self
            .utr_states
            .entry(key.clone())
            .or_insert_with(|| UtrClearingState::new(key.clone(), pg.net_amount.currency, pg.settled_date, now));
        state.apply_pg_delta(pg, tolerance_minor, now);

        // Bind any bank-first staged statements for this UTR if unbound or bound to this gateway
        if let Some(arrival_keys) = self.bank_utr_index.get(&(pg.org_id, utr)).cloned() {
            for ak in arrival_keys {
                if let Some(staged) = self.bank_arrivals.get_mut(&ak) {
                    let can_bind = match &staged.bound_gateway {
                        None => true,
                        Some(existing_gw) => existing_gw == &pg.gateway,
                    };
                    if can_bind {
                        staged.bound_gateway = Some(pg.gateway.clone());
                        if let Some(st) = self.utr_states.get_mut(&key) {
                            for b in &staged.statements {
                                st.apply_bank_delta(b, tolerance_minor, now);
                            }
                        }
                    }
                }
            }
        }

        // Advance order settlement track if UTR is now bank-verified
        if let (Some(oid), Some(st)) = (&pg.order_id, self.utr_states.get(&key))
            && st.bank_verified {
                let lat = self
                    .order_lattices
                    .entry((pg.org_id, oid.clone()))
                    .or_default();
                lat.merge(LatticeDelta {
                    capture: None,
                    settlement: Some(SettlementTrack::FourWayVerified),
                    refund: None,
                    dispute: None,
                    settled_gross_floor: None,
                    refunded_floor: None,
                });
            }
    }
}

/// Immutable cutoff checkpoint summarizing live clearing state without netting positive
/// unallocated cash against missing receivables.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconBatchCheckpoint {
    pub checkpoint_id: Uuid,
    pub org_id: Uuid,
    pub cutoff_date: NaiveDate,
    pub created_at: DateTime<Utc>,
    pub currency: CurrencyCode,
    pub total_orders: u64,
    pub four_way_verified_orders: u64,
    pub switch_attempts_checked: u64,
    pub pg_entries_checked: u64,
    pub bank_lines_checked: u64,
    pub open_exceptions: u64,
    pub suggested_matches_pending: u64,
    /// Separate non-netted receivable exposure (money owed to merchant at risk).
    pub receivable_at_risk: MoneyI128,
    /// Separate non-netted cash liability / over-credit / duplicate customer debit exposure.
    pub unallocated_cash_liability: MoneyI128,
    /// BLAKE3 hex digest over checkpoint fields for immutable audit anchoring.
    pub checkpoint_blake3: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lattice::{DisputeTrack, RefundTrack};
    use crate::types::{BankDirection, PaymentRail};

    #[test]
    fn incremental_shared_utr_day1_and_day2_converges_without_false_mismatch() {
        let org = Uuid::now_v7();
        let now = Utc::now();
        let day1 = NaiveDate::from_ymd_opt(2026, 5, 10).unwrap();
        let day2 = NaiveDate::from_ymd_opt(2026, 5, 11).unwrap();
        let mut engine = IncrementalClearingState::new();

        // Bank credits full ₹10,000.00 (1,000,000 paise) for shared UTR on Day 1 (bank-first!)
        engine.ingest_bank_statement(
            BankStatement {
                id: "bank-1".into(),
                org_id: org,
                bank_name: "HDFC".into(),
                bank_account: "50200011223344".into(),
                utr_number: Some("HDFCN2605100001".into()),
                direction: BankDirection::Credit,
                signed_amount: MoneyI128::inr(1_000_000),
                value_date: day1,
                booking_date: Some(day1),
                narration: "NEFT CR-RAZORPAY-HDFCN2605100001".into(),
                closing_balance: None,
                statement_ref: None,
            },
            100,
            now,
        );

        // Day 1: 99 orders totaling ₹9,900.00 arrive in PG file
        for i in 0..99 {
            let pg = GatewaySettlement {
                id: format!("pg-{i}"),
                org_id: org,
                gateway: GatewayId::Razorpay,
                order_id: Some(format!("ORD-{i}")),
                pg_payment_id: Some(format!("pay_{i}")),
                pg_settlement_id: Some("setl_1".into()),
                rrn: None,
                utr_number: Some("HDFCN2605100001".into()),
                entry_kind: SettlementEntryKind::Payment,
                payment_rail: PaymentRail::Upi,
                card_network: None,
                gross_amount: MoneyI128::inr(10_000),
                fee_amount: MoneyI128::inr(0),
                tax_amount: MoneyI128::inr(0),
                tds_amount: MoneyI128::inr(0),
                net_amount: MoneyI128::inr(10_000),
                fx_leg: None,
                settled_date: day1,
                settled_at: Some(now),
                refund_track: RefundTrack::None,
                dispute_track: DisputeTrack::None,
                is_carry_forward_negative: false,
                metadata: BTreeMap::new(),
            };
            engine.ingest_pg_settlement(&pg, 100, now);
        }

        let key = UtrClearingKey {
            org_id: org,
            gateway: GatewayId::Razorpay,
            utr_number: "HDFCN2605100001".into(),
        };
        let day1_state = &engine.utr_states[&key];
        assert!(!day1_state.bank_verified);
        assert_eq!(day1_state.variance_minor(), -10_000); // Bank has ₹100 more than PG so far

        // Day 2: 100th backfilled order arrives under same shared UTR -> MUST converge to verified!
        let pg_last = GatewaySettlement {
            id: "pg-99".into(),
            org_id: org,
            gateway: GatewayId::Razorpay,
            order_id: Some("ORD-99".into()),
            pg_payment_id: Some("pay_99".into()),
            pg_settlement_id: Some("setl_1".into()),
            rrn: None,
            utr_number: Some("HDFCN2605100001".into()),
            entry_kind: SettlementEntryKind::Payment,
            payment_rail: PaymentRail::Upi,
            card_network: None,
            gross_amount: MoneyI128::inr(10_000),
            fee_amount: MoneyI128::inr(0),
            tax_amount: MoneyI128::inr(0),
            tds_amount: MoneyI128::inr(0),
            net_amount: MoneyI128::inr(10_000),
            fx_leg: None,
            settled_date: day2,
            settled_at: Some(now),
            refund_track: RefundTrack::None,
            dispute_track: DisputeTrack::None,
            is_carry_forward_negative: false,
            metadata: BTreeMap::new(),
        };
        engine.ingest_pg_settlement(&pg_last, 100, now);

        let day2_state = &engine.utr_states[&key];
        assert!(day2_state.bank_verified);
        assert_eq!(day2_state.variance_minor(), 0);
        assert_eq!(day2_state.applied_pg_entry_ids.len(), 100);
        // Re-applying duplicate PG row is completely idempotent!
        engine.ingest_pg_settlement(&pg_last, 100, now);
        assert_eq!(engine.utr_states[&key].expected_pg_net, 1_000_000);
    }
}
