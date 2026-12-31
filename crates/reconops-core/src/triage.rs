//! 100% Deterministic, Zero-AI Exception Triage & Gateway Escalation Runbook Engine.
//!
//! Replaces all legacy LLM/AI triage calls with auditable, repeatable rule-based diagnostics
//! (extensible by Org Admins via encrypted Lua triage rules).

use crate::types::{ExceptionType, ReconException, Severity};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticReport {
    pub root_cause_code: String,
    pub priority_rank: u8,
    pub probable_cause: String,
    pub recommended_action: String,
    pub gateway_ticket_draft: String,
}

/// Deterministically diagnoses a reconciliation exception and generates a ready-to-send
/// gateway/bank escalation summary without any AI or external model calls.
pub fn diagnose_exception(ex: &ReconException) -> DiagnosticReport {
    let gw = ex
        .gateway
        .as_ref()
        .map(|g| g.display_name())
        .unwrap_or("Unknown Gateway");
    let order = ex.order_id.as_deref().unwrap_or("N/A");
    let pay_id = ex.pg_payment_id.as_deref().unwrap_or("N/A");
    let utr = ex.utr_number.as_deref().unwrap_or("N/A");

    let priority_rank = match ex.severity {
        Severity::P0Critical => 1,
        Severity::P1High => 2,
        Severity::P2Medium => 3,
        Severity::P3Low => 4,
    };

    let (code, cause, action) = match ex.exception_type {
        ExceptionType::DuplicateDebit => (
            "RC_DUPLICATE_CAPTURE",
            "Order was captured multiple times (often due to cross-gateway switch retry or webhook replay).",
            "Immediately verify customer ledger, initiate auto-refund on the secondary gateway attempt, and require Checker approval before closing.",
        ),
        ExceptionType::MissingInBank => (
            "RC_UTR_UNCREDITED",
            "Gateway reported settlement UTR past the RBI clearing grace window, but corporate bank statement contains no matching credit.",
            "Pull MT940/CAMT.053 intraday feed, verify beneficiary account mapping, and raise P0 UTR trace ticket with gateway settlement desk.",
        ),
        ExceptionType::BankAmountMismatch => (
            "RC_UTR_AMOUNT_VARIANCE",
            "Sum of PG net entries under composite (gateway, UTR) differs from bank statement credit beyond tolerance (possible missing refund/adjustment row or withheld reserve).",
            "Inspect all PG settlement rows sharing this UTR, check for uningested adjustment/reserve files, or attach manual BankUtrAllocation proof.",
        ),
        ExceptionType::MissingInPg => (
            "RC_UNSETTLED_OVERDUE",
            "Captured OMS order exceeded configured T+N business-day SLA without appearing in gateway settlement reports.",
            "Query gateway payment status API by pg_payment_id/RRN to confirm capture vs auto-reversal; escalate with payment reference if captured.",
        ),
        ExceptionType::DelayedSettlement => (
            "RC_IN_GRACE_WINDOW",
            "Order is still inside the configured RBI/gateway T+N business-day clearing window.",
            "Monitor automatically on next settlement cycle; no escalation required until grace window expires.",
        ),
        ExceptionType::AmountMismatch => (
            "RC_GROSS_MISMATCH",
            "OMS order gross (+ customer surcharge) does not match settled gateway gross (partial capture, coupon drift, or surcharge mismatch).",
            "Compare OMS invoice breakdown against gateway capture payload and FeeBearer configuration.",
        ),
        ExceptionType::FeeOvercharge => (
            "RC_MDR_OVERCHARGE",
            "Gateway deducted higher MDR than configured contractual FeeRule for this rail/card network.",
            "Export FeeOvercharge schedule for the billing cycle and submit credit-note claim to gateway account manager.",
        ),
        ExceptionType::TaxVariance => (
            "RC_GST_VARIANCE",
            "Tax deducted on gateway fee deviates from expected GST bps rate.",
            "Verify gateway GST rate configuration and GSTIN state-code split (CGST+SGST vs IGST).",
        ),
        ExceptionType::TdsVariance => (
            "RC_TDS_TCS_VARIANCE",
            "Statutory withholding (TDS 194-O / TCS Sec 52) deviates from configured bps rule.",
            "Reconcile against Form 26AS / GSTR-2B withholding certificate and update tenant FeeRule effective dates.",
        ),
        ExceptionType::FxRateVariance => (
            "RC_FX_SLIPPAGE",
            "Cross-border settlement FX realized rate deviated beyond configured tolerance.",
            "Verify card-scheme FX conversion rate and markup bps; post residual to 4810/5810 Realized FX Gain/Loss.",
        ),
        ExceptionType::OrphanPgSettlement => (
            "RC_ORPHAN_PG_ENTRY",
            "Gateway settled a payment that does not match any OMS order (possible webhook drop or un-synced channel).",
            "Search OMS by RRN/customer reference; if matched via Pass-3, route through Maker-Checker confirmation.",
        ),
        ExceptionType::UnidentifiedBankCredit => (
            "RC_UNIDENTIFIED_BANK_LINE",
            "Corporate bank statement credit UTR does not match any ingested gateway settlement batch.",
            "Ingest missing gateway settlement file for the value date or tag non-PG treasury transfer.",
        ),
        ExceptionType::UnmatchedSwitchAttempt => (
            "RC_ORPHAN_SWITCH_ATTEMPT",
            "Orchestrator/switch logged a captured attempt without a corresponding OMS order.",
            "Audit OMS order creation failure logs and reconcile against downstream PG settlement.",
        ),
        ExceptionType::SuggestedMatch => (
            "RC_PASS3_CANDIDATE",
            "Pass-3 bounded amount+date heuristic paired an unmatched order with an orphan PG settlement.",
            "Review candidate in Maker-Checker queue; approve or reject explicitly (never auto-posted).",
        ),
        ExceptionType::NegativeCarryForwardUnverified => (
            "RC_NEG_CARRY_FORWARD",
            "Net-negative settlement balance carried forward into 2190 awaits offset confirmation in next payout.",
            "Verify deduction line in subsequent gateway payout batch.",
        ),
        ExceptionType::ChargebackWithoutBankReversal => (
            "RC_CB_UNVERIFIED_WIN",
            "Chargeback marked won by gateway but bank reversal UTR is not yet verified.",
            "Keep case in WON_PENDING_BANK_REVERSAL until CHARGEBACK_REVERSAL UTR clears in bank statement.",
        ),
        ExceptionType::ManualAllocationCeilingExceeded => (
            "RC_ALLOC_CEILING",
            "Attempted manual bank UTR allocation exceeds available unallocated bank statement credit.",
            "Review existing BankUtrAllocations on this UTR before adjusting proof amounts.",
        ),
    };

    let draft = format!(
        "[{code}] {gw} Escalation | Order: {order} | PG Payment: {pay_id} | UTR: {utr} | Expected: {} | Actual: {} | Variance: {} | Summary: {}",
        ex.expected_amount, ex.actual_amount, ex.variance_amount, ex.summary
    );

    DiagnosticReport {
        root_cause_code: code.to_string(),
        priority_rank,
        probable_cause: cause.to_string(),
        recommended_action: action.to_string(),
        gateway_ticket_draft: draft,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::money::MoneyI128;
    use crate::types::{ExposureSide, GatewayId};
    use chrono::Utc;
    use std::collections::BTreeMap;
    use uuid::Uuid;

    #[test]
    fn deterministic_triage_produces_repeatable_escalation_report() {
        let ex = ReconException {
            id: Uuid::now_v7(),
            org_id: Uuid::now_v7(),
            exception_type: ExceptionType::FeeOvercharge,
            severity: Severity::P2Medium,
            exposure_side: ExposureSide::ReceivableAtRisk,
            gateway: Some(GatewayId::Phonepe),
            order_id: Some("ORD-9001".into()),
            pg_payment_id: Some("T260615001".into()),
            utr_number: Some("PPEUTR260615".into()),
            expected_amount: MoneyI128::inr(0),
            actual_amount: MoneyI128::inr(2_000),
            variance_amount: MoneyI128::inr(2_000),
            summary: "UPI Zero-MDR violated".into(),
            details: BTreeMap::new(),
            detected_at: Utc::now(),
        };
        let d1 = diagnose_exception(&ex);
        let d2 = diagnose_exception(&ex);
        assert_eq!(d1, d2);
        assert_eq!(d1.root_cause_code, "RC_MDR_OVERCHARGE");
        assert!(d1.gateway_ticket_draft.contains("PhonePe"));
        assert!(d1.gateway_ticket_draft.contains("ORD-9001"));
    }
}
