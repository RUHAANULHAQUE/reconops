//! Operational governance, durable cross-batch tickets, bank UTR manual proof ceilings,
//! strict 4-eyes Maker-Checker workflows (including Pass-3 confirmations, DLQ replays, and
//! In-TUI engineer access/quota/export requests), and bank-verified chargeback closure.

use crate::money::MoneyI128;
use crate::types::{ExceptionType, GatewayId, QuotaDimension, Severity};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum GovernanceError {
    #[error("4-eyes violation: maker '{actor}' cannot self-approve request {request_id}")]
    SelfApprovalForbidden { request_id: Uuid, actor: String },
    #[error("maker-checker request {request_id} is already finalized with status {status:?}")]
    RequestAlreadyFinalized {
        request_id: Uuid,
        status: ApprovalStatus,
    },
    #[error("bank UTR {utr} allocation ceiling exceeded: bank amount {bank_amount_minor}, already allocated {existing_minor}, requested {requested_minor}")]
    BankUtrCeilingExceeded {
        utr: String,
        bank_amount_minor: i128,
        existing_minor: i128,
        requested_minor: i128,
    },
    #[error("bank UTR {utr} narration '{narration}' conflicts with target gateway '{target_gateway}'")]
    BankNarrationGatewayConflict {
        utr: String,
        narration: String,
        target_gateway: String,
    },
    #[error("chargeback case {case_id} cannot transition to WON without a bank-verified CHARGEBACK_REVERSAL UTR")]
    ChargebackWonRequiresBankReversal { case_id: Uuid },
    #[error("invalid allocation amount {0} (must be strictly positive)")]
    InvalidAllocationAmount(i128),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TicketStatus {
    Open,
    Investigating,
    EscalatedToGateway,
    PendingCheckerApproval,
    Resolved,
    WrittenOff,
}

/// Durable cross-batch exception ticket keyed by stable `business_key` so subsequent batch
/// re-runs preserve investigator notes, SLA assignments, and resolution locks (no amnesia).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconTicket {
    pub ticket_id: Uuid,
    pub org_id: Uuid,
    /// Stable key: `BLAKE3(org_id || exception_type || order_id || utr_number)`.
    pub business_key: String,
    pub exception_type: ExceptionType,
    pub severity: Severity,
    pub status: TicketStatus,
    pub gateway: Option<GatewayId>,
    pub order_id: Option<String>,
    pub utr_number: Option<String>,
    pub exposure_amount: MoneyI128,
    pub assignee: Option<String>,
    pub comments: Vec<ExceptionComment>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl ReconTicket {
    pub fn compute_business_key(
        org_id: Uuid,
        exception_type: ExceptionType,
        order_id: Option<&str>,
        utr_number: Option<&str>,
    ) -> String {
        let exc_label = format!("{exception_type:?}");
        reconops_crypto::record_blake3_id(
            org_id,
            "recon-ticket",
            &exc_label,
            &[order_id.unwrap_or(""), utr_number.unwrap_or("")],
        )
    }

    pub fn add_comment(&mut self, author: String, body: String, at: DateTime<Utc>) {
        self.comments.push(ExceptionComment {
            comment_id: Uuid::now_v7(),
            ticket_id: self.ticket_id,
            author,
            body,
            created_at: at,
        });
        self.updated_at = at;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExceptionComment {
    pub comment_id: Uuid,
    pub ticket_id: Uuid,
    pub author: String,
    pub body: String,
    pub created_at: DateTime<Utc>,
}

/// Manual proof allocation linking a corporate bank statement UTR to an exception ticket.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BankUtrAllocation {
    pub allocation_id: Uuid,
    pub org_id: Uuid,
    pub bank_statement_id: String,
    pub utr_number: String,
    pub ticket_id: Uuid,
    pub gateway: GatewayId,
    pub allocated_amount: MoneyI128,
    pub allocated_by: String,
    pub proof_note: String,
    pub created_at: DateTime<Utc>,
}

/// Enforces v1's manual bank-proof ceiling guard and narration conflict guard before persisting
/// a `BankUtrAllocation`.
pub fn validate_bank_utr_allocation(
    utr: &str,
    bank_statement_amount_minor: i128,
    bank_narration: &str,
    target_gateway: &GatewayId,
    existing_allocations: &[BankUtrAllocation],
    requested_minor: i128,
) -> Result<(), GovernanceError> {
    if requested_minor <= 0 {
        return Err(GovernanceError::InvalidAllocationAmount(requested_minor));
    }

    // Narration conflict check: reject allocating a bank line explicitly naming a DIFFERENT gateway
    let known_gws = [
        ("RAZORPAY", GatewayId::Razorpay),
        ("CASHFREE", GatewayId::Cashfree),
        ("PAYU", GatewayId::Payu),
        ("BILLDESK", GatewayId::Billdesk),
        ("PAYTM", GatewayId::Paytm),
        ("PHONEPE", GatewayId::Phonepe),
        ("STRIPE", GatewayId::Stripe),
    ];
    let narr_upper = bank_narration.to_ascii_uppercase();
    for (token, gw) in &known_gws {
        if narr_upper.contains(token) && gw != target_gateway {
            return Err(GovernanceError::BankNarrationGatewayConflict {
                utr: utr.to_string(),
                narration: bank_narration.to_string(),
                target_gateway: target_gateway.canonical_name().to_string(),
            });
        }
    }

    let existing_sum: i128 = existing_allocations
        .iter()
        .filter(|a| a.utr_number.eq_ignore_ascii_case(utr))
        .map(|a| a.allocated_amount.minor)
        .sum();
    if existing_sum.saturating_add(requested_minor) > bank_statement_amount_minor.abs() {
        return Err(GovernanceError::BankUtrCeilingExceeded {
            utr: utr.to_string(),
            bank_amount_minor: bank_statement_amount_minor.abs(),
            existing_minor: existing_sum,
            requested_minor,
        });
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action_kind", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum MakerCheckerAction {
    WriteOff {
        ticket_id: Uuid,
        amount: MoneyI128,
        gl_account: String,
    },
    HighValueOrP0Resolution {
        ticket_id: Uuid,
        amount: MoneyI128,
        resolution_code: String,
    },
    ConfirmSuggestedMatch {
        candidate_id: Uuid,
        order_id: String,
        pg_entry_id: String,
    },
    DlqReplayOrManualAdjustment {
        dlq_record_id: Option<Uuid>,
        adjustment_summary: String,
        amount: Option<MoneyI128>,
    },
    /// In-TUI request raised by an engineer who hit a Category Data Blocker or 0 remaining quota.
    AccessOrQuotaOrExportRequest {
        api_key_id: Uuid,
        requested_category_name: Option<String>,
        requested_quota_dimension: Option<QuotaDimension>,
        requested_refill_amount: Option<u64>,
        requested_raw_disk_export: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ApprovalStatus {
    Pending,
    Approved,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MakerCheckerRequest {
    pub request_id: Uuid,
    pub org_id: Uuid,
    pub action: MakerCheckerAction,
    pub maker_actor_id: String,
    pub maker_reason: String,
    pub status: ApprovalStatus,
    pub checker_actor_id: Option<String>,
    pub checker_note: Option<String>,
    pub created_at: DateTime<Utc>,
    pub decided_at: Option<DateTime<Utc>>,
}

impl MakerCheckerRequest {
    pub fn submit(
        org_id: Uuid,
        action: MakerCheckerAction,
        maker_actor_id: String,
        maker_reason: String,
        now: DateTime<Utc>,
    ) -> Self {
        Self {
            request_id: Uuid::now_v7(),
            org_id,
            action,
            maker_actor_id,
            maker_reason,
            status: ApprovalStatus::Pending,
            checker_actor_id: None,
            checker_note: None,
            created_at: now,
            decided_at: None,
        }
    }

    pub fn decide(
        &mut self,
        checker_actor_id: &str,
        approve: bool,
        note: String,
        now: DateTime<Utc>,
    ) -> Result<(), GovernanceError> {
        if self.status != ApprovalStatus::Pending {
            return Err(GovernanceError::RequestAlreadyFinalized {
                request_id: self.request_id,
                status: self.status,
            });
        }
        if self.maker_actor_id.eq_ignore_ascii_case(checker_actor_id) {
            return Err(GovernanceError::SelfApprovalForbidden {
                request_id: self.request_id,
                actor: checker_actor_id.to_string(),
            });
        }
        self.status = if approve {
            ApprovalStatus::Approved
        } else {
            ApprovalStatus::Rejected
        };
        self.checker_actor_id = Some(checker_actor_id.to_string());
        self.checker_note = Some(note);
        self.decided_at = Some(now);
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ChargebackStatus {
    Open,
    EvidenceSubmitted,
    WonPendingBankReversal,
    Won,
    Lost,
    Accepted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChargebackCase {
    pub case_id: Uuid,
    pub org_id: Uuid,
    pub gateway: GatewayId,
    pub order_id: String,
    pub dispute_ref: String,
    pub disputed_amount: MoneyI128,
    pub status: ChargebackStatus,
    pub bank_verified_reversal_utr: Option<String>,
    pub updated_at: DateTime<Utc>,
}

impl ChargebackCase {
    /// Transitions a chargeback case status, strictly blocking `Won` closure unless a
    /// bank-verified `CHARGEBACK_REVERSAL` UTR has already been linked (v1 invariant preserved).
    pub fn transition(
        &mut self,
        next: ChargebackStatus,
        bank_verified_reversal_utr: Option<String>,
        now: DateTime<Utc>,
    ) -> Result<(), GovernanceError> {
        if let Some(utr) = bank_verified_reversal_utr
            && !utr.trim().is_empty() {
                self.bank_verified_reversal_utr = Some(utr);
            }
        if next == ChargebackStatus::Won && self.bank_verified_reversal_utr.is_none() {
            return Err(GovernanceError::ChargebackWonRequiresBankReversal {
                case_id: self.case_id,
            });
        }
        self.status = next;
        self.updated_at = now;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_four_eyes_bank_utr_ceiling_narration_and_chargeback_reversal_rules() {
        let org = Uuid::now_v7();
        let now = Utc::now();

        // 1. 4-eyes Maker-Checker blocks self-approval
        let mut req = MakerCheckerRequest::submit(
            org,
            MakerCheckerAction::AccessOrQuotaOrExportRequest {
                api_key_id: Uuid::now_v7(),
                requested_category_name: None,
                requested_quota_dimension: Some(QuotaDimension::RowsRead),
                requested_refill_amount: Some(500_000),
                requested_raw_disk_export: false,
            },
            "eng_alice".into(),
            "Need extra rows_read quota for Q2 settlement audit".into(),
            now,
        );
        assert!(matches!(
            req.decide("eng_alice", true, "self".into(), now),
            Err(GovernanceError::SelfApprovalForbidden { .. })
        ));
        req.decide("admin_bob", true, "Refilled 500k rows_read".into(), now).unwrap();
        assert_eq!(req.status, ApprovalStatus::Approved);

        // 2. Bank UTR proof ceiling & narration conflict guard
        let existing = vec![BankUtrAllocation {
            allocation_id: Uuid::now_v7(),
            org_id: org,
            bank_statement_id: "b1".into(),
            utr_number: "HDFCN260001".into(),
            ticket_id: Uuid::now_v7(),
            gateway: GatewayId::Razorpay,
            allocated_amount: MoneyI128::inr(70_000),
            allocated_by: "ops1".into(),
            proof_note: "partial".into(),
            created_at: now,
        }];
        assert!(matches!(
            validate_bank_utr_allocation("HDFCN260001", 100_000, "NEFT RAZORPAY", &GatewayId::Razorpay, &existing, 40_000),
            Err(GovernanceError::BankUtrCeilingExceeded { .. })
        ));
        assert!(matches!(
            validate_bank_utr_allocation("HDFCN260001", 100_000, "NEFT RAZORPAY", &GatewayId::Cashfree, &existing, 10_000),
            Err(GovernanceError::BankNarrationGatewayConflict { .. })
        ));
        assert!(validate_bank_utr_allocation("HDFCN260001", 100_000, "NEFT RAZORPAY", &GatewayId::Razorpay, &existing, 30_000).is_ok());

        // 3. Chargeback WON requires bank-verified reversal UTR
        let mut cb = ChargebackCase {
            case_id: Uuid::now_v7(),
            org_id: org,
            gateway: GatewayId::Payu,
            order_id: "ORD-CB-1".into(),
            dispute_ref: "DISP-99".into(),
            disputed_amount: MoneyI128::inr(150_000),
            status: ChargebackStatus::EvidenceSubmitted,
            bank_verified_reversal_utr: None,
            updated_at: now,
        };
        assert!(matches!(
            cb.transition(ChargebackStatus::Won, None, now),
            Err(GovernanceError::ChargebackWonRequiresBankReversal { .. })
        ));
        cb.transition(ChargebackStatus::Won, Some("HDFCN2600999".into()), now).unwrap();
        assert_eq!(cb.status, ChargebackStatus::Won);
    }
}
