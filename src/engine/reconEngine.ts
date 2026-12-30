import type {
  AdjustmentLedgerItem,
  AdjustmentType,
  BankStatementRecord,
  CardNetwork,
  CategoryBreakdown,
  ClearingStatus,
  ExceptionItem,
  ExceptionType,
  ExposureSide,
  GatewayProvider,
  GatewaySettlementRecord,
  GatewaySummary,
  MatchedLedgerItem,
  MdrRuleTier,
  MerchantOrderRecord,
  PaymentRail,
  PolicySettings,
  RailSummary,
  ReconResult,
  ReconSummary,
  SlaSeverity,
} from '../types/recon.ts';
import { formatINR, formatSignedINR } from '../utils/formatters.ts';

export const DEFAULT_POLICY_SETTINGS: PolicySettings = {
  gstRateBps: 1800, // 18.00%
  tolerancePaise: 5, // ₹0.05
  slaCutoffHours: 24,
  writeoffThresholdPaise: 500000, // ₹5,000.00
  tdsRateBps: 10, // 0.10% Section 194-O statutory effective Oct 1, 2024 (Audit Item #11)
  reserveCapBps: 200, // 2.00% rolling reserve cap
  bankSettlementGraceDays: 2, // T+2 business days for NEFT/RTGS Leg-2 across weekends/bank holidays
};

/**
 * Audit Item #9: All default MDR rules seeded from 2024-01-01 (no 2025/2026 seed-date gap)
 * with explicit gateway ('all'), flatFeePaise, feeMode, and feeBearer dimensions.
 */
export const DEFAULT_MDR_RULES: MdrRuleTier[] = [
  {
    id: 1,
    gateway: 'all',
    rail: 'UPI',
    cardNetwork: 'standard',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 0,
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 2,
    gateway: 'all',
    rail: 'Debit Card',
    cardNetwork: 'rupay_debit',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 0,
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 3,
    gateway: 'all',
    rail: 'Debit Card',
    cardNetwork: 'visa_mc_domestic',
    minAmountPaise: 0,
    maxAmountPaise: 200000, // <= ₹2,000
    mdrBps: 40, // 0.40%
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 4,
    gateway: 'all',
    rail: 'Debit Card',
    cardNetwork: 'visa_mc_domestic',
    minAmountPaise: 200001, // > ₹2,000
    maxAmountPaise: null,
    mdrBps: 90, // 0.90%
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 5,
    gateway: 'all',
    rail: 'Debit Card',
    cardNetwork: 'standard',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 90,
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 6,
    gateway: 'all',
    rail: 'Credit Card',
    cardNetwork: 'rupay_credit',
    minAmountPaise: 0,
    maxAmountPaise: 200000, // <= ₹2,000 UPI-on-RuPay small ticket
    mdrBps: 0,
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 7,
    gateway: 'all',
    rail: 'Credit Card',
    cardNetwork: 'rupay_credit',
    minAmountPaise: 200001,
    maxAmountPaise: null,
    mdrBps: 175, // 1.75%
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 8,
    gateway: 'all',
    rail: 'Credit Card',
    cardNetwork: 'visa_mc_domestic',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 180, // 1.80%
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 9,
    gateway: 'all',
    rail: 'Credit Card',
    cardNetwork: 'corporate',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 250, // 2.50%
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 10,
    gateway: 'all',
    rail: 'Credit Card',
    cardNetwork: 'international',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 320, // 3.20%
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 11,
    gateway: 'all',
    rail: 'Credit Card',
    cardNetwork: 'emi',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 210, // 2.10%
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 12,
    gateway: 'all',
    rail: 'Credit Card',
    cardNetwork: 'standard',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 180,
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 13,
    gateway: 'all',
    rail: 'NetBanking',
    cardNetwork: 'standard',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 150, // 1.50%
    flatFeePaise: 0,
    feeMode: 'bps',
    feeBearer: 'MERCHANT',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    isActive: true,
  },
];

export const EXCEPTION_LABELS: Record<ExceptionType, string> = {
  MISSING_IN_GATEWAY: 'Missing in Gateway',
  ORPHAN_IN_GATEWAY: 'Orphan in Gateway',
  DUPLICATE_DEBIT: 'Duplicate Debit',
  DUPLICATE_MERCHANT_ORDER: 'Duplicate Merchant Order',
  UNCAPTURED_SETTLED: 'Uncaptured Order Settled',
  AMOUNT_MISMATCH: 'Amount Mismatch',
  REFUND_MISMATCH: 'Refund Mismatch',
  FEE_OR_GST_VARIANCE: 'Fee / GST Variance',
  TIMING_CUTOFF_DELAY: 'Timing Cutoff Delay',
  BANK_CREDIT_MISSING: 'Bank Credit Missing',
  BANK_AMOUNT_MISMATCH: 'Bank Amount Mismatch',
  UNMATCHED_BANK_CREDIT: 'Unmatched Bank Credit',
  CHARGEBACK_DISPUTE: 'Chargeback Dispute',
  RESERVE_OR_TDS_VARIANCE: 'Reserve / TDS Variance',
};

const ALL_EXCEPTION_TYPES: ExceptionType[] = [
  'MISSING_IN_GATEWAY',
  'ORPHAN_IN_GATEWAY',
  'DUPLICATE_DEBIT',
  'DUPLICATE_MERCHANT_ORDER',
  'UNCAPTURED_SETTLED',
  'AMOUNT_MISMATCH',
  'REFUND_MISMATCH',
  'FEE_OR_GST_VARIANCE',
  'TIMING_CUTOFF_DELAY',
  'BANK_CREDIT_MISSING',
  'BANK_AMOUNT_MISMATCH',
  'UNMATCHED_BANK_CREDIT',
  'CHARGEBACK_DISPUTE',
  'RESERVE_OR_TDS_VARIANCE',
];

const ALL_RAILS: PaymentRail[] = ['UPI', 'Credit Card', 'Debit Card', 'NetBanking'];
const ALL_GATEWAYS: GatewayProvider[] = ['razorpay', 'cashfree', 'payu', 'billdesk', 'paytm', 'custom'];

/**
 * Audit Item #7: Only captured/settled/refunded statuses enter active settlement clearing.
 */
const CAPTURED_ORDER_STATUSES = new Set([
  'CAPTURED',
  'PAID',
  'SETTLED',
  'SUCCESS',
  'PARTIAL_REFUND',
  'REFUNDED',
  'COMPLETED',
]);

export function isCapturedOrderStatus(status: string): boolean {
  const s = (status ?? '').trim().toUpperCase();
  if (!s) return true;
  return CAPTURED_ORDER_STATUSES.has(s);
}

// Major Indian national bank holidays (RBI RTGS/NEFT closed)
const INDIAN_BANK_HOLIDAYS = new Set([
  '2025-01-26',
  '2025-08-15',
  '2025-10-02',
  '2025-12-25',
  '2026-01-26',
  '2026-08-15',
  '2026-10-02',
  '2026-12-25',
]);

/**
 * Audit Item #1: Counts Indian banking business days between settlementDate (YYYY-MM-DD) and cutoffDate (YYYY-MM-DD).
 * Skips Saturdays, Sundays, and national RBI holidays so Friday -> Monday NEFT/RTGS settlements
 * are not misclassified as P0 BANK_CREDIT_MISSING over weekends!
 */
export function countIndianBusinessDaysBetween(startDateIso: string, endDateIso: string): number {
  const startKey = extractDateKey(startDateIso);
  const endKey = extractDateKey(endDateIso);
  const start = new Date(`${startKey}T00:00:00Z`);
  const end = new Date(`${endKey}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    return 0;
  }

  let businessDays = 0;
  const cursor = new Date(start.getTime());
  while (cursor < end) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const day = cursor.getUTCDay();
    const iso = cursor.toISOString().slice(0, 10);
    if (day !== 0 && day !== 6 && !INDIAN_BANK_HOLIDAYS.has(iso)) {
      businessDays++;
    }
  }
  return businessDays;
}

function extractDateKey(isoOrDate: string): string {
  if (!isoOrDate) return '2026-12-29';
  const match = isoOrDate.match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : '2026-12-29';
}

/**
 * Audit Item #9: Deterministically resolves the applicable MDR rule supporting:
 * - gateway specificity (exact gateway beats 'all')
 * - cardNetwork specificity (exact network beats 'standard')
 * - amount slab & effective date range
 */
export function resolveMdrRule(
  rail: PaymentRail,
  cardNetwork: CardNetwork,
  grossAmountPaise: number,
  txnTimestampIso: string,
  rules: MdrRuleTier[],
  gateway: GatewayProvider | 'all' = 'all',
): MdrRuleTier | null {
  const dateKey = extractDateKey(txnTimestampIso);
  const candidates = rules.filter((r) => {
    if (!r.isActive || r.rail !== rail) return false;
    const ruleGw = r.gateway || 'all';
    if (ruleGw !== 'all' && ruleGw !== gateway) return false;
    if (dateKey < r.effectiveFrom) return false;
    if (r.effectiveTo && dateKey > r.effectiveTo) return false;
    if (grossAmountPaise < r.minAmountPaise) return false;
    if (r.maxAmountPaise !== null && grossAmountPaise > r.maxAmountPaise) return false;
    return true;
  });

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aGwScore = (a.gateway || 'all') === gateway && gateway !== 'all' ? 2 : 1;
    const bGwScore = (b.gateway || 'all') === gateway && gateway !== 'all' ? 2 : 1;
    if (bGwScore !== aGwScore) return bGwScore - aGwScore;

    const aNetScore = a.cardNetwork === cardNetwork ? 2 : a.cardNetwork === 'standard' ? 1 : 0;
    const bNetScore = b.cardNetwork === cardNetwork ? 2 : b.cardNetwork === 'standard' ? 1 : 0;
    if (bNetScore !== aNetScore) return bNetScore - aNetScore;

    return b.effectiveFrom.localeCompare(a.effectiveFrom);
  });

  return candidates[0];
}

export function resolveMdrBps(
  rail: PaymentRail,
  cardNetwork: CardNetwork,
  grossAmountPaise: number,
  txnTimestampIso: string,
  rules: MdrRuleTier[],
  gateway: GatewayProvider | 'all' = 'all',
): number {
  return resolveMdrRule(rail, cardNetwork, grossAmountPaise, txnTimestampIso, rules, gateway)?.mdrBps ?? 0;
}

/**
 * Audit Item #9: Pure integer-paise calculation for expected MDR (bps, flat ₹, max(flat, bps),
 * flat+bps, and merchant vs customer convenience surcharge) + GST on MDR.
 */
export function calculateExpectedFeesPaise(
  grossAmountPaise: number,
  rail: PaymentRail,
  cardNetwork: CardNetwork,
  txnTimestampIso: string,
  rules: MdrRuleTier[],
  gstRateBps: number,
  gateway: GatewayProvider | 'all' = 'all',
): { mdrBps: number; mdrPaise: number; gstPaise: number; feeBearer: 'MERCHANT' | 'CUSTOMER' } {
  const rule = resolveMdrRule(rail, cardNetwork, grossAmountPaise, txnTimestampIso, rules, gateway);
  if (!rule) {
    return { mdrBps: 0, mdrPaise: 0, gstPaise: 0, feeBearer: 'MERCHANT' };
  }

  const feeBearer = rule.feeBearer ?? 'MERCHANT';
  if (feeBearer === 'CUSTOMER') {
    // Customer paid convenience surcharge on top; zero merchant fee deduction expected
    return { mdrBps: rule.mdrBps, mdrPaise: 0, gstPaise: 0, feeBearer: 'CUSTOMER' };
  }

  const bpsFee = Math.round((grossAmountPaise * rule.mdrBps) / 10000);
  const flatFee = rule.flatFeePaise ?? 0;
  let mdrPaise = bpsFee;

  switch (rule.feeMode ?? 'bps') {
    case 'flat':
      mdrPaise = flatFee;
      break;
    case 'max_flat_bps':
      mdrPaise = Math.max(flatFee, bpsFee);
      break;
    case 'flat_plus_bps':
      mdrPaise = flatFee + bpsFee;
      break;
    case 'bps':
    default:
      mdrPaise = bpsFee;
      break;
  }

  const gstPaise = Math.round((mdrPaise * gstRateBps) / 10000);
  return { mdrBps: rule.mdrBps, mdrPaise, gstPaise, feeBearer };
}

/**
 * Audit Item #12: Zero fake demo ageOffsetHours!
 * SLA deadline is strictly computed from the real event/detection anchor timestamp (`anchorMs + slaHours`).
 */
export function calculateSlaAssignment(
  exceptionType: ExceptionType,
  exposurePaise: number,
  anchorMs: number,
): { severity: SlaSeverity; slaHours: number; deadlineIso: string } {
  let severity: SlaSeverity = 'P2';
  let slaHours = 24;

  if (
    exceptionType === 'DUPLICATE_DEBIT' ||
    exceptionType === 'BANK_CREDIT_MISSING' ||
    exposurePaise >= 5000000 // >= ₹50,000
  ) {
    severity = 'P0';
    slaHours = 4;
  } else if (
    exceptionType === 'MISSING_IN_GATEWAY' ||
    exceptionType === 'ORPHAN_IN_GATEWAY' ||
    exceptionType === 'BANK_AMOUNT_MISMATCH' ||
    exceptionType === 'CHARGEBACK_DISPUTE' ||
    exceptionType === 'DUPLICATE_MERCHANT_ORDER' ||
    exceptionType === 'UNCAPTURED_SETTLED' ||
    exposurePaise >= 1000000 // >= ₹10,000
  ) {
    severity = 'P1';
    slaHours = 8;
  } else if (exceptionType === 'TIMING_CUTOFF_DELAY') {
    severity = 'P3';
    slaHours = 48;
  } else {
    severity = 'P2';
    slaHours = 24;
  }

  const safeAnchor = Number.isFinite(anchorMs) ? anchorMs : Date.now();
  const deadlineMs = safeAnchor + slaHours * 3600 * 1000;
  return {
    severity,
    slaHours,
    deadlineIso: new Date(deadlineMs).toISOString(),
  };
}

function classifyExposureSide(type: ExceptionType, financialVariancePaise: number): ExposureSide {
  if (type === 'TIMING_CUTOFF_DELAY') return 'TIMING_ONLY';
  if (
    type === 'ORPHAN_IN_GATEWAY' ||
    type === 'DUPLICATE_DEBIT' ||
    type === 'UNMATCHED_BANK_CREDIT' ||
    type === 'UNCAPTURED_SETTLED'
  ) {
    return 'UNALLOCATED_CASH_LIABILITY';
  }
  if (type === 'BANK_AMOUNT_MISMATCH' || type === 'AMOUNT_MISMATCH' || type === 'REFUND_MISMATCH') {
    return financialVariancePaise > 0 ? 'UNALLOCATED_CASH_LIABILITY' : 'RECEIVABLE_AT_RISK';
  }
  return 'RECEIVABLE_AT_RISK';
}

function resolveAnchorTimestampMs(isoOrDate: string | undefined, fallbackMs: number): number {
  if (!isoOrDate) return fallbackMs;
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(isoOrDate)
    ? new Date(`${isoOrDate}T18:00:00+05:30`).getTime()
    : new Date(isoOrDate).getTime();
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

/**
 * Audit Item #13: Live KPI recomputation helper used both after reconciliation and after any
 * exception status/write-off mutation so grossExposurePaise, receivableAtRiskPaise, and
 * unallocatedCashLiabilityPaise are NEVER stale or frozen.
 */
export function recomputeSummaryForExceptions(
  baseSummary: ReconSummary,
  exceptions: ExceptionItem[],
): ReconSummary {
  const openExceptions = exceptions.filter(
    (e) => e.workflow_status !== 'Resolved' && e.workflow_status !== 'Written Off',
  );

  let receivableAtRiskPaise = 0;
  let unallocatedCashLiabilityPaise = 0;
  let netFinancialVariancePaise = 0;

  for (const e of openExceptions) {
    netFinancialVariancePaise += e.financial_variance_paise;
    if (e.exposure_side === 'UNALLOCATED_CASH_LIABILITY') {
      unallocatedCashLiabilityPaise += e.exposure_paise;
    } else if (e.exposure_side === 'RECEIVABLE_AT_RISK') {
      receivableAtRiskPaise += e.exposure_paise;
    }
  }

  const grossExposurePaise = receivableAtRiskPaise + unallocatedCashLiabilityPaise;
  const p0HighCount = openExceptions.filter(
    (e) => e.sla_severity === 'P0' || e.sla_severity === 'P1',
  ).length;

  const byCategory: CategoryBreakdown[] = ALL_EXCEPTION_TYPES.map((type) => {
    const items = openExceptions.filter((e) => e.exception_type === type);
    return {
      type,
      label: EXCEPTION_LABELS[type],
      count: items.length,
      exposurePaise: items.reduce((s, e) => s + e.exposure_paise, 0),
      pendingTimingPaise: items.reduce((s, e) => s + e.pending_timing_paise, 0),
    };
  });

  const byRail = baseSummary.byRail.map((r) => {
    const rOpen = openExceptions.filter((e) => e.payment_rail === r.rail);
    return {
      ...r,
      feeVariancePaise: rOpen.reduce((s, e) => s + e.fee_variance_paise, 0),
      openExceptions: rOpen.length,
    };
  });

  const byGateway = baseSummary.byGateway.map((g) => {
    const gOpen = openExceptions.filter((e) => e.gateway === g.gateway);
    return {
      ...g,
      openExceptions: gOpen.length,
    };
  });

  return {
    ...baseSummary,
    netFinancialVariancePaise,
    grossExposurePaise,
    receivableAtRiskPaise,
    unallocatedCashLiabilityPaise,
    totalExceptionsCount: exceptions.length,
    openExceptionsCount: openExceptions.length,
    p0HighCount,
    byCategory,
    byRail,
    byGateway,
  };
}

/**
 * Pure deterministic Rolling T+N 3-Way Reconciliation Engine:
 *   - Leg 1: Captured Merchant Orders <-> Gateway SALE & first-class REFUND rows (tiered gateway/flat/surcharge MDR + GST)
 *   - Leg 1b: Non-sale Gateway Adjustments (Chargebacks, Reserves, Instant Refund Fees, Section 194-O 0.10% TDS)
 *   - Leg 2: Gateway UTR Payout Totals <-> Bank Statement UTR Credits (blank UTR detection, T+N business-day grace window, full-UTR short-credit quarantine)
 */
export function runThreeWayReconciliation(
  merchantRows: MerchantOrderRecord[],
  gatewayRows: GatewaySettlementRecord[],
  bankRows: BankStatementRecord[],
  rules: MdrRuleTier[] = DEFAULT_MDR_RULES,
  policy: PolicySettings = DEFAULT_POLICY_SETTINGS,
  cutoffIso: string = '2026-12-30T09:00:00+05:30',
  nowMs: number = Date.now(),
): ReconResult {
  const cutoffMs = new Date(cutoffIso).getTime();
  const safeCutoffMs = Number.isFinite(cutoffMs) ? cutoffMs : nowMs;
  const tolerance = policy.tolerancePaise;
  const tdsRateBps = policy.tdsRateBps ?? 10;
  const reserveCapBps = policy.reserveCapBps ?? 200;
  const bankGraceDays = policy.bankSettlementGraceDays ?? 2;

  // Partition Gateway rows into SALE, first-class REFUND (Audit #5), and Adjustments
  const saleGatewayRows = gatewayRows.filter((g) => g.entry_type === 'SALE');
  const refundGatewayRows = gatewayRows.filter((g) => g.entry_type === 'REFUND');
  const adjustmentGatewayRows = gatewayRows.filter(
    (g) => g.entry_type !== 'SALE' && g.entry_type !== 'REFUND',
  );

  // Index Bank Statement rows by UTR
  const bankByUtr = new Map<string, BankStatementRecord[]>();
  for (const b of bankRows) {
    const key = b.utr_number.trim();
    if (!key) continue;
    const list = bankByUtr.get(key) ?? [];
    list.push(b);
    bankByUtr.set(key, list);
  }

  // Group ALL gateway rows with non-blank UTR to verify Leg-2 net bank payout per UTR
  const gwRowsByUtr = new Map<string, GatewaySettlementRecord[]>();
  for (const g of gatewayRows) {
    const key = g.utr_number.trim();
    if (!key) continue;
    const list = gwRowsByUtr.get(key) ?? [];
    list.push(g);
    gwRowsByUtr.set(key, list);
  }

  const utrBankStatus = new Map<
    string,
    {
      status: 'VERIFIED' | 'MISSING' | 'PENDING_BANK_GRACE' | 'MISMATCH';
      expectedUtrPaise: number;
      bankCreditPaise: number;
      variancePaise: number;
      bankRecords: BankStatementRecord[];
      latestSettlementDate: string;
    }
  >();

  for (const [utr, rows] of gwRowsByUtr.entries()) {
    const expectedUtrPaise = rows.reduce((sum, r) => sum + r.net_settled_paise, 0);
    const matchingBank = bankByUtr.get(utr) ?? [];
    const bankCreditPaise = matchingBank.reduce((sum, b) => sum + b.credit_paise - b.debit_paise, 0);
    const latestSettlementDate = rows.reduce(
      (max, r) => (r.settlement_date > max ? r.settlement_date : max),
      rows[0]?.settlement_date ?? cutoffIso.slice(0, 10),
    );

    if (expectedUtrPaise <= 0) {
      utrBankStatus.set(utr, {
        status: 'VERIFIED',
        expectedUtrPaise,
        bankCreditPaise,
        variancePaise: bankCreditPaise - expectedUtrPaise,
        bankRecords: matchingBank,
        latestSettlementDate,
      });
      continue;
    }

    if (matchingBank.length === 0) {
      // Audit Item #1: Check Indian banking business-day grace window (Friday -> Monday NEFT/RTGS)
      const bizDaysElapsed = countIndianBusinessDaysBetween(latestSettlementDate, cutoffIso);
      const isWithinBankGrace = bizDaysElapsed < bankGraceDays;
      utrBankStatus.set(utr, {
        status: isWithinBankGrace ? 'PENDING_BANK_GRACE' : 'MISSING',
        expectedUtrPaise,
        bankCreditPaise: 0,
        variancePaise: -expectedUtrPaise,
        bankRecords: [],
        latestSettlementDate,
      });
    } else if (Math.abs(bankCreditPaise - expectedUtrPaise) > tolerance) {
      utrBankStatus.set(utr, {
        status: 'MISMATCH',
        expectedUtrPaise,
        bankCreditPaise,
        variancePaise: bankCreditPaise - expectedUtrPaise,
        bankRecords: matchingBank,
        latestSettlementDate,
      });
    } else {
      utrBankStatus.set(utr, {
        status: 'VERIFIED',
        expectedUtrPaise,
        bankCreditPaise,
        variancePaise: bankCreditPaise - expectedUtrPaise,
        bankRecords: matchingBank,
        latestSettlementDate,
      });
    }
  }

  // Audit Item #7: Detect duplicate merchant order_ids AND separate non-captured statuses
  const merchantGroups = new Map<string, MerchantOrderRecord[]>();
  for (const m of merchantRows) {
    const key = m.order_id.trim();
    const list = merchantGroups.get(key) ?? [];
    list.push(m);
    merchantGroups.set(key, list);
  }

  const merchantByOrder = new Map<string, MerchantOrderRecord>();
  const duplicateMerchantOrders = new Map<string, MerchantOrderRecord[]>();
  const nonCapturedOrders = new Map<string, MerchantOrderRecord>();
  const capturedMerchantRows: MerchantOrderRecord[] = [];

  const orderClearingUpdates: Array<{ orderId: string; clearingStatus: ClearingStatus }> = [];
  const gatewayClearingUpdates: Array<{ settlementId: string; clearingStatus: ClearingStatus }> = [];

  for (const [orderId, list] of merchantGroups.entries()) {
    const primary = list[0];
    merchantByOrder.set(orderId, primary);

    if (list.length > 1 || (primary.duplicate_count ?? 1) > 1) {
      duplicateMerchantOrders.set(orderId, list);
      orderClearingUpdates.push({ orderId, clearingStatus: 'EXCEPTION_HOLD' });
      continue;
    }

    if (!isCapturedOrderStatus(primary.order_status)) {
      nonCapturedOrders.set(orderId, primary);
      orderClearingUpdates.push({ orderId, clearingStatus: 'NON_CAPTURE_EXCLUDED' });
      continue;
    }

    capturedMerchantRows.push(primary);
  }

  const gwSalesByOrder = new Map<string, GatewaySettlementRecord[]>();
  for (const g of saleGatewayRows) {
    const key = g.order_id.trim();
    const list = gwSalesByOrder.get(key) ?? [];
    list.push(g);
    gwSalesByOrder.set(key, list);
  }

  const gwRefundsByOrder = new Map<string, GatewaySettlementRecord[]>();
  for (const r of refundGatewayRows) {
    const key = r.order_id.trim();
    const list = gwRefundsByOrder.get(key) ?? [];
    list.push(r);
    gwRefundsByOrder.set(key, list);
  }

  const matched: MatchedLedgerItem[] = [];
  const exceptions: ExceptionItem[] = [];
  const adjustments: AdjustmentLedgerItem[] = [];
  let rollingPendingBankCount = 0;
  let rollingPendingBankPaise = 0;

  // Step A: Emit DUPLICATE_MERCHANT_ORDER exceptions (Audit #7)
  for (const [orderId, dupList] of duplicateMerchantOrders.entries()) {
    const first = dupList[0];
    const totalGross = dupList.reduce((s, r) => s + r.gross_amount_paise, 0);
    const excessExposure = totalGross - first.gross_amount_paise;
    const anchorMs = resolveAnchorTimestampMs(first.txn_timestamp, safeCutoffMs);
    const sla = calculateSlaAssignment('DUPLICATE_MERCHANT_ORDER', Math.max(excessExposure, first.gross_amount_paise), anchorMs);
    exceptions.push({
      id: `EXC-DUPM-${orderId}`,
      order_id: orderId,
      utr_numbers: [],
      gateway: first.gateway,
      payment_rail: first.payment_rail,
      card_network: first.card_network,
      exception_type: 'DUPLICATE_MERCHANT_ORDER',
      exposure_side: 'RECEIVABLE_AT_RISK',
      applied_mdr_bps: 0,
      merchant_record: first,
      gateway_records: gwSalesByOrder.get(orderId) ?? [],
      bank_records: [],
      expected_mdr_paise: 0,
      expected_gst_paise: 0,
      expected_net_paise: first.expected_net_paise,
      actual_mdr_paise: 0,
      actual_gst_paise: 0,
      actual_net_settled_paise: 0,
      bank_credited_paise: 0,
      fee_variance_paise: 0,
      bank_variance_paise: 0,
      financial_variance_paise: -Math.max(excessExposure, 0),
      exposure_paise: Math.max(excessExposure, first.gross_amount_paise),
      pending_timing_paise: 0,
      deterministic_reason: `Duplicate merchant order_id ${orderId} appeared ${Math.max(dupList.length, first.duplicate_count ?? 2)} times in merchant ledger (gross totals ${formatINR(totalGross)}). Halted before silent overwrite.`,
      sla_severity: sla.severity,
      sla_hours: sla.slaHours,
      sla_deadline_at: sla.deadlineIso,
      detected_at: new Date(anchorMs).toISOString(),
      workflow_status: 'Open',
    });
  }

  // Step B: Process Non-Sale Adjustments (Chargebacks, Reserves, Instant Refund Fees, Section 194-O TDS)
  const chargebackReversalOrders = new Set(
    adjustmentGatewayRows
      .filter((a) => a.entry_type === 'CHARGEBACK_REVERSAL')
      .map((a) => a.order_id.trim()),
  );

  for (const adj of adjustmentGatewayRows) {
    const adjType = adj.entry_type as AdjustmentType;
    const utrInfo = adj.utr_number.trim() ? utrBankStatus.get(adj.utr_number.trim()) : undefined;
    const bankConfirmed = utrInfo ? utrInfo.status === 'VERIFIED' : false;

    adjustments.push({
      id: `ADJ-${adj.settlement_id}`,
      settlement_id: adj.settlement_id,
      order_id: adj.order_id,
      utr_number: adj.utr_number,
      gateway: adj.gateway,
      adjustment_type: adjType,
      amount_paise: adj.net_settled_paise,
      gst_paise: adj.gst_on_mdr_paise,
      settlement_date: adj.settlement_date,
      bank_confirmed: bankConfirmed,
      notes: adj.notes ?? adjType,
    });

    if (adjType === 'CHARGEBACK_DEBIT' && !chargebackReversalOrders.has(adj.order_id.trim())) {
      const exposure = Math.abs(adj.net_settled_paise);
      const anchorMs = resolveAnchorTimestampMs(adj.settlement_date, safeCutoffMs);
      const sla = calculateSlaAssignment('CHARGEBACK_DISPUTE', exposure, anchorMs);
      exceptions.push({
        id: `EXC-CB-${adj.settlement_id}`,
        order_id: adj.order_id,
        utr_numbers: adj.utr_number ? [adj.utr_number] : [],
        gateway: adj.gateway,
        payment_rail: adj.payment_rail,
        card_network: adj.card_network,
        exception_type: 'CHARGEBACK_DISPUTE',
        exposure_side: 'RECEIVABLE_AT_RISK',
        applied_mdr_bps: 0,
        merchant_record: merchantByOrder.get(adj.order_id.trim()) ?? null,
        gateway_records: [adj],
        bank_records: utrInfo?.bankRecords ?? [],
        expected_mdr_paise: 0,
        expected_gst_paise: 0,
        expected_net_paise: 0,
        actual_mdr_paise: adj.mdr_fee_paise,
        actual_gst_paise: adj.gst_on_mdr_paise,
        actual_net_settled_paise: adj.net_settled_paise,
        bank_credited_paise: utrInfo?.bankCreditPaise ?? 0,
        fee_variance_paise: 0,
        bank_variance_paise: 0,
        financial_variance_paise: adj.net_settled_paise,
        exposure_paise: exposure,
        pending_timing_paise: 0,
        deterministic_reason: `Unreversed customer chargeback debit of ${formatINR(exposure)} (${adj.settlement_id}) deducted from ${adj.gateway.toUpperCase()} payout UTR ${adj.utr_number || 'NONE'}. Submit representment evidence before SLA expiry.`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        detected_at: new Date(anchorMs).toISOString(),
        workflow_status: 'Open',
      });
    }

    // Audit Item #11: Statutory Section 194-O TDS uses policy.tdsRateBps (default 10 bps = 0.10%)
    // and Rolling Reserve uses policy.reserveCapBps (default 200 bps = 2.00%).
    if (adjType === 'ROLLING_RESERVE_HOLD' || adjType === 'TDS_194O') {
      const m = merchantByOrder.get(adj.order_id.trim()) ?? null;
      const absAmt = Math.abs(adj.net_settled_paise);
      const expectedCap =
        adjType === 'TDS_194O'
          ? m
            ? Math.round((m.gross_amount_paise * tdsRateBps) / 10000)
            : 0
          : m
            ? Math.round((m.gross_amount_paise * reserveCapBps) / 10000)
            : 0;

      const isExcessiveTds = adjType === 'TDS_194O' && m !== null && absAmt > expectedCap + tolerance;
      const isExcessiveReserve =
        adjType === 'ROLLING_RESERVE_HOLD' &&
        (m ? absAmt > expectedCap + tolerance : absAmt > 500000);

      if (isExcessiveTds || isExcessiveReserve) {
        const excessPaise = absAmt - expectedCap;
        const anchorMs = resolveAnchorTimestampMs(adj.settlement_date, safeCutoffMs);
        const sla = calculateSlaAssignment('RESERVE_OR_TDS_VARIANCE', excessPaise, anchorMs);
        exceptions.push({
          id: `EXC-ADJ-${adj.settlement_id}`,
          order_id: adj.order_id,
          utr_numbers: adj.utr_number ? [adj.utr_number] : [],
          gateway: adj.gateway,
          payment_rail: adj.payment_rail,
          card_network: adj.card_network,
          exception_type: 'RESERVE_OR_TDS_VARIANCE',
          exposure_side: 'RECEIVABLE_AT_RISK',
          applied_mdr_bps: 0,
          merchant_record: m,
          gateway_records: [adj],
          bank_records: utrInfo?.bankRecords ?? [],
          expected_mdr_paise: 0,
          expected_gst_paise: 0,
          expected_net_paise: -expectedCap,
          actual_mdr_paise: 0,
          actual_gst_paise: 0,
          actual_net_settled_paise: adj.net_settled_paise,
          bank_credited_paise: utrInfo?.bankCreditPaise ?? 0,
          fee_variance_paise: -excessPaise,
          bank_variance_paise: 0,
          financial_variance_paise: -excessPaise,
          exposure_paise: excessPaise,
          pending_timing_paise: 0,
          deterministic_reason:
            adjType === 'TDS_194O'
              ? `Gateway deducted ${formatINR(absAmt)} TDS u/s 194-O vs ${(tdsRateBps / 100).toFixed(2)}% statutory rate (${formatINR(expectedCap)}). Excess deduction: ${formatINR(excessPaise)}.`
              : `Gateway withheld ${formatINR(absAmt)} Rolling Reserve vs ${(reserveCapBps / 100).toFixed(2)}% contractual cap (${formatINR(expectedCap)}). Excess hold: ${formatINR(excessPaise)}.`,
          sla_severity: sla.severity,
          sla_hours: sla.slaHours,
          sla_deadline_at: sla.deadlineIso,
          detected_at: new Date(anchorMs).toISOString(),
          workflow_status: 'Open',
        });
      }
    }
  }

  // Track which mismatched batched UTRs already recorded the primary UTR-level variance amount
  const bankMismatchPrimaryRecorded = new Set<string>();

  // Step C: Process every CAPTURED Merchant Order (Leg 1 + Async Refunds + Leg 2)
  for (const m of capturedMerchantRows) {
    const orderId = m.order_id.trim();
    const gwList = gwSalesByOrder.get(orderId) ?? [];
    const refundList = gwRefundsByOrder.get(orderId) ?? [];
    const { mdrBps, mdrPaise: expectedMdr, gstPaise: expectedGst } = calculateExpectedFeesPaise(
      m.gross_amount_paise,
      m.payment_rail,
      m.card_network,
      m.txn_timestamp,
      rules,
      policy.gstRateBps,
      m.gateway,
    );
    const expectedNet = m.gross_amount_paise - m.refund_amount_paise - expectedMdr - expectedGst;
    const txnMs = resolveAnchorTimestampMs(m.txn_timestamp, safeCutoffMs);

    // 1) Missing in Gateway or Day T -> T+1 Timing Cutoff Delay
    if (gwList.length === 0) {
      const ageHours = (safeCutoffMs - txnMs) / (3600 * 1000);

      if (ageHours <= policy.slaCutoffHours) {
        orderClearingUpdates.push({ orderId, clearingStatus: 'CAPTURED_UNSETTLED' });
        const sla = calculateSlaAssignment('TIMING_CUTOFF_DELAY', 0, txnMs);
        exceptions.push({
          id: `EXC-TIMING-${orderId}`,
          order_id: orderId,
          utr_numbers: [],
          gateway: m.gateway,
          payment_rail: m.payment_rail,
          card_network: m.card_network,
          exception_type: 'TIMING_CUTOFF_DELAY',
          exposure_side: 'TIMING_ONLY',
          applied_mdr_bps: mdrBps,
          merchant_record: m,
          gateway_records: [],
          bank_records: [],
          expected_mdr_paise: expectedMdr,
          expected_gst_paise: expectedGst,
          expected_net_paise: expectedNet,
          actual_mdr_paise: 0,
          actual_gst_paise: 0,
          actual_net_settled_paise: 0,
          bank_credited_paise: 0,
          fee_variance_paise: 0,
          bank_variance_paise: 0,
          financial_variance_paise: 0,
          exposure_paise: 0,
          pending_timing_paise: expectedNet,
          deterministic_reason: `Captured ${Math.max(0, ageHours).toFixed(1)}h before cutoff (inside ${policy.slaCutoffHours}h T+1 settlement SLA). Carried forward in CAPTURED_UNSETTLED clearing pool; pending ${formatINR(expectedNet)}.`,
          sla_severity: sla.severity,
          sla_hours: sla.slaHours,
          sla_deadline_at: sla.deadlineIso,
          detected_at: new Date(txnMs).toISOString(),
          workflow_status: 'Open',
        });
      } else {
        orderClearingUpdates.push({ orderId, clearingStatus: 'EXCEPTION_HOLD' });
        const breachAnchorMs = txnMs + policy.slaCutoffHours * 3600 * 1000;
        const sla = calculateSlaAssignment('MISSING_IN_GATEWAY', expectedNet, breachAnchorMs);
        exceptions.push({
          id: `EXC-MISS-${orderId}`,
          order_id: orderId,
          utr_numbers: [],
          gateway: m.gateway,
          payment_rail: m.payment_rail,
          card_network: m.card_network,
          exception_type: 'MISSING_IN_GATEWAY',
          exposure_side: 'RECEIVABLE_AT_RISK',
          applied_mdr_bps: mdrBps,
          merchant_record: m,
          gateway_records: [],
          bank_records: [],
          expected_mdr_paise: expectedMdr,
          expected_gst_paise: expectedGst,
          expected_net_paise: expectedNet,
          actual_mdr_paise: 0,
          actual_gst_paise: 0,
          actual_net_settled_paise: 0,
          bank_credited_paise: 0,
          fee_variance_paise: 0,
          bank_variance_paise: 0,
          financial_variance_paise: -expectedNet,
          exposure_paise: expectedNet,
          pending_timing_paise: 0,
          deterministic_reason: `Order captured ${ageHours.toFixed(1)}h before cutoff (exceeds ${policy.slaCutoffHours}h SLA) on ${m.gateway.toUpperCase()} (${m.payment_rail}), missing from gateway settlement file. Unsettled receivable at risk: ${formatINR(expectedNet)}.`,
          sla_severity: sla.severity,
          sla_hours: sla.slaHours,
          sla_deadline_at: sla.deadlineIso,
          detected_at: new Date(breachAnchorMs).toISOString(),
          workflow_status: 'Open',
        });
      }
      continue;
    }

    // 2) Duplicate SALE Settlement (Note: separate REFUND rows are NOT in gwList!)
    if (gwList.length > 1) {
      orderClearingUpdates.push({ orderId, clearingStatus: 'EXCEPTION_HOLD' });
      gwList.forEach((g) =>
        gatewayClearingUpdates.push({ settlementId: g.settlement_id, clearingStatus: 'EXCEPTION_HOLD' }),
      );
      const actualMdr = gwList.reduce((s, r) => s + r.mdr_fee_paise, 0);
      const actualGst = gwList.reduce((s, r) => s + r.gst_on_mdr_paise, 0);
      const actualNet =
        gwList.reduce((s, r) => s + r.net_settled_paise, 0) +
        refundList.reduce((s, r) => s + r.net_settled_paise, 0);
      const variance = actualNet - expectedNet;
      const utrs = Array.from(new Set([...gwList, ...refundList].map((r) => r.utr_number).filter(Boolean)));
      const bankRecs = utrs.flatMap((u) => bankByUtr.get(u) ?? []);
      const bankCredited = bankRecs.reduce((s, b) => s + b.credit_paise - b.debit_paise, 0);
      const anchorMs = resolveAnchorTimestampMs(gwList[0].settlement_date, safeCutoffMs);
      const sla = calculateSlaAssignment('DUPLICATE_DEBIT', Math.abs(variance), anchorMs);

      exceptions.push({
        id: `EXC-DUP-${orderId}`,
        order_id: orderId,
        utr_numbers: utrs,
        gateway: gwList[0].gateway,
        payment_rail: m.payment_rail,
        card_network: m.card_network,
        exception_type: 'DUPLICATE_DEBIT',
        exposure_side: 'UNALLOCATED_CASH_LIABILITY',
        applied_mdr_bps: mdrBps,
        merchant_record: m,
        gateway_records: [...gwList, ...refundList],
        bank_records: bankRecs,
        expected_mdr_paise: expectedMdr,
        expected_gst_paise: expectedGst,
        expected_net_paise: expectedNet,
        actual_mdr_paise: actualMdr,
        actual_gst_paise: actualGst,
        actual_net_settled_paise: actualNet,
        bank_credited_paise: bankCredited,
        fee_variance_paise: expectedMdr + expectedGst - (actualMdr + actualGst),
        bank_variance_paise: 0,
        financial_variance_paise: variance,
        exposure_paise: Math.abs(variance),
        pending_timing_paise: 0,
        deterministic_reason: `Order settled ${gwList.length} times as SALE across distinct UTRs (${utrs.join(', ') || 'NONE'}). Total gateway net ${formatINR(actualNet)} vs expected ${formatINR(expectedNet)} (${formatSignedINR(variance)}).`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        detected_at: new Date(anchorMs).toISOString(),
        workflow_status: 'Open',
      });
      continue;
    }

    // Single gateway SALE row + optional first-class asynchronous REFUND rows (Audit #5)
    const gw = gwList[0];
    const allOrderGwRows = [gw, ...refundList];
    const asyncRefundTotal = refundList.reduce(
      (s, r) => s + (r.refund_amount_paise > 0 ? r.refund_amount_paise : Math.abs(r.net_settled_paise)),
      0,
    );
    const totalGwRefund = gw.refund_amount_paise + asyncRefundTotal;
    const combinedGwNet =
      gw.net_settled_paise + refundList.reduce((s, r) => s + r.net_settled_paise, 0);
    const combinedUtrs = Array.from(new Set(allOrderGwRows.map((r) => r.utr_number.trim()).filter(Boolean)));

    const grossDiff = gw.gross_amount_paise - m.gross_amount_paise;
    const refundDiff = totalGwRefund - m.refund_amount_paise;
    const feeDiff = expectedMdr + expectedGst - (gw.mdr_fee_paise + gw.gst_on_mdr_paise);
    const netVariance = combinedGwNet - expectedNet;
    const anchorMs = resolveAnchorTimestampMs(gw.settlement_date, safeCutoffMs);

    // 3) Gross Amount Mismatch or Asynchronous Refund Mismatch (Audit #5)
    if (Math.abs(grossDiff) > tolerance || Math.abs(refundDiff) > tolerance) {
      orderClearingUpdates.push({ orderId, clearingStatus: 'EXCEPTION_HOLD' });
      allOrderGwRows.forEach((g) =>
        gatewayClearingUpdates.push({ settlementId: g.settlement_id, clearingStatus: 'EXCEPTION_HOLD' }),
      );
      const isPureRefundMismatch = Math.abs(grossDiff) <= tolerance && Math.abs(refundDiff) > tolerance && refundList.length > 0;
      const excType: ExceptionType = isPureRefundMismatch ? 'REFUND_MISMATCH' : 'AMOUNT_MISMATCH';
      const bankRecs = combinedUtrs.flatMap((u) => bankByUtr.get(u) ?? []);
      const bankCredited = bankRecs.reduce((s, b) => s + b.credit_paise - b.debit_paise, 0);
      const sla = calculateSlaAssignment(excType, Math.abs(netVariance), anchorMs);

      exceptions.push({
        id: `EXC-${isPureRefundMismatch ? 'REF' : 'AMT'}-${orderId}`,
        order_id: orderId,
        utr_numbers: combinedUtrs,
        gateway: gw.gateway,
        payment_rail: m.payment_rail,
        card_network: m.card_network,
        exception_type: excType,
        exposure_side: classifyExposureSide(excType, netVariance),
        applied_mdr_bps: mdrBps,
        merchant_record: m,
        gateway_records: allOrderGwRows,
        bank_records: bankRecs,
        expected_mdr_paise: expectedMdr,
        expected_gst_paise: expectedGst,
        expected_net_paise: expectedNet,
        actual_mdr_paise: gw.mdr_fee_paise,
        actual_gst_paise: gw.gst_on_mdr_paise,
        actual_net_settled_paise: combinedGwNet,
        bank_credited_paise: bankCredited,
        fee_variance_paise: feeDiff,
        bank_variance_paise: 0,
        financial_variance_paise: netVariance,
        exposure_paise: Math.abs(netVariance),
        pending_timing_paise: 0,
        deterministic_reason: isPureRefundMismatch
          ? `Asynchronous refund mismatch: Merchant recorded refund ${formatINR(m.refund_amount_paise)} vs Gateway total refunds ${formatINR(totalGwRefund)} across ${refundList.length} refund row(s). Net variance: ${formatSignedINR(netVariance)}.`
          : `Gross/Refund mismatch: Merchant gross ${formatINR(m.gross_amount_paise)} / refund ${formatINR(m.refund_amount_paise)} vs Gateway gross ${formatINR(gw.gross_amount_paise)} / refund ${formatINR(totalGwRefund)}. Net variance: ${formatSignedINR(netVariance)}.`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        detected_at: new Date(anchorMs).toISOString(),
        workflow_status: 'Open',
      });
      continue;
    }

    // 4) Tiered MDR or 18% GST Variance
    if (
      Math.abs(gw.mdr_fee_paise - expectedMdr) > tolerance ||
      Math.abs(gw.gst_on_mdr_paise - expectedGst) > tolerance ||
      Math.abs(netVariance) > tolerance
    ) {
      orderClearingUpdates.push({ orderId, clearingStatus: 'EXCEPTION_HOLD' });
      allOrderGwRows.forEach((g) =>
        gatewayClearingUpdates.push({ settlementId: g.settlement_id, clearingStatus: 'EXCEPTION_HOLD' }),
      );
      const bankRecs = combinedUtrs.flatMap((u) => bankByUtr.get(u) ?? []);
      const bankCredited = bankRecs.reduce((s, b) => s + b.credit_paise - b.debit_paise, 0);
      const sla = calculateSlaAssignment('FEE_OR_GST_VARIANCE', Math.abs(netVariance), anchorMs);

      exceptions.push({
        id: `EXC-FEE-${orderId}`,
        order_id: orderId,
        utr_numbers: combinedUtrs,
        gateway: gw.gateway,
        payment_rail: m.payment_rail,
        card_network: m.card_network,
        exception_type: 'FEE_OR_GST_VARIANCE',
        exposure_side: netVariance < 0 ? 'RECEIVABLE_AT_RISK' : 'UNALLOCATED_CASH_LIABILITY',
        applied_mdr_bps: mdrBps,
        merchant_record: m,
        gateway_records: allOrderGwRows,
        bank_records: bankRecs,
        expected_mdr_paise: expectedMdr,
        expected_gst_paise: expectedGst,
        expected_net_paise: expectedNet,
        actual_mdr_paise: gw.mdr_fee_paise,
        actual_gst_paise: gw.gst_on_mdr_paise,
        actual_net_settled_paise: combinedGwNet,
        bank_credited_paise: bankCredited,
        fee_variance_paise: feeDiff,
        bank_variance_paise: 0,
        financial_variance_paise: netVariance,
        exposure_paise: Math.abs(netVariance),
        pending_timing_paise: 0,
        deterministic_reason: `Fee/GST variance on ${gw.gateway.toUpperCase()} ${m.payment_rail} (${m.card_network}, rule ${(mdrBps / 100).toFixed(2)}%): Expected MDR ${formatINR(expectedMdr)} + GST ${formatINR(expectedGst)} vs Gateway MDR ${formatINR(gw.mdr_fee_paise)} + GST ${formatINR(gw.gst_on_mdr_paise)}. Net impact: ${formatSignedINR(netVariance)}.`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        detected_at: new Date(anchorMs).toISOString(),
        workflow_status: 'Open',
      });
      continue;
    }

    // 5) Audit Item #8: Blank Gateway UTR on settled row MUST NEVER silently pass as matched!
    const saleUtr = gw.utr_number.trim();
    if (!saleUtr) {
      orderClearingUpdates.push({ orderId, clearingStatus: 'EXCEPTION_HOLD' });
      allOrderGwRows.forEach((g) =>
        gatewayClearingUpdates.push({ settlementId: g.settlement_id, clearingStatus: 'EXCEPTION_HOLD' }),
      );
      const sla = calculateSlaAssignment('BANK_CREDIT_MISSING', combinedGwNet, anchorMs);
      exceptions.push({
        id: `EXC-BLANKUTR-${orderId}`,
        order_id: orderId,
        utr_numbers: [],
        gateway: gw.gateway,
        payment_rail: m.payment_rail,
        card_network: m.card_network,
        exception_type: 'BANK_CREDIT_MISSING',
        exposure_side: 'RECEIVABLE_AT_RISK',
        applied_mdr_bps: mdrBps,
        merchant_record: m,
        gateway_records: allOrderGwRows,
        bank_records: [],
        expected_mdr_paise: expectedMdr,
        expected_gst_paise: expectedGst,
        expected_net_paise: expectedNet,
        actual_mdr_paise: gw.mdr_fee_paise,
        actual_gst_paise: gw.gst_on_mdr_paise,
        actual_net_settled_paise: combinedGwNet,
        bank_credited_paise: 0,
        fee_variance_paise: 0,
        bank_variance_paise: -combinedGwNet,
        financial_variance_paise: -combinedGwNet,
        exposure_paise: Math.max(0, combinedGwNet),
        pending_timing_paise: 0,
        deterministic_reason: `Gateway settlement ${gw.settlement_id} (${gw.gateway.toUpperCase()}) has a BLANK UTR number. Cannot verify Leg-2 bank cash receipt; quarantined from matched ledger.`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        detected_at: new Date(anchorMs).toISOString(),
        workflow_status: 'Open',
      });
      continue;
    }

    // 6) Leg 2: Bank Statement Verification by UTR (including Weekend/Holiday NEFT Grace + Full-Batch Quarantine!)
    const utrInfo = utrBankStatus.get(saleUtr);

    if (utrInfo && utrInfo.status === 'PENDING_BANK_GRACE') {
      // Audit Item #1: Friday -> Monday NEFT/RTGS rolling carry-forward (NO false P0!)
      orderClearingUpdates.push({ orderId, clearingStatus: 'GATEWAY_SETTLED_PENDING_BANK' });
      allOrderGwRows.forEach((g) =>
        gatewayClearingUpdates.push({ settlementId: g.settlement_id, clearingStatus: 'GATEWAY_SETTLED_PENDING_BANK' }),
      );
      rollingPendingBankCount++;
      rollingPendingBankPaise += combinedGwNet;
      const sla = calculateSlaAssignment('TIMING_CUTOFF_DELAY', 0, anchorMs);
      exceptions.push({
        id: `EXC-BANKWAIT-${orderId}`,
        order_id: orderId,
        utr_numbers: combinedUtrs,
        gateway: gw.gateway,
        payment_rail: m.payment_rail,
        card_network: m.card_network,
        exception_type: 'TIMING_CUTOFF_DELAY',
        exposure_side: 'TIMING_ONLY',
        applied_mdr_bps: mdrBps,
        merchant_record: m,
        gateway_records: allOrderGwRows,
        bank_records: [],
        expected_mdr_paise: expectedMdr,
        expected_gst_paise: expectedGst,
        expected_net_paise: expectedNet,
        actual_mdr_paise: gw.mdr_fee_paise,
        actual_gst_paise: gw.gst_on_mdr_paise,
        actual_net_settled_paise: combinedGwNet,
        bank_credited_paise: 0,
        fee_variance_paise: 0,
        bank_variance_paise: 0,
        financial_variance_paise: 0,
        exposure_paise: 0,
        pending_timing_paise: Math.max(0, combinedGwNet),
        deterministic_reason: `Leg 1 matched on ${gw.settlement_date}; Gateway UTR ${saleUtr} is inside ${bankGraceDays}-business-day Indian NEFT/RTGS banking window (carried forward as GATEWAY_SETTLED_PENDING_BANK).`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        detected_at: new Date(anchorMs).toISOString(),
        workflow_status: 'Open',
      });
      continue;
    }

    if (!utrInfo || utrInfo.status === 'MISSING') {
      orderClearingUpdates.push({ orderId, clearingStatus: 'EXCEPTION_HOLD' });
      allOrderGwRows.forEach((g) =>
        gatewayClearingUpdates.push({ settlementId: g.settlement_id, clearingStatus: 'EXCEPTION_HOLD' }),
      );
      const sla = calculateSlaAssignment('BANK_CREDIT_MISSING', Math.max(0, combinedGwNet), anchorMs);
      exceptions.push({
        id: `EXC-BANKMISS-${orderId}`,
        order_id: orderId,
        utr_numbers: combinedUtrs,
        gateway: gw.gateway,
        payment_rail: m.payment_rail,
        card_network: m.card_network,
        exception_type: 'BANK_CREDIT_MISSING',
        exposure_side: 'RECEIVABLE_AT_RISK',
        applied_mdr_bps: mdrBps,
        merchant_record: m,
        gateway_records: allOrderGwRows,
        bank_records: [],
        expected_mdr_paise: expectedMdr,
        expected_gst_paise: expectedGst,
        expected_net_paise: expectedNet,
        actual_mdr_paise: gw.mdr_fee_paise,
        actual_gst_paise: gw.gst_on_mdr_paise,
        actual_net_settled_paise: combinedGwNet,
        bank_credited_paise: 0,
        fee_variance_paise: 0,
        bank_variance_paise: -combinedGwNet,
        financial_variance_paise: -combinedGwNet,
        exposure_paise: Math.max(0, combinedGwNet),
        pending_timing_paise: 0,
        deterministic_reason: `Leg 1 matched, but Gateway UTR ${saleUtr} (${formatINR(combinedGwNet)} on ${gw.gateway.toUpperCase()}, settled ${gw.settlement_date}) exceeded ${bankGraceDays}-business-day bank grace window with NO credit in bank statement.`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        detected_at: new Date(anchorMs).toISOString(),
        workflow_status: 'Open',
      });
      continue;
    }

    // Audit Item #8: Quarantine EVERY order under a short/mismatched batched UTR!
    // Never allow orders #2..#N in a short-credited bulk UTR to enter matched_ledger or ERP journals!
    if (utrInfo.status === 'MISMATCH') {
      orderClearingUpdates.push({ orderId, clearingStatus: 'EXCEPTION_HOLD' });
      allOrderGwRows.forEach((g) =>
        gatewayClearingUpdates.push({ settlementId: g.settlement_id, clearingStatus: 'EXCEPTION_HOLD' }),
      );
      const isPrimary = !bankMismatchPrimaryRecorded.has(saleUtr);
      bankMismatchPrimaryRecorded.add(saleUtr);
      const bankVar = utrInfo.variancePaise;
      const reportedVariance = isPrimary ? bankVar : 0;
      const reportedExposure = isPrimary ? Math.abs(bankVar) : 0;
      const sla = calculateSlaAssignment('BANK_AMOUNT_MISMATCH', Math.abs(bankVar), anchorMs);

      exceptions.push({
        id: `EXC-BANKAMT-${orderId}`,
        order_id: orderId,
        utr_numbers: combinedUtrs,
        gateway: gw.gateway,
        payment_rail: m.payment_rail,
        card_network: m.card_network,
        exception_type: 'BANK_AMOUNT_MISMATCH',
        exposure_side: classifyExposureSide('BANK_AMOUNT_MISMATCH', bankVar),
        applied_mdr_bps: mdrBps,
        merchant_record: m,
        gateway_records: allOrderGwRows,
        bank_records: utrInfo.bankRecords,
        expected_mdr_paise: expectedMdr,
        expected_gst_paise: expectedGst,
        expected_net_paise: expectedNet,
        actual_mdr_paise: gw.mdr_fee_paise,
        actual_gst_paise: gw.gst_on_mdr_paise,
        actual_net_settled_paise: combinedGwNet,
        bank_credited_paise: utrInfo.bankCreditPaise,
        fee_variance_paise: 0,
        bank_variance_paise: reportedVariance,
        financial_variance_paise: reportedVariance,
        exposure_paise: reportedExposure,
        pending_timing_paise: 0,
        deterministic_reason: isPrimary
          ? `Gateway batch UTR ${saleUtr} reported total payout ${formatINR(utrInfo.expectedUtrPaise)}, but bank statement credited ${formatINR(utrInfo.bankCreditPaise)} (variance ${formatSignedINR(bankVar)}). All orders under this UTR are quarantined from matched ledger & ERP journals.`
          : `Quarantined sibling order under short-credited batch UTR ${saleUtr} (UTR variance ${formatSignedINR(bankVar)} tracked on primary UTR record). Excluded from matched ledger & ERP journals until bank credit clears.`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        detected_at: new Date(anchorMs).toISOString(),
        workflow_status: 'Open',
      });
      continue;
    }

    // Verified 3-Way Match!
    orderClearingUpdates.push({ orderId, clearingStatus: 'THREE_WAY_MATCHED' });
    allOrderGwRows.forEach((g) =>
      gatewayClearingUpdates.push({ settlementId: g.settlement_id, clearingStatus: 'THREE_WAY_MATCHED' }),
    );
    const bankFirst = utrInfo.bankRecords[0];
    matched.push({
      order_id: orderId,
      merchant_txn_id: m.merchant_txn_id,
      settlement_id: gw.settlement_id,
      utr_number: saleUtr,
      gateway: gw.gateway,
      payment_rail: m.payment_rail,
      card_network: m.card_network,
      applied_mdr_bps: mdrBps,
      gross_amount_paise: m.gross_amount_paise,
      refund_amount_paise: m.refund_amount_paise,
      expected_mdr_paise: expectedMdr,
      expected_gst_paise: expectedGst,
      actual_mdr_paise: gw.mdr_fee_paise,
      actual_gst_paise: gw.gst_on_mdr_paise,
      expected_net_paise: expectedNet,
      actual_net_settled_paise: combinedGwNet,
      variance_paise: netVariance,
      bank_txn_id: bankFirst?.bank_txn_id ?? 'BATCH-VERIFIED',
      bank_value_date: bankFirst?.value_date ?? gw.settlement_date,
      bank_utr_credit_paise: utrInfo.bankCreditPaise,
      three_way_verified: true,
      txn_timestamp: m.txn_timestamp,
      settlement_date: gw.settlement_date,
    });
  }

  // Step D: Orphan Gateway SALE rows OR Non-Captured Merchant Order erroneously settled (Audit #7)
  for (const [orderId, gwList] of gwSalesByOrder.entries()) {
    if (duplicateMerchantOrders.has(orderId)) continue;
    const nonCaptured = nonCapturedOrders.get(orderId);
    if (nonCaptured) {
      const gw = gwList[0];
      const totalSettled = gwList.reduce((s, r) => s + r.net_settled_paise, 0);
      const utrs = gwList.map((r) => r.utr_number).filter(Boolean);
      const bankRecs = utrs.flatMap((u) => bankByUtr.get(u) ?? []);
      const bankCredited = bankRecs.reduce((s, b) => s + b.credit_paise - b.debit_paise, 0);
      const anchorMs = resolveAnchorTimestampMs(gw.settlement_date, safeCutoffMs);
      const sla = calculateSlaAssignment('UNCAPTURED_SETTLED', Math.abs(totalSettled), anchorMs);

      exceptions.push({
        id: `EXC-UNCAP-${orderId}`,
        order_id: orderId,
        utr_numbers: utrs,
        gateway: gw.gateway,
        payment_rail: gw.payment_rail,
        card_network: gw.card_network,
        exception_type: 'UNCAPTURED_SETTLED',
        exposure_side: 'UNALLOCATED_CASH_LIABILITY',
        applied_mdr_bps: 0,
        merchant_record: nonCaptured,
        gateway_records: gwList,
        bank_records: bankRecs,
        expected_mdr_paise: 0,
        expected_gst_paise: 0,
        expected_net_paise: 0,
        actual_mdr_paise: gwList.reduce((s, r) => s + r.mdr_fee_paise, 0),
        actual_gst_paise: gwList.reduce((s, r) => s + r.gst_on_mdr_paise, 0),
        actual_net_settled_paise: totalSettled,
        bank_credited_paise: bankCredited,
        fee_variance_paise: 0,
        bank_variance_paise: 0,
        financial_variance_paise: totalSettled,
        exposure_paise: Math.abs(totalSettled),
        pending_timing_paise: 0,
        deterministic_reason: `Merchant order ${orderId} has non-captured status "${nonCaptured.order_status}", yet ${gw.gateway.toUpperCase()} settled ${formatINR(totalSettled)} via UTR ${utrs.join(', ') || 'NONE'}. Investigate missed webhook/fulfillment or customer refund.`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        detected_at: new Date(anchorMs).toISOString(),
        workflow_status: 'Open',
      });
      continue;
    }

    if (merchantByOrder.has(orderId)) continue;
    const gw = gwList[0];
    const totalSettled = gwList.reduce((s, r) => s + r.net_settled_paise, 0);
    const utrs = gwList.map((r) => r.utr_number).filter(Boolean);
    const bankRecs = utrs.flatMap((u) => bankByUtr.get(u) ?? []);
    const bankCredited = bankRecs.reduce((s, b) => s + b.credit_paise - b.debit_paise, 0);
    const anchorMs = resolveAnchorTimestampMs(gw.settlement_date, safeCutoffMs);
    const sla = calculateSlaAssignment('ORPHAN_IN_GATEWAY', Math.abs(totalSettled), anchorMs);

    exceptions.push({
      id: `EXC-ORPHAN-${orderId}`,
      order_id: orderId,
      utr_numbers: utrs,
      gateway: gw.gateway,
      payment_rail: gw.payment_rail,
      card_network: gw.card_network,
      exception_type: 'ORPHAN_IN_GATEWAY',
      exposure_side: 'UNALLOCATED_CASH_LIABILITY',
      applied_mdr_bps: 0,
      merchant_record: null,
      gateway_records: gwList,
      bank_records: bankRecs,
      expected_mdr_paise: 0,
      expected_gst_paise: 0,
      expected_net_paise: 0,
      actual_mdr_paise: gwList.reduce((s, r) => s + r.mdr_fee_paise, 0),
      actual_gst_paise: gwList.reduce((s, r) => s + r.gst_on_mdr_paise, 0),
      actual_net_settled_paise: totalSettled,
      bank_credited_paise: bankCredited,
      fee_variance_paise: 0,
      bank_variance_paise: 0,
      financial_variance_paise: totalSettled,
      exposure_paise: Math.abs(totalSettled),
      pending_timing_paise: 0,
      deterministic_reason: `Gateway settled ${formatINR(totalSettled)} via UTR ${utrs.join(', ') || 'NONE'} on ${gw.gateway.toUpperCase()}, but order_id ${orderId} does not exist in merchant ledger (likely dropped payment webhook).`,
      sla_severity: sla.severity,
      sla_hours: sla.slaHours,
      sla_deadline_at: sla.deadlineIso,
      detected_at: new Date(anchorMs).toISOString(),
      workflow_status: 'Open',
    });
  }

  // Step E: Unmatched Bank Credits (Bank UTR not present in any Gateway settlement report)
  for (const [utr, bList] of bankByUtr.entries()) {
    if (gwRowsByUtr.has(utr)) continue;
    const creditPaise = bList.reduce((s, b) => s + b.credit_paise - b.debit_paise, 0);
    if (creditPaise <= 0) continue;
    const anchorMs = resolveAnchorTimestampMs(bList[0].value_date, safeCutoffMs);
    const sla = calculateSlaAssignment('UNMATCHED_BANK_CREDIT', creditPaise, anchorMs);
    const pseudoOrderId = `BANK-${bList[0].bank_txn_id}`;

    exceptions.push({
      id: `EXC-BANKUNM-${utr}`,
      order_id: pseudoOrderId,
      utr_numbers: [utr],
      gateway: 'custom',
      payment_rail: 'NetBanking',
      card_network: 'standard',
      exception_type: 'UNMATCHED_BANK_CREDIT',
      exposure_side: 'UNALLOCATED_CASH_LIABILITY',
      applied_mdr_bps: 0,
      merchant_record: null,
      gateway_records: [],
      bank_records: bList,
      expected_mdr_paise: 0,
      expected_gst_paise: 0,
      expected_net_paise: 0,
      actual_mdr_paise: 0,
      actual_gst_paise: 0,
      actual_net_settled_paise: 0,
      bank_credited_paise: creditPaise,
      fee_variance_paise: 0,
      bank_variance_paise: creditPaise,
      financial_variance_paise: creditPaise,
      exposure_paise: creditPaise,
      pending_timing_paise: 0,
      deterministic_reason: `Bank statement credited ${formatINR(creditPaise)} under UTR ${utr} ("${bList[0].narration}"), with no matching settlement entry in any loaded gateway report.`,
      sla_severity: sla.severity,
      sla_hours: sla.slaHours,
      sla_deadline_at: sla.deadlineIso,
      detected_at: new Date(anchorMs).toISOString(),
      workflow_status: 'Open',
    });
  }

  // Sort exceptions by severity priority then exposure descending
  const sevRank: Record<SlaSeverity, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
  exceptions.sort((a, b) => {
    if (sevRank[a.sla_severity] !== sevRank[b.sla_severity]) {
      return sevRank[a.sla_severity] - sevRank[b.sla_severity];
    }
    return b.exposure_paise - a.exposure_paise;
  });

  // Compute Summary KPIs & 3-Way Cash Bridge (excluding non-captured orders from revenue totals!)
  const totalMerchantGrossPaise = capturedMerchantRows.reduce((s, m) => s + m.gross_amount_paise, 0);
  const totalMerchantExpectedNetPaise = capturedMerchantRows.reduce((s, m) => {
    const { mdrPaise, gstPaise } = calculateExpectedFeesPaise(
      m.gross_amount_paise,
      m.payment_rail,
      m.card_network,
      m.txn_timestamp,
      rules,
      policy.gstRateBps,
      m.gateway,
    );
    return s + (m.gross_amount_paise - m.refund_amount_paise - mdrPaise - gstPaise);
  }, 0);

  const totalGatewaySalesAndRefundsNetPaise =
    saleGatewayRows.reduce((s, g) => s + g.net_settled_paise, 0) +
    refundGatewayRows.reduce((s, g) => s + g.net_settled_paise, 0);
  const totalAdjustmentsNetPaise = adjustmentGatewayRows.reduce(
    (s, a) => s + a.net_settled_paise,
    0,
  );
  const totalGatewayNetSettledPaise = totalGatewaySalesAndRefundsNetPaise + totalAdjustmentsNetPaise;
  const totalBankCreditedPaise = bankRows.reduce(
    (s, b) => s + b.credit_paise - b.debit_paise,
    0,
  );

  const leg1VariancePaise = totalGatewaySalesAndRefundsNetPaise - totalMerchantExpectedNetPaise;
  const leg2BankVariancePaise = totalBankCreditedPaise - totalGatewayNetSettledPaise;

  const threeWayVerifiedCount = matched.filter((m) => m.three_way_verified).length;
  const denomOrders = capturedMerchantRows.length;
  const autoMatchRatePct = denomOrders > 0 ? (matched.length / denomOrders) * 100 : 0;
  const threeWayRatePct = denomOrders > 0 ? (threeWayVerifiedCount / denomOrders) * 100 : 0;

  const byRail: RailSummary[] = ALL_RAILS.map((rail) => {
    const rOrders = capturedMerchantRows.filter((m) => m.payment_rail === rail);
    const rMatched = matched.filter((m) => m.payment_rail === rail);
    return {
      rail,
      orderCount: rOrders.length,
      matchedCount: rMatched.length,
      matchedPct: rOrders.length > 0 ? (rMatched.length / rOrders.length) * 100 : 0,
      grossVolumePaise: rOrders.reduce((s, m) => s + m.gross_amount_paise, 0),
      feeVariancePaise: 0,
      openExceptions: 0,
    };
  });

  const byGateway: GatewaySummary[] = ALL_GATEWAYS.map((gw) => {
    const gSales = [...saleGatewayRows, ...refundGatewayRows].filter((r) => r.gateway === gw);
    const gAdj = adjustmentGatewayRows.filter((r) => r.gateway === gw);
    const gExc = exceptions.filter((e) => e.gateway === gw);
    return {
      gateway: gw,
      settlementCount: gSales.length + gAdj.length,
      netSettledPaise: gSales.reduce((s, r) => s + r.net_settled_paise, 0),
      adjustmentsPaise: gAdj.reduce((s, r) => s + r.net_settled_paise, 0),
      openExceptions: gExc.length,
    };
  }).filter((g) => g.settlementCount > 0 || g.openExceptions > 0);

  const baseSummary: ReconSummary = {
    totalMerchantOrders: merchantRows.length,
    capturedMerchantOrders: capturedMerchantRows.length,
    nonCapturedExcludedCount: nonCapturedOrders.size,
    totalGatewayRows: gatewayRows.length,
    totalBankRows: bankRows.length,
    totalMerchantGrossPaise,
    totalMerchantExpectedNetPaise,
    totalGatewayNetSettledPaise,
    totalAdjustmentsNetPaise,
    totalBankCreditedPaise,
    leg1VariancePaise,
    leg2BankVariancePaise,
    netFinancialVariancePaise: 0,
    grossExposurePaise: 0,
    receivableAtRiskPaise: 0,
    unallocatedCashLiabilityPaise: 0,
    rollingPendingBankCount,
    rollingPendingBankPaise,
    autoClosedCarryForwardCount: 0,
    matchedCount: matched.length,
    threeWayVerifiedCount,
    autoMatchRatePct,
    threeWayRatePct,
    totalExceptionsCount: exceptions.length,
    openExceptionsCount: exceptions.length,
    p0HighCount: 0,
    byCategory: [],
    byRail,
    byGateway,
  };

  const summary = recomputeSummaryForExceptions(baseSummary, exceptions);

  return {
    matched,
    exceptions,
    adjustments,
    orderClearingUpdates,
    gatewayClearingUpdates,
    cutoffIso,
    summary,
  };
}
