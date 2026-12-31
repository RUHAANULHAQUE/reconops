//! `reconops-core`: Pure-Rust, zero-float (`i128`) 4-way payment reconciliation engine,
//! orthogonal monotonic state lattice, incremental composite UTR clearing state, RBI banking
//! calendar, admin-programmable fees/taxes, fixed double-entry ERP GL journals, governance,
//! and deterministic zero-AI exception triage.

#![deny(clippy::float_arithmetic)]

pub mod accounting;
pub mod calendar;
pub mod fees;
pub mod governance;
pub mod lattice;
pub mod matcher;
pub mod money;
pub mod state_machine;
pub mod triage;
pub mod types;

pub use accounting::{
    AccountingError, BatchAccountingContext, ErpJournalVoucher, GlMappingConfig, JournalLine,
    build_gateway_journal_voucher, coa,
};
pub use calendar::TenantBankingCalendar;
pub use fees::{
    AmountSlab, ExpectedFeeBreakdown, FeeBearer, FeeMode, FeeRule, RefundFeePolicy,
    compute_expected_fees, default_indian_fee_rules, select_best_fee_rule,
};
pub use governance::{
    ApprovalStatus, BankUtrAllocation, ChargebackCase, ChargebackStatus, ExceptionComment,
    GovernanceError, MakerCheckerAction, MakerCheckerRequest, ReconTicket, TicketStatus,
    validate_bank_utr_allocation,
};
pub use lattice::{
    CaptureTrack, DisputeTrack, LatticeDelta, OrderStateLattice, RefundTrack, SettlementTrack,
};
pub use matcher::{
    MatcherConfig, ReconciliationOutput, SuggestedMatchCandidate, run_four_way_reconciliation,
};
pub use money::{
    CurrencyCode, FX_RATE_SCALE, FxSettlementLeg, MoneyError, MoneyI128, div_round_half_up_i128,
    parse_accounting_amount,
};
pub use state_machine::{
    BankArrivalStaging, IncrementalClearingState, OrderFourWayGraph, ReconBatchCheckpoint,
    UtrClearingState,
};
pub use triage::{DiagnosticReport, diagnose_exception};
pub use types::{
    BankArrivalKey, BankDirection, BankStatement, CardNetwork, CategoryBlockerPolicy,
    ClientTelemetry, ColumnMaskRule, DlqRecord, DomainError, ExceptionType, ExposureSide,
    GatewayId, GatewaySettlement, LineageEdge, LineageNode, MerchantOrder, OrgIsolationMode,
    PaymentRail, QuotaDimension, QuotaLimits, ReconException, SettlementEntryKind, Severity,
    SwitchAttempt, TelemetryTrust, TenantSlug, UtrClearingKey, normalize_utr,
};
