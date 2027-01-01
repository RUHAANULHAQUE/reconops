export type RoleMode = 'admin' | 'engineer';
export type NavTab = 'overview' | 'recon' | 'sql' | 'governance' | 'audit';

export interface ActivePolicyDto {
  categoryId: string;
  orgId: string;
  name: string;
  description: string;
  allowedGateways: string[];
  allowedBusinessUnits: string[];
  maxLookbackDays: number | null;
  maxRowAmountMinor: string | null;
  columnMasks: Record<string, string>;
  allowRawDiskExport: boolean;
  allowScriptAdmin: boolean;
  allowMakerCheckerApprove: boolean;
}

export interface CheckpointDto {
  checkpointId: string;
  orgId: string;
  cutoffDate: string;
  currency: string;
  totalOrders: number;
  fourWayVerifiedOrders: number;
  switchAttemptsChecked: number;
  pgEntriesChecked: number;
  bankLinesChecked: number;
  openExceptions: number;
  suggestedMatchesPending: number;
  receivableAtRiskMinor: string;
  receivableAtRiskDisplay: string;
  unallocatedCashLiabilityMinor: string;
  unallocatedCashLiabilityDisplay: string;
}

export interface TriageDto {
  rootCauseCode: string;
  priorityRank: number;
  probableCause: string;
  recommendedAction: string;
  gatewayTicketDraft: string;
}

export interface ExceptionDto {
  id: string;
  exceptionType: string;
  severity: 'P0_CRITICAL' | 'P1_HIGH' | 'P2_MEDIUM' | 'P3_LOW';
  exposureSide: 'RECEIVABLE_AT_RISK' | 'UNALLOCATED_CASH_LIABILITY' | 'OPERATIONAL_ONLY';
  gateway: string | null;
  orderId: string | null;
  pgPaymentId: string | null;
  utrNumber: string | null;
  expectedDisplay: string;
  actualDisplay: string;
  varianceDisplay: string;
  summary: string;
  triage: TriageDto;
}

export interface SuggestedMatchDto {
  id: string;
  orderId: string;
  pgEntryId: string;
  gateway: string;
  orderAmountDisplay: string;
  pgAmountDisplay: string;
  dateDiffDays: number;
  confidenceScore: number;
  rationale: string;
}

export interface UtrStateDto {
  key: string;
  gateway: string;
  utrNumber: string;
  firstSeenDate: string;
  expectedPgNetDisplay: string;
  confirmedBankDisplay: string;
  appliedPgEntryIds: string[];
  appliedBankEntryIds: string[];
  hasNegativeCarryForward: boolean;
  bankVerified: boolean;
}

export interface JournalLineDto {
  accountCode: string;
  accountName: string;
  debitMinor: string;
  debitDisplay: string;
  creditMinor: string;
  creditDisplay: string;
  narration: string;
}

export interface ErpVoucherDto {
  voucherId: string;
  gateway: string;
  voucherDate: string;
  currency: string;
  entryCount: number;
  intraStateGst: boolean;
  lines: JournalLineDto[];
  totalDebitDisplay: string;
  totalCreditDisplay: string;
  isBalanced: boolean;
}

export interface MaskedSettlementDto {
  id: string;
  gateway: string;
  order_id: string | null;
  entry_kind: string;
  payment_rail: string;
  net_minor: number;
  net_display: string;
  utr_number: string | null;
  settled_date: string;
}

export interface ApiKeyDto {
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

export interface GovernanceRequestDto {
  requestId: string;
  actionKind: string;
  apiKeyId?: string;
  requestedQuotaDimension?: string;
  requestedRefillAmount?: number;
  orderId?: string;
  pgEntryId?: string;
  makerActorId: string;
  makerReason: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  checkerActorId: string | null;
  checkerNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface AuditRecordDto {
  id: number;
  action: string;
  actorId: string;
  entityId: string;
  createdAtUtc: string;
  prevHash: string;
  entryHash: string;
  entryJcs: string;
}

export interface MerkleCheckpointDto {
  checkpointSeq: number;
  treeSize: number;
  prevRootHex: string;
  merkleRootHex: string;
  signatureHex: string;
  signedAtUtc: string;
  verified: boolean;
}

export interface WorkspaceSnapshot {
  orgId: string;
  orgSlug: string;
  asOfDate: string;
  role: RoleMode;
  activePolicy: ActivePolicyDto;
  checkpoint: CheckpointDto;
  exceptions: ExceptionDto[];
  suggestedMatches: SuggestedMatchDto[];
  utrStates: UtrStateDto[];
  erpVouchers: ErpVoucherDto[];
  blockerPreview: {
    totalRows: number;
    visibleCount: number;
    rows: MaskedSettlementDto[];
  };
  apiKeys: ApiKeyDto[];
  makerCheckerQueue: GovernanceRequestDto[];
  encryptedScript: {
    scriptId: string;
    slug: string;
    scriptKind: string;
    keyVersion: number;
    scriptRevision: number;
    nonceHex: string;
    plaintextDigestHex: string;
    updatedBy: string;
    source: string | null;
    summary: string;
  };
  audit: {
    verification: {
      chainValid: boolean;
      checkedRecords: number;
      reason: string | null;
      tipHash: string;
      verifiedCheckpoints: number;
      publicKeyFingerprint: string;
    };
    records: AuditRecordDto[];
    merkleCheckpoints: MerkleCheckpointDto[];
  };
}

export interface OlapResultDto {
  columns: string[];
  rows: Record<string, string | number | null>[];
  referencedTables: string[];
  postRlsRowsScanned: number;
  rowsReturned: number;
  quotaRowsReadCost: number;
  policyApplied: string;
}

export const GATEWAY_LABELS: Record<string, string> = {
  razorpay: 'Razorpay',
  cashfree: 'Cashfree',
  payu: 'PayU',
  billdesk: 'BillDesk',
  paytm: 'Paytm',
  phonepe: 'PhonePe',
  juspay: 'Juspay',
  stripe: 'Stripe',
};

export function formatGateway(gw: string | null | undefined): string {
  if (!gw) return '—';
  return GATEWAY_LABELS[gw] ?? gw;
}
