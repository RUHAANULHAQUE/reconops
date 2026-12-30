export type PaymentRail = 'UPI' | 'Credit Card' | 'Debit Card' | 'NetBanking' | 'UNKNOWN';

export type CardNetwork =
  | 'standard'
  | 'rupay_debit'
  | 'rupay_credit'
  | 'visa_mc_domestic'
  | 'corporate'
  | 'international'
  | 'emi';

export type GatewayProvider =
  | 'razorpay'
  | 'cashfree'
  | 'payu'
  | 'billdesk'
  | 'paytm'
  | 'custom'
  | 'unknown';

export type AdjustmentType =
  | 'CHARGEBACK_DEBIT'
  | 'CHARGEBACK_REVERSAL'
  | 'INSTANT_REFUND_FEE'
  | 'ROLLING_RESERVE_HOLD'
  | 'ROLLING_RESERVE_RELEASE'
  | 'TDS_194O';

export type GatewayEntryType = 'SALE' | 'REFUND' | AdjustmentType;

export type ClearingStatus =
  | 'CAPTURED_UNSETTLED'
  | 'GATEWAY_SETTLED_PENDING_BANK'
  | 'THREE_WAY_MATCHED'
  | 'NON_CAPTURE_EXCLUDED'
  | 'EXCEPTION_HOLD'
  | 'WRITTEN_OFF';

export type ExceptionType =
  | 'MISSING_IN_GATEWAY'
  | 'ORPHAN_IN_GATEWAY'
  | 'DUPLICATE_DEBIT'
  | 'DUPLICATE_MERCHANT_ORDER'
  | 'UNCAPTURED_SETTLED'
  | 'AMOUNT_MISMATCH'
  | 'REFUND_MISMATCH'
  | 'FEE_OR_GST_VARIANCE'
  | 'TIMING_CUTOFF_DELAY'
  | 'BANK_CREDIT_MISSING'
  | 'BANK_AMOUNT_MISMATCH'
  | 'UNMATCHED_BANK_CREDIT'
  | 'CHARGEBACK_DISPUTE'
  | 'RESERVE_OR_TDS_VARIANCE';

export type ExposureSide =
  | 'RECEIVABLE_AT_RISK'
  | 'UNALLOCATED_CASH_LIABILITY'
  | 'TIMING_ONLY';

export type WorkflowStatus =
  | 'Open'
  | 'Investigating'
  | 'Escalated'
  | 'Pending Approval'
  | 'Resolved'
  | 'Written Off';

export type SlaSeverity = 'P0' | 'P1' | 'P2' | 'P3';

export type UserRole = 'analyst' | 'finance_manager' | 'admin';

export type FeeMode = 'bps' | 'flat' | 'max_flat_bps' | 'flat_plus_bps';
export type FeeBearer = 'MERCHANT' | 'CUSTOMER';

export interface PolicySettings {
  gstRateBps: number; // 1800 = 18.00%
  tolerancePaise: number; // 5 = ₹0.05
  slaCutoffHours: number; // 24 or 48
  writeoffThresholdPaise: number; // 500000 = ₹5,000.00
  tdsRateBps: number; // 10 = 0.10% statutory u/s 194-O effective Oct 1, 2024
  reserveCapBps: number; // 200 = 2.00% default contractual rolling reserve cap
  bankSettlementGraceDays: number; // 2 business days for NEFT/RTGS Leg-2 weekend/holiday rolling window
  rulesUpdatedAt?: string;
}

export interface ErpConfig {
  legalEntityName: string;
  merchantGstin: string; // e.g. 27AABCR1234F1Z5 (state code = first 2 digits)
  gatewayGstins: Record<string, string>; // gateway -> GSTIN
  bankLedgerName: string;
  mdrExpenseLedger: string;
  salesClearingLedger: string;
  roundingVarianceLedger: string;
  cgstInputLedger: string;
  sgstInputLedger: string;
  igstInputLedger: string;
  tdsReceivableLedger: string;
  rollingReserveLedger: string;
  chargebackControlLedger: string;
  instantRefundFeeLedger: string;
  updatedBy?: string;
  updatedAt?: string;
}

export interface MdrRuleTier {
  id?: number;
  gateway: GatewayProvider | 'all';
  rail: PaymentRail;
  cardNetwork: CardNetwork;
  minAmountPaise: number;
  maxAmountPaise: number | null;
  mdrBps: number; // integer basis points (e.g. 180 = 1.80%)
  flatFeePaise: number; // flat fee in integer paise (e.g. 1500 = ₹15.00)
  feeMode: FeeMode; // 'bps' | 'flat' | 'max_flat_bps' | 'flat_plus_bps'
  feeBearer: FeeBearer; // 'MERCHANT' | 'CUSTOMER'
  effectiveFrom: string; // YYYY-MM-DD
  effectiveTo: string | null;
  isActive: boolean;
}

export interface MerchantOrderRecord {
  order_id: string;
  merchant_txn_id: string;
  gateway: GatewayProvider;
  payment_rail: PaymentRail;
  card_network: CardNetwork;
  gross_amount_paise: number;
  refund_amount_paise: number;
  expected_net_paise: number;
  txn_timestamp: string;
  order_status: string;
  clearing_status?: ClearingStatus;
  duplicate_count?: number;
}

export interface GatewaySettlementRecord {
  settlement_id: string;
  order_id: string;
  utr_number: string;
  gateway: GatewayProvider;
  payment_rail: PaymentRail;
  card_network: CardNetwork;
  entry_type: GatewayEntryType;
  gross_amount_paise: number;
  refund_amount_paise: number;
  mdr_fee_paise: number;
  gst_on_mdr_paise: number;
  tds_paise: number;
  reserve_paise: number;
  adjustment_paise: number; // signed paise for chargeback/reserve/instant-refund fee
  net_settled_paise: number;
  settlement_date: string;
  gateway_status: string;
  notes?: string;
  clearing_status?: ClearingStatus;
}

export interface BankStatementRecord {
  bank_txn_id: string;
  value_date: string;
  utr_number: string;
  credit_paise: number;
  debit_paise: number;
  narration: string;
  bank_account: string;
  source_format?: 'csv' | 'mt940' | 'camt053';
}

export interface AdjustmentLedgerItem {
  id: string;
  settlement_id: string;
  order_id: string;
  utr_number: string;
  gateway: GatewayProvider;
  adjustment_type: AdjustmentType;
  amount_paise: number; // signed: negative debit/hold, positive credit/release
  gst_paise: number;
  settlement_date: string;
  bank_confirmed: boolean;
  notes: string;
}

export interface MatchedLedgerItem {
  order_id: string;
  merchant_txn_id: string;
  settlement_id: string;
  utr_number: string;
  gateway: GatewayProvider;
  payment_rail: PaymentRail;
  card_network: CardNetwork;
  applied_mdr_bps: number;
  gross_amount_paise: number;
  refund_amount_paise: number;
  expected_mdr_paise: number;
  expected_gst_paise: number;
  actual_mdr_paise: number;
  actual_gst_paise: number;
  expected_net_paise: number;
  actual_net_settled_paise: number;
  variance_paise: number;
  bank_txn_id: string;
  bank_value_date: string;
  bank_utr_credit_paise: number;
  three_way_verified: boolean;
  txn_timestamp: string;
  settlement_date: string;
}

export interface GeminiTriageResult {
  severity: 'P0 - Critical' | 'P1 - High' | 'P2 - Medium' | 'P3 - Low';
  sla_hours: number;
  owner_team:
    | 'Payment Ops'
    | 'Backend Engineering'
    | 'Gateway Partner Support'
    | 'Finance & Accounting';
  root_cause_hypothesis: string;
  recommended_steps: string[];
  ops_ticket_title: string;
  ops_ticket_body: string;
  gateway_escalation_email: string;
  generated_at: string;
  model: string;
}

export interface ExceptionComment {
  id: number;
  order_id: string;
  author_email: string;
  author_role: UserRole;
  body: string;
  created_at: string;
}

export interface WriteoffApprovalItem {
  id: number;
  exception_id: number;
  batch_id: number;
  order_id: string;
  request_type: 'WRITEOFF' | 'HIGH_VALUE_RESOLUTION';
  target_status: WorkflowStatus;
  exposure_paise: number;
  requested_by_uid: string;
  requested_by_email: string;
  request_note: string;
  status: 'Pending' | 'Approved' | 'Rejected';
  reviewed_by_uid: string | null;
  reviewed_by_email: string | null;
  review_note: string | null;
  created_at: string;
  reviewed_at: string | null;
}

export interface ChargebackCaseItem {
  id: number;
  case_code: string;
  order_id: string;
  settlement_id: string;
  utr_number: string;
  gateway: GatewayProvider;
  arn: string;
  dispute_id: string;
  reason_code: string;
  amount_paise: number;
  representment_deadline: string;
  evidence_ref: string | null;
  case_status: 'OPEN' | 'EVIDENCE_SUBMITTED' | 'WON' | 'LOST' | 'ACCEPTED';
  assigned_to: string | null;
  notes: string;
  updated_at: string;
}

export interface IngestionJobItem {
  id: number;
  job_code: string;
  source_kind: 'merchant' | 'gateway' | 'bank';
  gateway: string;
  format: 'csv' | 'mt940' | 'camt053' | 'sftp_api';
  filename: string;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  total_rows: number;
  inserted_rows: number;
  skipped_rows: number;
  error_count: number;
  summary: string;
  created_by: string;
  created_at: string;
  completed_at: string | null;
}

export interface ExceptionItem {
  id: string;
  db_id?: number;
  order_id: string;
  utr_numbers: string[];
  gateway: GatewayProvider;
  payment_rail: PaymentRail;
  card_network: CardNetwork;
  exception_type: ExceptionType;
  exposure_side: ExposureSide;
  applied_mdr_bps: number;
  merchant_record: MerchantOrderRecord | null;
  gateway_records: GatewaySettlementRecord[];
  bank_records: BankStatementRecord[];
  expected_mdr_paise: number;
  expected_gst_paise: number;
  expected_net_paise: number;
  actual_mdr_paise: number;
  actual_gst_paise: number;
  actual_net_settled_paise: number;
  bank_credited_paise: number;
  fee_variance_paise: number;
  bank_variance_paise: number;
  financial_variance_paise: number;
  exposure_paise: number;
  pending_timing_paise: number;
  deterministic_reason: string;
  sla_severity: SlaSeverity;
  sla_hours: number;
  sla_deadline_at: string;
  detected_at?: string;
  workflow_status: WorkflowStatus;
  assigned_to?: string | null;
  linked_bank_utr?: string | null;
  resolution_note?: string | null;
  triage?: GeminiTriageResult | null;
  comments?: ExceptionComment[];
  updated_at?: string;
}

export interface CategoryBreakdown {
  type: ExceptionType;
  label: string;
  count: number;
  exposurePaise: number;
  pendingTimingPaise: number;
}

export interface RailSummary {
  rail: PaymentRail;
  orderCount: number;
  matchedCount: number;
  matchedPct: number;
  grossVolumePaise: number;
  feeVariancePaise: number;
  openExceptions: number;
}

export interface GatewaySummary {
  gateway: GatewayProvider;
  settlementCount: number;
  netSettledPaise: number;
  adjustmentsPaise: number;
  openExceptions: number;
}

export interface ReconSummary {
  totalMerchantOrders: number;
  capturedMerchantOrders: number;
  nonCapturedExcludedCount: number;
  totalGatewayRows: number;
  totalBankRows: number;
  totalMerchantGrossPaise: number;
  totalMerchantExpectedNetPaise: number;
  totalGatewayNetSettledPaise: number;
  totalAdjustmentsNetPaise: number;
  totalBankCreditedPaise: number;
  leg1VariancePaise: number;
  leg2BankVariancePaise: number;
  netFinancialVariancePaise: number;
  grossExposurePaise: number;
  receivableAtRiskPaise: number;
  unallocatedCashLiabilityPaise: number;
  rollingPendingBankCount: number;
  rollingPendingBankPaise: number;
  autoClosedCarryForwardCount: number;
  matchedCount: number;
  threeWayVerifiedCount: number;
  autoMatchRatePct: number;
  threeWayRatePct: number;
  totalExceptionsCount: number;
  openExceptionsCount: number;
  p0HighCount: number;
  byCategory: CategoryBreakdown[];
  byRail: RailSummary[];
  byGateway: GatewaySummary[];
}

export interface ReconResult {
  matched: MatchedLedgerItem[];
  exceptions: ExceptionItem[];
  adjustments: AdjustmentLedgerItem[];
  orderClearingUpdates: Array<{ orderId: string; clearingStatus: ClearingStatus }>;
  gatewayClearingUpdates: Array<{ settlementId: string; clearingStatus: ClearingStatus }>;
  summary: ReconSummary;
  cutoffIso: string;
}

export interface ColumnMappingProfile {
  id?: number;
  name: string;
  gatewayType: GatewayProvider;
  sourceKind: 'merchant' | 'gateway' | 'bank';
  columnMap: Record<string, string>;
  createdBy?: string;
  createdAt?: string;
}

export interface AuditLogEntry {
  id: number;
  batch_id: number | null;
  actor_email: string;
  actor_role: string;
  action: string;
  target: string;
  details: string;
  prev_hash?: string;
  entry_hash?: string;
  ip_address?: string | null;
  user_agent?: string | null;
  created_at: string;
}

export interface AuthUserProfile {
  id: number;
  uid: string;
  email: string;
  displayName: string;
  role: UserRole;
}

export interface InvitedUserItem {
  id: number;
  email: string;
  role: UserRole;
  invitedBy: string;
  revokedAt: string | null;
  createdAt: string;
}
