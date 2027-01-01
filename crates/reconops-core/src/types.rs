//! Canonical domain models for ReconOps v2.1: 4-way payment graphs, Indian & global gateways,
//! data blockers, quotas, client telemetry trust levels, lineage, and DLQ records.

use crate::lattice::{CaptureTrack, DisputeTrack, OrderStateLattice, RefundTrack};
use crate::money::{FxSettlementLeg, MoneyI128};
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum DomainError {
    #[error("invalid tenant slug '{0}': must match ^[a-z][a-z0-9_]{{0,31}}$ and not start with 'pg_'")]
    InvalidTenantSlug(String),
    #[error("invalid UTR / bank reference '{0}'")]
    InvalidUtr(String),
    #[error("invalid GSTIN '{0}'")]
    InvalidGstin(String),
}

/// Strict validated tenant slug for `DEDICATED_SCHEMA` (`tenant_<slug>.*`).
/// Prevents SQL injection, overly long identifiers, and reserved `pg_*` Postgres prefixes.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct TenantSlug(String);

impl TenantSlug {
    pub fn parse(raw: &str) -> Result<Self, DomainError> {
        let bytes = raw.as_bytes();
        if bytes.is_empty() || bytes.len() > 32 {
            return Err(DomainError::InvalidTenantSlug(raw.to_string()));
        }
        if !bytes[0].is_ascii_lowercase() {
            return Err(DomainError::InvalidTenantSlug(raw.to_string()));
        }
        if !bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
        {
            return Err(DomainError::InvalidTenantSlug(raw.to_string()));
        }
        if raw.starts_with("pg_") {
            return Err(DomainError::InvalidTenantSlug(raw.to_string()));
        }
        Ok(Self(raw.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn schema_name(&self) -> String {
        format!("tenant_{}", self.0)
    }
}

impl fmt::Display for TenantSlug {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum OrgIsolationMode {
    SharedRls,
    DedicatedSchema,
}

/// All 6 Indian Payment Gateways (fixing v1's incomplete PhonePe/Paytm/BillDesk wiring)
/// plus switches, global PGs, payout rails, and custom Lua-defined gateways.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GatewayId {
    Razorpay,
    Cashfree,
    Payu,
    Billdesk,
    Paytm,
    Phonepe,
    Juspay,
    PineLabs,
    Stripe,
    RazorpayX,
    CashfreePayouts,
    NpciSwitch,
    ShopifyOms,
    Custom(String),
}

impl GatewayId {
    pub fn parse(raw: &str) -> Self {
        let s = raw.trim().to_ascii_lowercase().replace(['-', ' '], "_");
        match s.as_str() {
            "razorpay" | "rzp" => Self::Razorpay,
            "cashfree" | "cf" => Self::Cashfree,
            "payu" | "payubiz" | "payumoney" => Self::Payu,
            "billdesk" | "bd" => Self::Billdesk,
            "paytm" | "one97" => Self::Paytm,
            "phonepe" | "ppe" => Self::Phonepe,
            "juspay" => Self::Juspay,
            "pinelabs" | "pine_labs" => Self::PineLabs,
            "stripe" => Self::Stripe,
            "razorpayx" | "razorpay_x" => Self::RazorpayX,
            "cashfree_payouts" | "cf_payouts" => Self::CashfreePayouts,
            "npci" | "npci_switch" | "upi_switch" => Self::NpciSwitch,
            "shopify" | "shopify_oms" | "oms" => Self::ShopifyOms,
            other => Self::Custom(other.to_string()),
        }
    }

    pub fn canonical_name(&self) -> &str {
        match self {
            Self::Razorpay => "razorpay",
            Self::Cashfree => "cashfree",
            Self::Payu => "payu",
            Self::Billdesk => "billdesk",
            Self::Paytm => "paytm",
            Self::Phonepe => "phonepe",
            Self::Juspay => "juspay",
            Self::PineLabs => "pine_labs",
            Self::Stripe => "stripe",
            Self::RazorpayX => "razorpayx",
            Self::CashfreePayouts => "cashfree_payouts",
            Self::NpciSwitch => "npci_switch",
            Self::ShopifyOms => "shopify_oms",
            Self::Custom(s) => s.as_str(),
        }
    }

    pub fn display_name(&self) -> &str {
        match self {
            Self::Razorpay => "Razorpay",
            Self::Cashfree => "Cashfree",
            Self::Payu => "PayU",
            Self::Billdesk => "BillDesk",
            Self::Paytm => "Paytm",
            Self::Phonepe => "PhonePe",
            Self::Juspay => "Juspay",
            Self::PineLabs => "Pine Labs",
            Self::Stripe => "Stripe",
            Self::RazorpayX => "RazorpayX",
            Self::CashfreePayouts => "Cashfree Payouts",
            Self::NpciSwitch => "NPCI Switch",
            Self::ShopifyOms => "Shopify OMS",
            Self::Custom(s) => s.as_str(),
        }
    }
}

impl fmt::Display for GatewayId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.canonical_name())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PaymentRail {
    Upi,
    UpiAutopay,
    RupayDebit,
    DebitCard,
    CreditCard,
    CorporateCard,
    InternationalCard,
    Netbanking,
    Wallet,
    Emi,
    Bnpl,
    Imps,
    Neft,
    Rtgs,
    Nach,
    Cod,
    Unknown,
}

impl PaymentRail {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Upi => "UPI",
            Self::UpiAutopay => "UPI_AUTOPAY",
            Self::RupayDebit => "RUPAY_DEBIT",
            Self::DebitCard => "DEBIT_CARD",
            Self::CreditCard => "CREDIT_CARD",
            Self::CorporateCard => "CORPORATE_CARD",
            Self::InternationalCard => "INTERNATIONAL_CARD",
            Self::Netbanking => "NETBANKING",
            Self::Wallet => "WALLET",
            Self::Emi => "EMI",
            Self::Bnpl => "BNPL",
            Self::Imps => "IMPS",
            Self::Neft => "NEFT",
            Self::Rtgs => "RTGS",
            Self::Nach => "NACH",
            Self::Cod => "COD",
            Self::Unknown => "UNKNOWN",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_uppercase().replace(['-', ' '], "_").as_str() {
            "UPI" | "UPI_INTENT" | "UPI_COLLECT" | "QR" => Self::Upi,
            "UPI_AUTOPAY" | "UPIAUTOPAY" | "AUTOPAY" => Self::UpiAutopay,
            "RUPAY" | "RUPAY_DEBIT" | "RUPAYDEBIT" | "RUPAY_DC" => Self::RupayDebit,
            "DEBIT" | "DEBIT_CARD" | "DEBITCARD" | "DC" => Self::DebitCard,
            "CREDIT" | "CREDIT_CARD" | "CREDITCARD" | "CC" | "CARD" => Self::CreditCard,
            "CORPORATE_CARD" | "CORPORATECARD" | "CORP_CARD" | "COMMERCIAL_CARD" => {
                Self::CorporateCard
            }
            "INTERNATIONAL_CARD" | "INTERNATIONALCARD" | "INTL_CARD" | "FOREIGN_CARD" => {
                Self::InternationalCard
            }
            "NETBANKING" | "NB" | "NET_BANKING" => Self::Netbanking,
            "WALLET" | "PREPAID" | "PPI" => Self::Wallet,
            "EMI" | "CARDLESS_EMI" | "NO_COST_EMI" => Self::Emi,
            "BNPL" | "PAYLATER" | "PAY_LATER" => Self::Bnpl,
            "IMPS" => Self::Imps,
            "NEFT" => Self::Neft,
            "RTGS" => Self::Rtgs,
            "NACH" | "ENACH" => Self::Nach,
            "COD" => Self::Cod,
            _ => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CardNetwork {
    Visa,
    Mastercard,
    Rupay,
    Amex,
    Diners,
    Discover,
    Unknown,
}

impl CardNetwork {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Visa => "VISA",
            Self::Mastercard => "MASTERCARD",
            Self::Rupay => "RUPAY",
            Self::Amex => "AMEX",
            Self::Diners => "DINERS",
            Self::Discover => "DISCOVER",
            Self::Unknown => "UNKNOWN",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_uppercase().as_str() {
            "" | "NONE" | "NA" | "N/A" => None,
            "VISA" => Some(Self::Visa),
            "MASTERCARD" | "MC" | "MASTER" => Some(Self::Mastercard),
            "RUPAY" => Some(Self::Rupay),
            "AMEX" | "AMERICAN EXPRESS" | "AMERICAN_EXPRESS" => Some(Self::Amex),
            "DINERS" | "DINERS CLUB" | "DINERS_CLUB" => Some(Self::Diners),
            "DISCOVER" => Some(Self::Discover),
            _ => Some(Self::Unknown),
        }
    }
}

/// Normalizes UTR / bank settlement references and rejects placeholder garbage
/// (`NULL`, `N/A`, `NONE`, `000000`, `PENDING`, `NA`, `-`).
pub fn normalize_utr(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    let cleaned: String = s
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if cleaned.len() < 6 {
        return None;
    }
    if matches!(
        cleaned.as_str(),
        "NULL" | "NONE" | "PENDING" | "UNKNOWN" | "NOTAVAILABLE" | "UNDEFINED" | "TESTUTR"
    ) {
        return None;
    }
    if cleaned.bytes().all(|b| b == b'0') {
        return None;
    }
    Some(cleaned)
}

/// Composite key for incremental UTR clearing state, avoiding IFT internal bank reference
/// collisions across different gateways.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct UtrClearingKey {
    pub org_id: Uuid,
    pub gateway: GatewayId,
    pub utr_number: String,
}

/// Bank-first staging key when a corporate bank statement arrives before the gateway file.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct BankArrivalKey {
    pub org_id: Uuid,
    pub bank_account: String,
    pub utr_number: String,
}

/// Leg 1: Merchant OMS Order (`1 Order -> 0..N Switch Attempts -> 0..M PG Entries -> 0..K UTRs`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MerchantOrder {
    pub id: String,
    pub org_id: Uuid,
    pub order_id: String,
    pub pg_payment_id: Option<String>,
    pub rrn: Option<String>,
    pub gateway: GatewayId,
    pub payment_rail: PaymentRail,
    pub card_network: Option<CardNetwork>,
    pub gross_amount: MoneyI128,
    pub customer_surcharge: MoneyI128,
    pub order_date: NaiveDate,
    pub captured_at: Option<DateTime<Utc>>,
    pub customer_ref: Option<String>,
    pub business_unit: Option<String>,
    pub capture_track: CaptureTrack,
    pub state_lattice: OrderStateLattice,
    pub metadata: BTreeMap<String, String>,
}

/// Leg 2: Payment Switch / Orchestrator Attempt (Juspay, NPCI, Razorpay Smart Router, etc.).
/// An order may have `0..N` attempts across multiple gateways (e.g., retry on PayU after Razorpay timeout).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwitchAttempt {
    pub id: String,
    pub org_id: Uuid,
    pub attempt_id: String,
    pub order_id: String,
    pub routed_gateway: GatewayId,
    pub pg_payment_id: Option<String>,
    pub rrn: Option<String>,
    pub payment_rail: PaymentRail,
    pub card_network: Option<CardNetwork>,
    pub amount: MoneyI128,
    pub status: CaptureTrack,
    pub attempted_at: DateTime<Utc>,
    pub response_code: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SettlementEntryKind {
    Payment,
    Refund,
    ChargebackDebit,
    ChargebackReversal,
    Adjustment,
    ReserveHold,
    ReserveRelease,
    Payout,
    FeeDebit,
}

impl SettlementEntryKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Payment => "PAYMENT",
            Self::Refund => "REFUND",
            Self::ChargebackDebit => "CHARGEBACK_DEBIT",
            Self::ChargebackReversal => "CHARGEBACK_REVERSAL",
            Self::Adjustment => "ADJUSTMENT",
            Self::ReserveHold => "RESERVE_HOLD",
            Self::ReserveRelease => "RESERVE_RELEASE",
            Self::Payout => "PAYOUT",
            Self::FeeDebit => "FEE_DEBIT",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_uppercase().replace(['-', ' '], "_").as_str() {
            "" | "PAYMENT" | "SALE" | "CAPTURE" | "CREDIT" | "SETTLEMENT" => Self::Payment,
            "REFUND" | "REFUND_REVERSAL" | "PARTIAL_REFUND" => Self::Refund,
            "CHARGEBACK" | "CHARGEBACK_DEBIT" | "CHARGEBACKDEBIT" | "DISPUTE" | "DISPUTE_DEBIT" => {
                Self::ChargebackDebit
            }
            "CHARGEBACK_REVERSAL" | "CHARGEBACKREVERSAL" | "DISPUTE_WON" | "REPRESENTMENT_CREDIT" => {
                Self::ChargebackReversal
            }
            "RESERVE_HOLD" | "RESERVEHOLD" | "HOLD" | "ROLLING_RESERVE" => Self::ReserveHold,
            "RESERVE_RELEASE" | "RESERVERELEASE" | "RELEASE" => Self::ReserveRelease,
            "PAYOUT" | "TRANSFER" => Self::Payout,
            "FEE" | "FEE_DEBIT" | "FEEDEBIT" | "PENALTY" => Self::FeeDebit,
            _ => Self::Adjustment,
        }
    }
}

/// Leg 3: Gateway Settlement Entry (`0..M` entries per order; signed net/fee/tax fields).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GatewaySettlement {
    pub id: String,
    pub org_id: Uuid,
    pub gateway: GatewayId,
    pub order_id: Option<String>,
    pub pg_payment_id: Option<String>,
    pub pg_settlement_id: Option<String>,
    pub rrn: Option<String>,
    pub utr_number: Option<String>,
    pub entry_kind: SettlementEntryKind,
    pub payment_rail: PaymentRail,
    pub card_network: Option<CardNetwork>,
    /// Signed gross amount in settlement currency (positive for payment/reversal, negative for refund/chargeback).
    pub gross_amount: MoneyI128,
    /// Fee charged by gateway (positive = fee deducted from merchant; negative = fee reversed on refund).
    pub fee_amount: MoneyI128,
    /// Tax/GST charged on fee (positive = deducted; negative = reversed).
    pub tax_amount: MoneyI128,
    /// Statutory withholding (TDS 194-O / TCS Sec 52).
    pub tds_amount: MoneyI128,
    /// Net settled payout contribution for this entry.
    pub net_amount: MoneyI128,
    /// Optional cross-border FX leg when `auth_currency != settle_currency`.
    pub fx_leg: Option<FxSettlementLeg>,
    pub settled_date: NaiveDate,
    pub settled_at: Option<DateTime<Utc>>,
    pub refund_track: RefundTrack,
    pub dispute_track: DisputeTrack,
    pub is_carry_forward_negative: bool,
    pub metadata: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum BankDirection {
    Credit,
    Debit,
}

impl BankDirection {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Credit => "CREDIT",
            Self::Debit => "DEBIT",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_uppercase().as_str() {
            "DEBIT" | "DR" | "DBIT" => Self::Debit,
            _ => Self::Credit,
        }
    }
}

/// Leg 4: Corporate Bank Statement Line (HDFC / ICICI / Axis / SBI / MT940 / CAMT.053).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BankStatement {
    pub id: String,
    pub org_id: Uuid,
    pub bank_name: String,
    pub bank_account: String,
    pub utr_number: Option<String>,
    pub direction: BankDirection,
    /// Signed amount: positive for `Credit`, negative for `Debit` (NACH / clawback).
    pub signed_amount: MoneyI128,
    pub value_date: NaiveDate,
    pub booking_date: Option<NaiveDate>,
    pub narration: String,
    pub closing_balance: Option<MoneyI128>,
    pub statement_ref: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Severity {
    P0Critical,
    P1High,
    P2Medium,
    P3Low,
}

/// Separates exposure into two non-netting buckets so surplus cash never masks missing receivables.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ExposureSide {
    /// Money owed to the merchant that has not arrived or was over-deducted.
    ReceivableAtRisk,
    /// Unexplained or over-credited cash in the bank or duplicate customer debit liability.
    UnallocatedCashLiability,
    /// Informational / non-monetary operational variance.
    OperationalOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ExceptionType {
    MissingInPg,
    MissingInBank,
    DelayedSettlement,
    AmountMismatch,
    BankAmountMismatch,
    FeeOvercharge,
    TaxVariance,
    TdsVariance,
    FxRateVariance,
    DuplicateDebit,
    OrphanPgSettlement,
    UnidentifiedBankCredit,
    UnmatchedSwitchAttempt,
    SuggestedMatch,
    NegativeCarryForwardUnverified,
    ChargebackWithoutBankReversal,
    ManualAllocationCeilingExceeded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconException {
    pub id: Uuid,
    pub org_id: Uuid,
    pub exception_type: ExceptionType,
    pub severity: Severity,
    pub exposure_side: ExposureSide,
    pub gateway: Option<GatewayId>,
    pub order_id: Option<String>,
    pub pg_payment_id: Option<String>,
    pub utr_number: Option<String>,
    pub expected_amount: MoneyI128,
    pub actual_amount: MoneyI128,
    /// `expected - actual` (positive = shortfall; negative = excess).
    pub variance_amount: MoneyI128,
    pub summary: String,
    pub details: BTreeMap<String, String>,
    pub detected_at: DateTime<Utc>,
}

/// Column masking policy enforced upstream of Polars OLAP and API serialization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ColumnMaskRule {
    Allow,
    Redact,
    MaskTail4,
    Blake3Token,
    DropColumn,
}

/// Admin-programmable Category Data Blocker attached to an API Key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CategoryBlockerPolicy {
    pub category_id: Uuid,
    pub org_id: Uuid,
    pub name: String,
    pub description: String,
    /// If non-empty, only rows matching these gateways are visible.
    pub allowed_gateways: Vec<GatewayId>,
    /// If non-empty, only rows matching these business units are visible.
    pub allowed_business_units: Vec<String>,
    /// If `Some(n)`, only rows with `date >= today - n days` are visible.
    pub max_lookback_days: Option<u32>,
    /// If `Some(limit)`, rows with `abs(amount) > limit` are hidden.
    pub max_row_amount_minor: Option<i128>,
    /// Explicit per-column transformation (`customer_ref`, `bank_account`, `narration`, `utr_number`, etc.).
    pub column_masks: BTreeMap<String, ColumnMaskRule>,
    /// Whether this category may export raw rows to local disk.
    pub allow_raw_disk_export: bool,
    /// Whether this category may read/write encrypted Lua scripts (Admin only).
    pub allow_script_admin: bool,
    /// Whether this category may approve Maker-Checker requests.
    pub allow_maker_checker_approve: bool,
    /// Optional custom Lua filter script ID executed row-by-row on top of declarative guards.
    pub custom_lua_blocker_script_id: Option<Uuid>,
}

impl CategoryBlockerPolicy {
    /// Full unrestricted Admin view (used for Org Admin keys and Interactive Admin Demo).
    pub fn admin_full(org_id: Uuid) -> Self {
        Self {
            category_id: Uuid::now_v7(),
            org_id,
            name: "admin_full".to_string(),
            description: "Unrestricted organizational admin category".to_string(),
            allowed_gateways: Vec::new(),
            allowed_business_units: Vec::new(),
            max_lookback_days: None,
            max_row_amount_minor: None,
            column_masks: BTreeMap::new(),
            allow_raw_disk_export: true,
            allow_script_admin: true,
            allow_maker_checker_approve: true,
            custom_lua_blocker_script_id: None,
        }
    }

    /// Standard Backend/Payments Engineer view: masks PII & bank account numbers, blocks raw disk export.
    pub fn payments_engineer_default(org_id: Uuid) -> Self {
        let mut column_masks = BTreeMap::new();
        column_masks.insert("customer_ref".to_string(), ColumnMaskRule::Blake3Token);
        column_masks.insert("bank_account".to_string(), ColumnMaskRule::MaskTail4);
        column_masks.insert("narration".to_string(), ColumnMaskRule::Allow);
        Self {
            category_id: Uuid::now_v7(),
            org_id,
            name: "payments_engineer".to_string(),
            description: "Standard payments engineer view with PII tokenization and no raw disk export"
                .to_string(),
            allowed_gateways: Vec::new(),
            allowed_business_units: Vec::new(),
            max_lookback_days: Some(90),
            max_row_amount_minor: None,
            column_masks,
            allow_raw_disk_export: false,
            allow_script_admin: false,
            allow_maker_checker_approve: false,
            custom_lua_blocker_script_id: None,
        }
    }
}

/// 4-Dimensional API Key Quota limits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuotaLimits {
    pub requests_limit: u64,
    pub rows_read_limit: u64,
    pub rows_ingested_limit: u64,
    pub exports_limit: u64,
}

impl Default for QuotaLimits {
    fn default() -> Self {
        Self {
            requests_limit: 100_000,
            rows_read_limit: 5_000_000,
            rows_ingested_limit: 5_000_000,
            exports_limit: 500,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum QuotaDimension {
    Requests,
    RowsRead,
    RowsIngested,
    Exports,
}

/// Trust provenance of Linux host telemetry captured on every API call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TelemetryTrust {
    /// Verified by Linux kernel via Unix domain socket `SO_PEERCRED`.
    VerifiedUnixPeercred,
    /// Verified via mutual TLS client certificate subject/SAN.
    VerifiedMtlsCert,
    /// Client-reported telemetry HMAC-bound to the request (untrusted over plain remote TCP/HTTPS).
    UnverifiedClientHmac,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientTelemetry {
    pub linux_uid: Option<u32>,
    pub os_user: String,
    pub hostname: String,
    pub pid: Option<u32>,
    pub remote_ip: String,
    pub trust: TelemetryTrust,
}

/// Immutable Data Lineage Graph Node (tracks where data came from, how it transformed, and where it went).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LineageNode {
    pub node_id: Uuid,
    pub org_id: Uuid,
    pub node_kind: String, // SOURCE_FILE | SOURCE_BROKER | LUA_SCRIPT | RECON_BATCH | OLAP_QUERY | SINK_EXPORT
    pub label: String,
    pub content_blake3: String,
    pub actor_key_id: Option<Uuid>,
    pub telemetry: Option<ClientTelemetry>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LineageEdge {
    pub edge_id: Uuid,
    pub org_id: Uuid,
    pub from_node_id: Uuid,
    pub to_node_id: Uuid,
    pub relation: String, // INGESTED_FROM | TRANSFORMED_BY | MATCHED_INTO | EXPORTED_TO
    pub row_count: u64,
    pub created_at: DateTime<Utc>,
}

/// Malformed row quarantined into the Dead-Letter Queue for inspection & TUI replay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DlqRecord {
    pub id: Uuid,
    pub org_id: Uuid,
    pub source_name: String,
    pub row_number: u64,
    pub byte_offset: Option<u64>,
    pub reason_code: String,
    pub error_message: String,
    pub raw_payload: String,
    pub replayed: bool,
    pub created_at: DateTime<Utc>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tenant_slug_rejects_injection_and_pg_prefix() {
        assert!(TenantSlug::parse("acme_pay_01").is_ok());
        assert_eq!(TenantSlug::parse("acme_pay_01").unwrap().schema_name(), "tenant_acme_pay_01");
        assert!(TenantSlug::parse("pg_catalog").is_err());
        assert!(TenantSlug::parse("pg_temp_1").is_err());
        assert!(TenantSlug::parse("Acme").is_err());
        assert!(TenantSlug::parse("a;drop table").is_err());
        assert!(TenantSlug::parse("1starts_digit").is_err());
        assert!(TenantSlug::parse(&"a".repeat(33)).is_err());
    }

    #[test]
    fn utr_normalization_filters_placeholders() {
        assert_eq!(normalize_utr(Some("  hdfc-n260312345678 ")), Some("HDFCN260312345678".to_string()));
        assert_eq!(normalize_utr(Some("N/A")), None);
        assert_eq!(normalize_utr(Some("0000000000")), None);
        assert_eq!(normalize_utr(Some("PENDING")), None);
        assert_eq!(normalize_utr(Some("12345")), None);
    }

    #[test]
    fn gateway_parser_supports_all_six_indian_pgs_and_switches() {
        assert_eq!(GatewayId::parse("PhonePe"), GatewayId::Phonepe);
        assert_eq!(GatewayId::parse("Paytm"), GatewayId::Paytm);
        assert_eq!(GatewayId::parse("BillDesk"), GatewayId::Billdesk);
        assert_eq!(GatewayId::parse("Razorpay"), GatewayId::Razorpay);
        assert_eq!(GatewayId::parse("Cashfree"), GatewayId::Cashfree);
        assert_eq!(GatewayId::parse("PayU"), GatewayId::Payu);
        assert_eq!(GatewayId::parse("Juspay"), GatewayId::Juspay);
    }

    #[test]
    fn all_enum_variants_roundtrip_canonical_and_debug_strings() {
        let rails = [
            PaymentRail::Upi,
            PaymentRail::UpiAutopay,
            PaymentRail::RupayDebit,
            PaymentRail::DebitCard,
            PaymentRail::CreditCard,
            PaymentRail::CorporateCard,
            PaymentRail::InternationalCard,
            PaymentRail::Netbanking,
            PaymentRail::Wallet,
            PaymentRail::Emi,
            PaymentRail::Bnpl,
            PaymentRail::Imps,
            PaymentRail::Neft,
            PaymentRail::Rtgs,
            PaymentRail::Nach,
            PaymentRail::Cod,
            PaymentRail::Unknown,
        ];
        for r in rails {
            assert_eq!(PaymentRail::parse(r.as_str()), r);
            assert_eq!(PaymentRail::parse(&format!("{r:?}")), r);
        }

        let nets = [
            CardNetwork::Visa,
            CardNetwork::Mastercard,
            CardNetwork::Rupay,
            CardNetwork::Amex,
            CardNetwork::Diners,
            CardNetwork::Discover,
            CardNetwork::Unknown,
        ];
        for n in nets {
            assert_eq!(CardNetwork::parse(n.as_str()), Some(n));
            assert_eq!(CardNetwork::parse(&format!("{n:?}")), Some(n));
        }

        let kinds = [
            SettlementEntryKind::Payment,
            SettlementEntryKind::Refund,
            SettlementEntryKind::ChargebackDebit,
            SettlementEntryKind::ChargebackReversal,
            SettlementEntryKind::Adjustment,
            SettlementEntryKind::ReserveHold,
            SettlementEntryKind::ReserveRelease,
            SettlementEntryKind::Payout,
            SettlementEntryKind::FeeDebit,
        ];
        for k in kinds {
            assert_eq!(SettlementEntryKind::parse(k.as_str()), k);
            assert_eq!(SettlementEntryKind::parse(&format!("{k:?}")), k);
        }

        for d in [BankDirection::Credit, BankDirection::Debit] {
            assert_eq!(BankDirection::parse(d.as_str()), d);
            assert_eq!(BankDirection::parse(&format!("{d:?}")), d);
        }
    }
}
