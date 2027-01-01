export type CurrencyCode = 'INR' | 'USD' | 'EUR' | 'GBP' | 'AED';

export type GatewayId =
  | 'razorpay'
  | 'cashfree'
  | 'payu'
  | 'billdesk'
  | 'paytm'
  | 'phonepe'
  | 'juspay'
  | 'pine_labs'
  | 'stripe'
  | 'razorpayx'
  | 'cashfree_payouts'
  | 'npci_switch'
  | 'shopify_oms';

export const GATEWAY_DISPLAY_NAMES: Record<GatewayId, string> = {
  razorpay: 'Razorpay',
  cashfree: 'Cashfree',
  payu: 'PayU',
  billdesk: 'BillDesk',
  paytm: 'Paytm',
  phonepe: 'PhonePe',
  juspay: 'Juspay',
  pine_labs: 'Pine Labs',
  stripe: 'Stripe',
  razorpayx: 'RazorpayX',
  cashfree_payouts: 'Cashfree Payouts',
  npci_switch: 'NPCI Switch',
  shopify_oms: 'Shopify OMS',
};

export function gatewayDisplayName(gw: string): string {
  return (GATEWAY_DISPLAY_NAMES as Record<string, string>)[gw] ?? gw;
}

export type PaymentRail =
  | 'UPI'
  | 'UPI_AUTOPAY'
  | 'RUPAY_DEBIT'
  | 'DEBIT_CARD'
  | 'CREDIT_CARD'
  | 'CORPORATE_CARD'
  | 'INTERNATIONAL_CARD'
  | 'NETBANKING'
  | 'WALLET'
  | 'EMI'
  | 'BNPL'
  | 'IMPS'
  | 'NEFT'
  | 'RTGS'
  | 'NACH'
  | 'COD'
  | 'UNKNOWN';

export type CardNetwork = 'VISA' | 'MASTERCARD' | 'RUPAY' | 'AMEX' | 'DINERS' | 'DISCOVER' | 'UNKNOWN';

export type CaptureTrack =
  | 'CREATED'
  | 'AUTHORIZED'
  | 'PARTIALLY_CAPTURED'
  | 'CAPTURED'
  | 'NON_CAPTURED_FAILED';

export type SettlementTrack =
  | 'UNSETTLED'
  | 'PG_SETTLED_UNVERIFIED'
  | 'FOUR_WAY_VERIFIED'
  | 'RESOLVED_CLOSED'
  | 'WRITTEN_OFF';

export type SettlementEntryKind =
  | 'PAYMENT'
  | 'REFUND'
  | 'CHARGEBACK_DEBIT'
  | 'CHARGEBACK_REVERSAL'
  | 'ADJUSTMENT'
  | 'RESERVE_HOLD'
  | 'RESERVE_RELEASE'
  | 'PAYOUT'
  | 'FEE_DEBIT';

export type BankDirection = 'CREDIT' | 'DEBIT';

export type Severity = 'P0_CRITICAL' | 'P1_HIGH' | 'P2_MEDIUM' | 'P3_LOW';

export type ExposureSide =
  | 'RECEIVABLE_AT_RISK'
  | 'UNALLOCATED_CASH_LIABILITY'
  | 'OPERATIONAL_ONLY';

export type ExceptionType =
  | 'MISSING_IN_PG'
  | 'MISSING_IN_BANK'
  | 'DELAYED_SETTLEMENT'
  | 'AMOUNT_MISMATCH'
  | 'BANK_AMOUNT_MISMATCH'
  | 'FEE_OVERCHARGE'
  | 'TAX_VARIANCE'
  | 'TDS_VARIANCE'
  | 'FX_RATE_VARIANCE'
  | 'DUPLICATE_DEBIT'
  | 'ORPHAN_PG_SETTLEMENT'
  | 'UNIDENTIFIED_BANK_CREDIT'
  | 'UNMATCHED_SWITCH_ATTEMPT'
  | 'SUGGESTED_MATCH'
  | 'NEGATIVE_CARRY_FORWARD_UNVERIFIED'
  | 'CHARGEBACK_WITHOUT_BANK_REVERSAL'
  | 'MANUAL_ALLOCATION_CEILING_EXCEEDED';

export type ColumnMaskRule = 'ALLOW' | 'REDACT' | 'MASK_TAIL4' | 'BLAKE3_TOKEN' | 'DROP_COLUMN';

export type QuotaDimension = 'REQUESTS' | 'ROWS_READ' | 'ROWS_INGESTED' | 'EXPORTS';

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface MerchantOrder {
  id: string;
  orgId: string;
  orderId: string;
  pgPaymentId: string | null;
  rrn: string | null;
  gateway: GatewayId;
  paymentRail: PaymentRail;
  cardNetwork: CardNetwork | null;
  currency: CurrencyCode;
  grossMinor: bigint;
  customerSurchargeMinor: bigint;
  orderDate: string; // YYYY-MM-DD
  customerRef: string | null;
  businessUnit: string | null;
  captureTrack: CaptureTrack;
  settlementTrack: SettlementTrack;
}

export interface SwitchAttempt {
  id: string;
  orgId: string;
  attemptId: string;
  orderId: string;
  routedGateway: GatewayId;
  pgPaymentId: string | null;
  rrn: string | null;
  paymentRail: PaymentRail;
  cardNetwork: CardNetwork | null;
  currency: CurrencyCode;
  amountMinor: bigint;
  status: CaptureTrack;
  responseCode: string | null;
}

export interface GatewaySettlement {
  id: string;
  orgId: string;
  gateway: GatewayId;
  orderId: string | null;
  pgPaymentId: string | null;
  pgSettlementId: string | null;
  rrn: string | null;
  utrNumber: string | null;
  entryKind: SettlementEntryKind;
  paymentRail: PaymentRail;
  cardNetwork: CardNetwork | null;
  currency: CurrencyCode;
  grossMinor: bigint;
  feeMinor: bigint;
  taxMinor: bigint;
  tdsMinor: bigint;
  netMinor: bigint;
  settledDate: string; // YYYY-MM-DD
  isCarryForwardNegative: boolean;
}

export interface BankStatement {
  id: string;
  orgId: string;
  bankName: string;
  bankAccount: string;
  utrNumber: string | null;
  direction: BankDirection;
  currency: CurrencyCode;
  signedMinor: bigint;
  valueDate: string; // YYYY-MM-DD
  narration: string;
}

export interface ReconException {
  id: string;
  orgId: string;
  exceptionType: ExceptionType;
  severity: Severity;
  exposureSide: ExposureSide;
  gateway: GatewayId | null;
  orderId: string | null;
  pgPaymentId: string | null;
  utrNumber: string | null;
  currency: CurrencyCode;
  expectedMinor: bigint;
  actualMinor: bigint;
  varianceMinor: bigint;
  summary: string;
  details: Record<string, string>;
  detectedAt: string;
}

export interface DiagnosticReport {
  rootCauseCode: string;
  priorityRank: number;
  probableCause: string;
  recommendedAction: string;
  gatewayTicketDraft: string;
}

export interface SuggestedMatchCandidate {
  id: string;
  orgId: string;
  orderId: string;
  pgEntryId: string;
  gateway: GatewayId;
  currency: CurrencyCode;
  orderAmountMinor: bigint;
  pgAmountMinor: bigint;
  dateDiffDays: number;
  confidenceScore: number;
  rationale: string;
}

export interface CategoryBlockerPolicy {
  categoryId: string;
  orgId: string;
  name: string;
  description: string;
  allowedGateways: GatewayId[];
  allowedBusinessUnits: string[];
  maxLookbackDays: number | null;
  maxRowAmountMinor: bigint | null;
  columnMasks: Record<string, ColumnMaskRule>;
  allowRawDiskExport: boolean;
  allowScriptAdmin: boolean;
  allowMakerCheckerApprove: boolean;
}

export interface ApiKeyRow {
  keyId: string;
  label: string;
  category: string;
  status: 'ACTIVE' | 'FROZEN' | 'REVOKED';
  requestsUsed: number;
  requestsLimit: number;
  rowsReadUsed: number;
  rowsReadLimit: number;
  rowsIngestedUsed: number;
  rowsIngestedLimit: number;
  exportsUsed: number;
  exportsLimit: number;
}

export interface MakerCheckerRequest {
  requestId: string;
  orgId: string;
  actionKind: 'QUOTA_REFILL' | 'CONFIRM_SUGGESTED_MATCH' | 'EXPORT_ACCESS';
  apiKeyId?: string;
  requestedQuotaDimension?: QuotaDimension;
  requestedRefillAmount?: number;
  candidateId?: string;
  orderId?: string;
  pgEntryId?: string;
  makerActorId: string;
  makerReason: string;
  status: ApprovalStatus;
  checkerActorId: string | null;
  checkerNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export function normalizeUtr(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (cleaned.length < 6) return null;
  if (
    ['NULL', 'NONE', 'PENDING', 'UNKNOWN', 'NOTAVAILABLE', 'UNDEFINED', 'TESTUTR'].includes(cleaned)
  ) {
    return null;
  }
  if (/^0+$/.test(cleaned)) return null;
  return cleaned;
}
