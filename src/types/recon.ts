export type PaymentRail = 'UPI' | 'Credit Card' | 'Debit Card' | 'NetBanking';

export const PAYMENT_RAILS: PaymentRail[] = [
  'UPI',
  'Credit Card',
  'Debit Card',
  'NetBanking',
];

export type ExceptionCategory =
  | 'MISSING_IN_GATEWAY'
  | 'ORPHAN_IN_GATEWAY'
  | 'DUPLICATE_DEBIT'
  | 'AMOUNT_MISMATCH'
  | 'FEE_OR_GST_VARIANCE'
  | 'TIMING_CUTOFF_DELAY';

export const EXCEPTION_CATEGORIES: ExceptionCategory[] = [
  'MISSING_IN_GATEWAY',
  'ORPHAN_IN_GATEWAY',
  'DUPLICATE_DEBIT',
  'AMOUNT_MISMATCH',
  'FEE_OR_GST_VARIANCE',
  'TIMING_CUTOFF_DELAY',
];

export const EXCEPTION_CATEGORY_LABELS: Record<ExceptionCategory, string> = {
  MISSING_IN_GATEWAY: 'Missing in Gateway',
  ORPHAN_IN_GATEWAY: 'Orphan in Gateway',
  DUPLICATE_DEBIT: 'Duplicate Debit',
  AMOUNT_MISMATCH: 'Amount Mismatch',
  FEE_OR_GST_VARIANCE: 'Fee / GST Variance',
  TIMING_CUTOFF_DELAY: 'Timing Cutoff Delay',
};

export type WorkflowStatus =
  | 'Open'
  | 'Investigating'
  | 'Escalated'
  | 'Resolved'
  | 'Written Off';

export const WORKFLOW_STATUSES: WorkflowStatus[] = [
  'Open',
  'Investigating',
  'Escalated',
  'Resolved',
  'Written Off',
];

export interface MerchantLedgerRow {
  order_id: string;
  merchant_txn_id: string;
  payment_rail: PaymentRail;
  gross_amount_paise: number;
  refund_amount_paise: number;
  expected_net_paise: number;
  txn_timestamp: string;
  order_status: string;
}

export interface GatewaySettlementRow {
  settlement_id: string;
  order_id: string;
  utr_number: string;
  payment_rail: PaymentRail;
  gross_amount_paise: number;
  refund_amount_paise: number;
  mdr_fee_paise: number;
  gst_on_mdr_paise: number;
  net_settled_paise: number;
  settlement_date: string;
  gateway_status: string;
}

export interface ReconRules {
  mdrRatesPct: Record<PaymentRail, number>;
  gstOnMdrPct: number;
  roundingTolerancePaise: number;
  slaCutoffHours: number;
}

export const DEFAULT_RECON_RULES: ReconRules = {
  mdrRatesPct: {
    UPI: 0.0,
    'Debit Card': 0.9,
    'Credit Card': 1.8,
    NetBanking: 1.5,
  },
  gstOnMdrPct: 18.0,
  roundingTolerancePaise: 5, // ₹0.05
  slaCutoffHours: 24,
};

export interface ExpectedFeeCalc {
  contractedMdrPct: number;
  expectedMdrPaise: number;
  expectedGstPaise: number;
  expectedNetPaise: number;
}

export interface ReconException {
  id: string;
  orderId: string;
  category: ExceptionCategory;
  paymentRail: PaymentRail;
  merchantRow: MerchantLedgerRow | null;
  gatewayRows: GatewaySettlementRow[];
  expectedCalc: ExpectedFeeCalc | null;
  /** Signed net financial variance in paise (gateway settled - expected net; 0 for timing cutoff monitor) */
  financialVariancePaise: number;
  /** Absolute financial exposure in paise (0 for timing cutoff monitor) */
  exposurePaise: number;
  /** Pending settlement amount for TIMING_CUTOFF_DELAY rows */
  pendingSettlementPaise: number;
  /** Specific MDR fee variance in paise (actual - expected) */
  mdrVariancePaise: number;
  /** Specific GST variance in paise (actual - expected) */
  gstVariancePaise: number;
  /** Gross amount diff in paise (gateway - merchant) */
  grossDiffPaise: number;
  /** Refund amount diff in paise (gateway - merchant) */
  refundDiffPaise: number;
  /** Deterministic human-readable reason computed by reconEngine */
  deterministicReason: string;
  txnTimestamp: string;
  ageHours: number | null;
}

export interface MatchedRecord {
  orderId: string;
  merchantRow: MerchantLedgerRow;
  gatewayRow: GatewaySettlementRow;
  expectedCalc: ExpectedFeeCalc;
  netVariancePaise: number;
}

export interface CategorySummary {
  category: ExceptionCategory;
  label: string;
  count: number;
  exposurePaise: number;
  pendingPaise: number;
}

export interface RailSummary {
  rail: PaymentRail;
  merchantCount: number;
  matchedCount: number;
  matchedPct: number;
  volumePaise: number;
  settledPaise: number;
  feeVariancePaise: number;
  openExceptionsCount: number;
}

export interface ReconResult {
  matched: MatchedRecord[];
  exceptions: ReconException[];
  referenceTimestamp: string;
  summary: {
    totalMerchantOrders: number;
    totalGatewayRows: number;
    totalMerchantVolumePaise: number;
    totalExpectedNetPaise: number;
    totalGatewaySettledPaise: number;
    netFinancialVariancePaise: number;
    totalFinancialExposurePaise: number;
    autoMatchRatePct: number;
    matchedCount: number;
    totalExceptionsCount: number;
  };
  categoryBreakdown: CategorySummary[];
  railSummary: RailSummary[];
}

export type TriageSeverity =
  | 'P0 - Critical'
  | 'P1 - High'
  | 'P2 - Medium'
  | 'P3 - Low';

export type TriageOwnerTeam =
  | 'Payment Ops'
  | 'Backend Engineering'
  | 'Gateway Partner Support'
  | 'Finance & Accounting';

export interface AiTriageResult {
  severity: TriageSeverity;
  sla_hours: number;
  owner_team: TriageOwnerTeam;
  root_cause_hypothesis: string;
  recommended_steps: string[];
  ops_ticket_title: string;
  ops_ticket_body: string;
  gateway_escalation_email: string;
  generated_at: string;
  model: string;
}

export interface ExceptionWorkflowState {
  status: WorkflowStatus;
  resolutionNote: string;
  updatedAt: string;
  updatedBy: string;
}

export type AuditActionType =
  | 'DATASET_LOADED'
  | 'RECON_EXECUTED'
  | 'RULE_UPDATED'
  | 'AI_TRIAGE_RUN'
  | 'STATUS_TRANSITION'
  | 'EXPORT_DOWNLOADED';

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  actor: string;
  actionType: AuditActionType;
  summary: string;
  details: string;
  orderId?: string;
}

export type NavView =
  | 'overview'
  | 'ingestion'
  | 'queue'
  | 'ledger'
  | 'audit';
