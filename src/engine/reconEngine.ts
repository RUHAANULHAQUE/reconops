import type {
  AdjustmentLedgerItem,
  AdjustmentType,
  BankStatementRecord,
  CardNetwork,
  CategoryBreakdown,
  ExceptionItem,
  ExceptionType,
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
  SlaSeverity,
} from '../types/recon.ts';
import { formatINR, formatSignedINR } from '../utils/formatters.ts';

export const DEFAULT_POLICY_SETTINGS: PolicySettings = {
  gstRateBps: 1800, // 18.00%
  tolerancePaise: 5, // ₹0.05
  slaCutoffHours: 24,
  writeoffThresholdPaise: 500000, // ₹5,000.00
};

export const DEFAULT_MDR_RULES: MdrRuleTier[] = [
  {
    id: 1,
    rail: 'UPI',
    cardNetwork: 'standard',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 0,
    effectiveFrom: '2025-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 2,
    rail: 'Debit Card',
    cardNetwork: 'rupay_debit',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 0,
    effectiveFrom: '2025-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 3,
    rail: 'Debit Card',
    cardNetwork: 'visa_mc_domestic',
    minAmountPaise: 0,
    maxAmountPaise: 200000, // <= ₹2,000
    mdrBps: 40, // 0.40%
    effectiveFrom: '2025-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 4,
    rail: 'Debit Card',
    cardNetwork: 'visa_mc_domestic',
    minAmountPaise: 200001, // > ₹2,000
    maxAmountPaise: null,
    mdrBps: 90, // 0.90%
    effectiveFrom: '2025-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 5,
    rail: 'Debit Card',
    cardNetwork: 'standard',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 90,
    effectiveFrom: '2025-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 6,
    rail: 'Credit Card',
    cardNetwork: 'rupay_credit',
    minAmountPaise: 0,
    maxAmountPaise: 200000, // <= ₹2,000 UPI-on-RuPay small ticket
    mdrBps: 0,
    effectiveFrom: '2025-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 7,
    rail: 'Credit Card',
    cardNetwork: 'rupay_credit',
    minAmountPaise: 200001,
    maxAmountPaise: null,
    mdrBps: 175, // 1.75%
    effectiveFrom: '2025-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 8,
    rail: 'Credit Card',
    cardNetwork: 'visa_mc_domestic',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 180, // 1.80%
    effectiveFrom: '2026-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 9,
    rail: 'Credit Card',
    cardNetwork: 'corporate',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 250, // 2.50%
    effectiveFrom: '2026-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 10,
    rail: 'Credit Card',
    cardNetwork: 'international',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 320, // 3.20%
    effectiveFrom: '2026-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 11,
    rail: 'Credit Card',
    cardNetwork: 'emi',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 210, // 2.10%
    effectiveFrom: '2026-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 12,
    rail: 'Credit Card',
    cardNetwork: 'standard',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 180,
    effectiveFrom: '2025-01-01',
    effectiveTo: null,
    isActive: true,
  },
  {
    id: 13,
    rail: 'NetBanking',
    cardNetwork: 'standard',
    minAmountPaise: 0,
    maxAmountPaise: null,
    mdrBps: 150, // 1.50%
    effectiveFrom: '2025-01-01',
    effectiveTo: null,
    isActive: true,
  },
];

export const EXCEPTION_LABELS: Record<ExceptionType, string> = {
  MISSING_IN_GATEWAY: 'Missing in Gateway',
  ORPHAN_IN_GATEWAY: 'Orphan in Gateway',
  DUPLICATE_DEBIT: 'Duplicate Debit',
  AMOUNT_MISMATCH: 'Amount Mismatch',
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
  'AMOUNT_MISMATCH',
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

function extractDateKey(isoOrDate: string): string {
  if (!isoOrDate) return '2026-12-29';
  const match = isoOrDate.match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : '2026-12-29';
}

/**
 * Deterministically resolves the applicable tiered & effective-dated MDR rule in basis points.
 */
export function resolveMdrBps(
  rail: PaymentRail,
  cardNetwork: CardNetwork,
  grossAmountPaise: number,
  txnTimestampIso: string,
  rules: MdrRuleTier[],
): number {
  const dateKey = extractDateKey(txnTimestampIso);
  const activeForRail = rules.filter((r) => {
    if (!r.isActive || r.rail !== rail) return false;
    if (dateKey < r.effectiveFrom) return false;
    if (r.effectiveTo && dateKey > r.effectiveTo) return false;
    if (grossAmountPaise < r.minAmountPaise) return false;
    if (r.maxAmountPaise !== null && grossAmountPaise > r.maxAmountPaise) return false;
    return true;
  });

  // Prefer exact cardNetwork match first, then fallback to 'standard', picking latest effectiveFrom
  const exactNetwork = activeForRail
    .filter((r) => r.cardNetwork === cardNetwork)
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
  if (exactNetwork.length > 0) {
    return exactNetwork[0].mdrBps;
  }

  const standardFallback = activeForRail
    .filter((r) => r.cardNetwork === 'standard')
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
  if (standardFallback.length > 0) {
    return standardFallback[0].mdrBps;
  }

  return 0;
}

/**
 * Pure integer-paise calculation for expected MDR and 18% GST on MDR.
 */
export function calculateExpectedFeesPaise(
  grossAmountPaise: number,
  rail: PaymentRail,
  cardNetwork: CardNetwork,
  txnTimestampIso: string,
  rules: MdrRuleTier[],
  gstRateBps: number,
): { mdrBps: number; mdrPaise: number; gstPaise: number } {
  const mdrBps = resolveMdrBps(rail, cardNetwork, grossAmountPaise, txnTimestampIso, rules);
  const mdrPaise = Math.round((grossAmountPaise * mdrBps) / 10000);
  const gstPaise = Math.round((mdrPaise * gstRateBps) / 10000);
  return { mdrBps, mdrPaise, gstPaise };
}

export function calculateSlaAssignment(
  exceptionType: ExceptionType,
  exposurePaise: number,
  referenceNowMs: number,
  ageOffsetHours = 0,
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

  const deadlineMs = referenceNowMs + (slaHours - ageOffsetHours) * 3600 * 1000;
  return {
    severity,
    slaHours,
    deadlineIso: new Date(deadlineMs).toISOString(),
  };
}

/**
 * Pure deterministic 3-way reconciliation engine:
 *   Leg 1: Merchant Order Ledger <-> Gateway Settlement SALE rows (tiered MDR + 18% GST)
 *   Leg 1b: Non-sale Gateway Adjustments (Chargebacks, Reserves, Instant Refund Fees, TDS 194O)
 *   Leg 2: Gateway UTR Payout Totals <-> Bank Statement UTR Credits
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
  const tolerance = policy.tolerancePaise;

  // Separate SALE rows from non-sale adjustment rows
  const saleGatewayRows = gatewayRows.filter((g) => g.entry_type === 'SALE');
  const adjustmentGatewayRows = gatewayRows.filter((g) => g.entry_type !== 'SALE');

  // Index Bank Statement rows by UTR
  const bankByUtr = new Map<string, BankStatementRecord[]>();
  for (const b of bankRows) {
    const key = b.utr_number.trim();
    if (!key) continue;
    const list = bankByUtr.get(key) ?? [];
    list.push(b);
    bankByUtr.set(key, list);
  }

  // Group ALL gateway rows (SALE + adjustments) by UTR to compute expected net bank credit per UTR
  const gwRowsByUtr = new Map<string, GatewaySettlementRecord[]>();
  for (const g of gatewayRows) {
    const key = g.utr_number.trim();
    if (!key) continue;
    const list = gwRowsByUtr.get(key) ?? [];
    list.push(g);
    gwRowsByUtr.set(key, list);
  }

  // Evaluate Leg 2 status per Gateway UTR
  const utrBankStatus = new Map<
    string,
    {
      status: 'VERIFIED' | 'MISSING' | 'MISMATCH';
      expectedUtrPaise: number;
      bankCreditPaise: number;
      variancePaise: number;
      bankRecords: BankStatementRecord[];
    }
  >();

  for (const [utr, rows] of gwRowsByUtr.entries()) {
    const expectedUtrPaise = rows.reduce((sum, r) => sum + r.net_settled_paise, 0);
    const matchingBank = bankByUtr.get(utr) ?? [];
    const bankCreditPaise = matchingBank.reduce(
      (sum, b) => sum + b.credit_paise - b.debit_paise,
      0,
    );

    if (expectedUtrPaise <= 0) {
      // Pure debit / hold UTR or zero payout
      utrBankStatus.set(utr, {
        status: 'VERIFIED',
        expectedUtrPaise,
        bankCreditPaise,
        variancePaise: bankCreditPaise - expectedUtrPaise,
        bankRecords: matchingBank,
      });
      continue;
    }

    if (matchingBank.length === 0) {
      utrBankStatus.set(utr, {
        status: 'MISSING',
        expectedUtrPaise,
        bankCreditPaise: 0,
        variancePaise: -expectedUtrPaise,
        bankRecords: [],
      });
    } else if (Math.abs(bankCreditPaise - expectedUtrPaise) > tolerance) {
      utrBankStatus.set(utr, {
        status: 'MISMATCH',
        expectedUtrPaise,
        bankCreditPaise,
        variancePaise: bankCreditPaise - expectedUtrPaise,
        bankRecords: matchingBank,
      });
    } else {
      utrBankStatus.set(utr, {
        status: 'VERIFIED',
        expectedUtrPaise,
        bankCreditPaise,
        variancePaise: bankCreditPaise - expectedUtrPaise,
        bankRecords: matchingBank,
      });
    }
  }

  // Index Merchant & Gateway SALE rows by order_id
  const merchantByOrder = new Map<string, MerchantOrderRecord>();
  for (const m of merchantRows) {
    merchantByOrder.set(m.order_id.trim(), m);
  }

  const gwSalesByOrder = new Map<string, GatewaySettlementRecord[]>();
  for (const g of saleGatewayRows) {
    const key = g.order_id.trim();
    const list = gwSalesByOrder.get(key) ?? [];
    list.push(g);
    gwSalesByOrder.set(key, list);
  }

  const matched: MatchedLedgerItem[] = [];
  const exceptions: ExceptionItem[] = [];
  const adjustments: AdjustmentLedgerItem[] = [];

  // Process Adjustments (Chargebacks, Reserves, Instant Refund Fees, TDS 194O)
  const chargebackReversalOrders = new Set(
    adjustmentGatewayRows
      .filter((a) => a.entry_type === 'CHARGEBACK_REVERSAL')
      .map((a) => a.order_id.trim()),
  );

  for (const adj of adjustmentGatewayRows) {
    const adjType = adj.entry_type as AdjustmentType;
    const utrInfo = utrBankStatus.get(adj.utr_number.trim());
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

    // Flag active unreversed chargeback debit for ops representment workflow
    if (adjType === 'CHARGEBACK_DEBIT' && !chargebackReversalOrders.has(adj.order_id.trim())) {
      const exposure = Math.abs(adj.net_settled_paise);
      const sla = calculateSlaAssignment('CHARGEBACK_DISPUTE', exposure, nowMs, 6.5);
      exceptions.push({
        id: `EXC-CB-${adj.settlement_id}`,
        order_id: adj.order_id,
        utr_numbers: adj.utr_number ? [adj.utr_number] : [],
        gateway: adj.gateway,
        payment_rail: adj.payment_rail,
        card_network: adj.card_network,
        exception_type: 'CHARGEBACK_DISPUTE',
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
        deterministic_reason: `Unreversed customer chargeback debit of ${formatINR(exposure)} (${adj.settlement_id}) deducted from ${adj.gateway.toUpperCase()} payout UTR ${adj.utr_number}. Submit representment evidence before SLA expiry.`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        workflow_status: 'Open',
      });
    }

    // Flag excessive rolling reserve hold (> 2% of merchant order or > ₹10,000 unapproved) or excessive TDS (> 1% statutory 194O)
    if (adjType === 'ROLLING_RESERVE_HOLD' || adjType === 'TDS_194O') {
      const m = merchantByOrder.get(adj.order_id.trim()) ?? null;
      const absAmt = Math.abs(adj.net_settled_paise);
      const isExcessiveTds =
        adjType === 'TDS_194O' &&
        m !== null &&
        absAmt > Math.round((m.gross_amount_paise * 100) / 10000) + tolerance;
      const isExcessiveReserve =
        adjType === 'ROLLING_RESERVE_HOLD' &&
        (m ? absAmt > Math.round((m.gross_amount_paise * 200) / 10000) + tolerance : absAmt > 500000);

      if (isExcessiveTds || isExcessiveReserve) {
        const expectedCap =
          adjType === 'TDS_194O' && m
            ? Math.round((m.gross_amount_paise * 100) / 10000)
            : m
              ? Math.round((m.gross_amount_paise * 200) / 10000)
              : 0;
        const excessPaise = absAmt - expectedCap;
        const sla = calculateSlaAssignment('RESERVE_OR_TDS_VARIANCE', excessPaise, nowMs, 3);
        exceptions.push({
          id: `EXC-ADJ-${adj.settlement_id}`,
          order_id: adj.order_id,
          utr_numbers: adj.utr_number ? [adj.utr_number] : [],
          gateway: adj.gateway,
          payment_rail: adj.payment_rail,
          card_network: adj.card_network,
          exception_type: 'RESERVE_OR_TDS_VARIANCE',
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
              ? `Gateway deducted ${formatINR(absAmt)} TDS u/s 194O vs 1.00% statutory cap (${formatINR(expectedCap)}). Excess deduction: ${formatINR(excessPaise)}.`
              : `Gateway withheld ${formatINR(absAmt)} Rolling Reserve vs 2.00% contractual cap (${formatINR(expectedCap)}). Excess hold: ${formatINR(excessPaise)}.`,
          sla_severity: sla.severity,
          sla_hours: sla.slaHours,
          sla_deadline_at: sla.deadlineIso,
          workflow_status: 'Open',
        });
      }
    }
  }

  // Track which UTRs have already generated a bank-level Leg 2 mismatch exception so batched UTRs aren't duplicated
  const bankMismatchReportedUtrs = new Set<string>();

  // Step B: Process every Merchant order (Leg 1 + Leg 2)
  let ageSeed = 0;
  for (const m of merchantRows) {
    ageSeed += 1;
    const orderId = m.order_id.trim();
    const gwList = gwSalesByOrder.get(orderId) ?? [];
    const { mdrBps, mdrPaise: expectedMdr, gstPaise: expectedGst } = calculateExpectedFeesPaise(
      m.gross_amount_paise,
      m.payment_rail,
      m.card_network,
      m.txn_timestamp,
      rules,
      policy.gstRateBps,
    );
    const expectedNet = m.gross_amount_paise - m.refund_amount_paise - expectedMdr - expectedGst;

    // 1) Missing in Gateway or Timing Cutoff Delay
    if (gwList.length === 0) {
      const txnMs = new Date(m.txn_timestamp).getTime();
      const ageHours = Number.isFinite(txnMs) ? (cutoffMs - txnMs) / (3600 * 1000) : 999;

      if (ageHours <= policy.slaCutoffHours) {
        const sla = calculateSlaAssignment('TIMING_CUTOFF_DELAY', 0, nowMs, 2);
        exceptions.push({
          id: `EXC-TIMING-${orderId}`,
          order_id: orderId,
          utr_numbers: [],
          gateway: m.gateway,
          payment_rail: m.payment_rail,
          card_network: m.card_network,
          exception_type: 'TIMING_CUTOFF_DELAY',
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
          deterministic_reason: `Captured ${ageHours.toFixed(1)}h before cutoff (inside ${policy.slaCutoffHours}h settlement SLA). Retained on timing monitor; pending ${formatINR(expectedNet)}.`,
          sla_severity: sla.severity,
          sla_hours: sla.slaHours,
          sla_deadline_at: sla.deadlineIso,
          workflow_status: 'Open',
        });
      } else {
        const sla = calculateSlaAssignment(
          'MISSING_IN_GATEWAY',
          expectedNet,
          nowMs,
          ageSeed % 2 === 0 ? 9.5 : 5, // create realistic breached + due soon mix
        );
        exceptions.push({
          id: `EXC-MISS-${orderId}`,
          order_id: orderId,
          utr_numbers: [],
          gateway: m.gateway,
          payment_rail: m.payment_rail,
          card_network: m.card_network,
          exception_type: 'MISSING_IN_GATEWAY',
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
          deterministic_reason: `Order captured ${ageHours.toFixed(1)}h before cutoff (exceeds ${policy.slaCutoffHours}h SLA) on ${m.gateway.toUpperCase()} (${m.payment_rail}), missing from gateway settlement file. Unsettled exposure: ${formatINR(expectedNet)}.`,
          sla_severity: sla.severity,
          sla_hours: sla.slaHours,
          sla_deadline_at: sla.deadlineIso,
          workflow_status: 'Open',
        });
      }
      continue;
    }

    // 2) Duplicate Debit
    if (gwList.length > 1) {
      const actualMdr = gwList.reduce((s, r) => s + r.mdr_fee_paise, 0);
      const actualGst = gwList.reduce((s, r) => s + r.gst_on_mdr_paise, 0);
      const actualNet = gwList.reduce((s, r) => s + r.net_settled_paise, 0);
      const variance = actualNet - expectedNet;
      const utrs = gwList.map((r) => r.utr_number).filter(Boolean);
      const bankRecs = utrs.flatMap((u) => bankByUtr.get(u) ?? []);
      const bankCredited = bankRecs.reduce((s, b) => s + b.credit_paise - b.debit_paise, 0);
      const sla = calculateSlaAssignment('DUPLICATE_DEBIT', Math.abs(variance), nowMs, 4.5);

      exceptions.push({
        id: `EXC-DUP-${orderId}`,
        order_id: orderId,
        utr_numbers: utrs,
        gateway: gwList[0].gateway,
        payment_rail: m.payment_rail,
        card_network: m.card_network,
        exception_type: 'DUPLICATE_DEBIT',
        applied_mdr_bps: mdrBps,
        merchant_record: m,
        gateway_records: gwList,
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
        deterministic_reason: `Order settled ${gwList.length} times across distinct UTRs (${utrs.join(', ')}). Total gateway net ${formatINR(actualNet)} vs expected ${formatINR(expectedNet)} (${formatSignedINR(variance)}).`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        workflow_status: 'Open',
      });
      continue;
    }

    // Single gateway SALE row matched to merchant order
    const gw = gwList[0];
    const grossDiff = gw.gross_amount_paise - m.gross_amount_paise;
    const refundDiff = gw.refund_amount_paise - m.refund_amount_paise;
    const feeDiff = expectedMdr + expectedGst - (gw.mdr_fee_paise + gw.gst_on_mdr_paise);
    const netVariance = gw.net_settled_paise - expectedNet;
    const utrInfo = utrBankStatus.get(gw.utr_number.trim());

    // 3) Gross or Refund Amount Mismatch
    if (Math.abs(grossDiff) > tolerance || Math.abs(refundDiff) > tolerance) {
      const sla = calculateSlaAssignment('AMOUNT_MISMATCH', Math.abs(netVariance), nowMs, 3.5);
      exceptions.push({
        id: `EXC-AMT-${orderId}`,
        order_id: orderId,
        utr_numbers: gw.utr_number ? [gw.utr_number] : [],
        gateway: gw.gateway,
        payment_rail: m.payment_rail,
        card_network: m.card_network,
        exception_type: 'AMOUNT_MISMATCH',
        applied_mdr_bps: mdrBps,
        merchant_record: m,
        gateway_records: [gw],
        bank_records: utrInfo?.bankRecords ?? [],
        expected_mdr_paise: expectedMdr,
        expected_gst_paise: expectedGst,
        expected_net_paise: expectedNet,
        actual_mdr_paise: gw.mdr_fee_paise,
        actual_gst_paise: gw.gst_on_mdr_paise,
        actual_net_settled_paise: gw.net_settled_paise,
        bank_credited_paise: utrInfo?.bankCreditPaise ?? 0,
        fee_variance_paise: feeDiff,
        bank_variance_paise: 0,
        financial_variance_paise: netVariance,
        exposure_paise: Math.abs(netVariance),
        pending_timing_paise: 0,
        deterministic_reason: `Gross/Refund mismatch: Merchant gross ${formatINR(m.gross_amount_paise)} / refund ${formatINR(m.refund_amount_paise)} vs Gateway gross ${formatINR(gw.gross_amount_paise)} / refund ${formatINR(gw.refund_amount_paise)}. Net variance: ${formatSignedINR(netVariance)}.`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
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
      const sla = calculateSlaAssignment('FEE_OR_GST_VARIANCE', Math.abs(netVariance), nowMs, 4);
      exceptions.push({
        id: `EXC-FEE-${orderId}`,
        order_id: orderId,
        utr_numbers: gw.utr_number ? [gw.utr_number] : [],
        gateway: gw.gateway,
        payment_rail: m.payment_rail,
        card_network: m.card_network,
        exception_type: 'FEE_OR_GST_VARIANCE',
        applied_mdr_bps: mdrBps,
        merchant_record: m,
        gateway_records: [gw],
        bank_records: utrInfo?.bankRecords ?? [],
        expected_mdr_paise: expectedMdr,
        expected_gst_paise: expectedGst,
        expected_net_paise: expectedNet,
        actual_mdr_paise: gw.mdr_fee_paise,
        actual_gst_paise: gw.gst_on_mdr_paise,
        actual_net_settled_paise: gw.net_settled_paise,
        bank_credited_paise: utrInfo?.bankCreditPaise ?? 0,
        fee_variance_paise: feeDiff,
        bank_variance_paise: 0,
        financial_variance_paise: netVariance,
        exposure_paise: Math.abs(netVariance),
        pending_timing_paise: 0,
        deterministic_reason: `Fee/GST variance on ${m.payment_rail} (${m.card_network}, rule ${(mdrBps / 100).toFixed(2)}%): Expected MDR ${formatINR(expectedMdr)} + GST ${formatINR(expectedGst)} vs Gateway MDR ${formatINR(gw.mdr_fee_paise)} + GST ${formatINR(gw.gst_on_mdr_paise)}. Net impact: ${formatSignedINR(netVariance)}.`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        workflow_status: 'Open',
      });
      continue;
    }

    // 5) Leg 2: Bank Statement Verification by UTR
    if (utrInfo && utrInfo.status === 'MISSING') {
      const sla = calculateSlaAssignment('BANK_CREDIT_MISSING', gw.net_settled_paise, nowMs, 5.2);
      exceptions.push({
        id: `EXC-BANKMISS-${orderId}`,
        order_id: orderId,
        utr_numbers: [gw.utr_number],
        gateway: gw.gateway,
        payment_rail: m.payment_rail,
        card_network: m.card_network,
        exception_type: 'BANK_CREDIT_MISSING',
        applied_mdr_bps: mdrBps,
        merchant_record: m,
        gateway_records: [gw],
        bank_records: [],
        expected_mdr_paise: expectedMdr,
        expected_gst_paise: expectedGst,
        expected_net_paise: expectedNet,
        actual_mdr_paise: gw.mdr_fee_paise,
        actual_gst_paise: gw.gst_on_mdr_paise,
        actual_net_settled_paise: gw.net_settled_paise,
        bank_credited_paise: 0,
        fee_variance_paise: 0,
        bank_variance_paise: -gw.net_settled_paise,
        financial_variance_paise: -gw.net_settled_paise,
        exposure_paise: gw.net_settled_paise,
        pending_timing_paise: 0,
        deterministic_reason: `Leg 1 matched, but Gateway UTR ${gw.utr_number} (${formatINR(gw.net_settled_paise)} on ${gw.gateway.toUpperCase()}) has NO matching credit in the bank statement. Cash not landed.`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        workflow_status: 'Open',
      });
      continue;
    }

    if (utrInfo && utrInfo.status === 'MISMATCH' && !bankMismatchReportedUtrs.has(gw.utr_number.trim())) {
      bankMismatchReportedUtrs.add(gw.utr_number.trim());
      const bankVar = utrInfo.variancePaise;
      const sla = calculateSlaAssignment('BANK_AMOUNT_MISMATCH', Math.abs(bankVar), nowMs, 6.8);
      exceptions.push({
        id: `EXC-BANKAMT-${orderId}`,
        order_id: orderId,
        utr_numbers: [gw.utr_number],
        gateway: gw.gateway,
        payment_rail: m.payment_rail,
        card_network: m.card_network,
        exception_type: 'BANK_AMOUNT_MISMATCH',
        applied_mdr_bps: mdrBps,
        merchant_record: m,
        gateway_records: [gw],
        bank_records: utrInfo.bankRecords,
        expected_mdr_paise: expectedMdr,
        expected_gst_paise: expectedGst,
        expected_net_paise: expectedNet,
        actual_mdr_paise: gw.mdr_fee_paise,
        actual_gst_paise: gw.gst_on_mdr_paise,
        actual_net_settled_paise: gw.net_settled_paise,
        bank_credited_paise: utrInfo.bankCreditPaise,
        fee_variance_paise: 0,
        bank_variance_paise: bankVar,
        financial_variance_paise: bankVar,
        exposure_paise: Math.abs(bankVar),
        pending_timing_paise: 0,
        deterministic_reason: `Gateway UTR ${gw.utr_number} reported payout ${formatINR(utrInfo.expectedUtrPaise)}, but bank statement credited ${formatINR(utrInfo.bankCreditPaise)}. Bank short/excess variance: ${formatSignedINR(bankVar)}.`,
        sla_severity: sla.severity,
        sla_hours: sla.slaHours,
        sla_deadline_at: sla.deadlineIso,
        workflow_status: 'Open',
      });
      continue;
    }

    // Verified 3-Way Match!
    const bankFirst = utrInfo?.bankRecords[0];
    matched.push({
      order_id: orderId,
      merchant_txn_id: m.merchant_txn_id,
      settlement_id: gw.settlement_id,
      utr_number: gw.utr_number,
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
      actual_net_settled_paise: gw.net_settled_paise,
      variance_paise: netVariance,
      bank_txn_id: bankFirst?.bank_txn_id ?? 'BATCH-VERIFIED',
      bank_value_date: bankFirst?.value_date ?? gw.settlement_date,
      bank_utr_credit_paise: utrInfo?.bankCreditPaise ?? gw.net_settled_paise,
      three_way_verified: utrInfo?.status === 'VERIFIED',
      txn_timestamp: m.txn_timestamp,
      settlement_date: gw.settlement_date,
    });
  }

  // Step C: Orphan Gateway SALE rows (present in gateway, missing in merchant ledger)
  for (const [orderId, gwList] of gwSalesByOrder.entries()) {
    if (merchantByOrder.has(orderId)) continue;
    const gw = gwList[0];
    const totalSettled = gwList.reduce((s, r) => s + r.net_settled_paise, 0);
    const utrs = gwList.map((r) => r.utr_number).filter(Boolean);
    const bankRecs = utrs.flatMap((u) => bankByUtr.get(u) ?? []);
    const bankCredited = bankRecs.reduce((s, b) => s + b.credit_paise - b.debit_paise, 0);
    const sla = calculateSlaAssignment('ORPHAN_IN_GATEWAY', Math.abs(totalSettled), nowMs, 2.5);

    exceptions.push({
      id: `EXC-ORPHAN-${orderId}`,
      order_id: orderId,
      utr_numbers: utrs,
      gateway: gw.gateway,
      payment_rail: gw.payment_rail,
      card_network: gw.card_network,
      exception_type: 'ORPHAN_IN_GATEWAY',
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
      deterministic_reason: `Gateway settled ${formatINR(totalSettled)} via UTR ${utrs.join(', ')} on ${gw.gateway.toUpperCase()}, but order_id ${orderId} does not exist in merchant ledger (likely dropped payment webhook).`,
      sla_severity: sla.severity,
      sla_hours: sla.slaHours,
      sla_deadline_at: sla.deadlineIso,
      workflow_status: 'Open',
    });
  }

  // Step D: Unmatched Bank Credits (Bank UTR not present in Gateway settlement report)
  for (const [utr, bList] of bankByUtr.entries()) {
    if (gwRowsByUtr.has(utr)) continue;
    const creditPaise = bList.reduce((s, b) => s + b.credit_paise - b.debit_paise, 0);
    if (creditPaise <= 0) continue;
    const sla = calculateSlaAssignment('UNMATCHED_BANK_CREDIT', creditPaise, nowMs, 5);
    const pseudoOrderId = `BANK-${bList[0].bank_txn_id}`;

    exceptions.push({
      id: `EXC-BANKUNM-${utr}`,
      order_id: pseudoOrderId,
      utr_numbers: [utr],
      gateway: 'custom',
      payment_rail: 'NetBanking',
      card_network: 'standard',
      exception_type: 'UNMATCHED_BANK_CREDIT',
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

  // Compute Summary KPIs & 3-Way Cash Bridge
  const totalMerchantGrossPaise = merchantRows.reduce((s, m) => s + m.gross_amount_paise, 0);
  const totalMerchantExpectedNetPaise = merchantRows.reduce((s, m) => {
    const { mdrPaise, gstPaise } = calculateExpectedFeesPaise(
      m.gross_amount_paise,
      m.payment_rail,
      m.card_network,
      m.txn_timestamp,
      rules,
      policy.gstRateBps,
    );
    return s + (m.gross_amount_paise - m.refund_amount_paise - mdrPaise - gstPaise);
  }, 0);

  const totalGatewaySalesNetPaise = saleGatewayRows.reduce((s, g) => s + g.net_settled_paise, 0);
  const totalAdjustmentsNetPaise = adjustmentGatewayRows.reduce(
    (s, a) => s + a.net_settled_paise,
    0,
  );
  const totalGatewayNetSettledPaise = totalGatewaySalesNetPaise + totalAdjustmentsNetPaise;
  const totalBankCreditedPaise = bankRows.reduce(
    (s, b) => s + b.credit_paise - b.debit_paise,
    0,
  );

  const leg1VariancePaise = totalGatewaySalesNetPaise - totalMerchantExpectedNetPaise;
  const leg2BankVariancePaise = totalBankCreditedPaise - totalGatewayNetSettledPaise;
  const netFinancialVariancePaise = exceptions.reduce((s, e) => s + e.financial_variance_paise, 0);
  const grossExposurePaise = exceptions.reduce((s, e) => s + e.exposure_paise, 0);

  const threeWayVerifiedCount = matched.filter((m) => m.three_way_verified).length;
  const autoMatchRatePct =
    merchantRows.length > 0 ? (matched.length / merchantRows.length) * 100 : 0;
  const threeWayRatePct =
    merchantRows.length > 0 ? (threeWayVerifiedCount / merchantRows.length) * 100 : 0;

  const byCategory: CategoryBreakdown[] = ALL_EXCEPTION_TYPES.map((type) => {
    const items = exceptions.filter((e) => e.exception_type === type);
    return {
      type,
      label: EXCEPTION_LABELS[type],
      count: items.length,
      exposurePaise: items.reduce((s, e) => s + e.exposure_paise, 0),
      pendingTimingPaise: items.reduce((s, e) => s + e.pending_timing_paise, 0),
    };
  });

  const byRail: RailSummary[] = ALL_RAILS.map((rail) => {
    const rOrders = merchantRows.filter((m) => m.payment_rail === rail);
    const rMatched = matched.filter((m) => m.payment_rail === rail);
    const rExc = exceptions.filter((e) => e.payment_rail === rail);
    return {
      rail,
      orderCount: rOrders.length,
      matchedCount: rMatched.length,
      matchedPct: rOrders.length > 0 ? (rMatched.length / rOrders.length) * 100 : 0,
      grossVolumePaise: rOrders.reduce((s, m) => s + m.gross_amount_paise, 0),
      feeVariancePaise: rExc.reduce((s, e) => s + e.fee_variance_paise, 0),
      openExceptions: rExc.filter(
        (e) => e.workflow_status !== 'Resolved' && e.workflow_status !== 'Written Off',
      ).length,
    };
  });

  const byGateway: GatewaySummary[] = ALL_GATEWAYS.map((gw) => {
    const gSales = saleGatewayRows.filter((r) => r.gateway === gw);
    const gAdj = adjustmentGatewayRows.filter((r) => r.gateway === gw);
    const gExc = exceptions.filter((e) => e.gateway === gw);
    return {
      gateway: gw,
      settlementCount: gSales.length + gAdj.length,
      netSettledPaise: gSales.reduce((s, r) => s + r.net_settled_paise, 0),
      adjustmentsPaise: gAdj.reduce((s, r) => s + r.net_settled_paise, 0),
      openExceptions: gExc.filter(
        (e) => e.workflow_status !== 'Resolved' && e.workflow_status !== 'Written Off',
      ).length,
    };
  }).filter((g) => g.settlementCount > 0 || g.openExceptions > 0);

  return {
    matched,
    exceptions,
    adjustments,
    cutoffIso,
    summary: {
      totalMerchantOrders: merchantRows.length,
      totalGatewayRows: gatewayRows.length,
      totalBankRows: bankRows.length,
      totalMerchantGrossPaise,
      totalMerchantExpectedNetPaise,
      totalGatewayNetSettledPaise,
      totalAdjustmentsNetPaise,
      totalBankCreditedPaise,
      leg1VariancePaise,
      leg2BankVariancePaise,
      netFinancialVariancePaise,
      grossExposurePaise,
      matchedCount: matched.length,
      threeWayVerifiedCount,
      autoMatchRatePct,
      threeWayRatePct,
      totalExceptionsCount: exceptions.length,
      openExceptionsCount: exceptions.length,
      p0HighCount: exceptions.filter((e) => e.sla_severity === 'P0' || e.sla_severity === 'P1')
        .length,
      byCategory,
      byRail,
      byGateway,
    },
  };
}
