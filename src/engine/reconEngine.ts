import {
  CategorySummary,
  EXCEPTION_CATEGORIES,
  EXCEPTION_CATEGORY_LABELS,
  ExpectedFeeCalc,
  GatewaySettlementRow,
  MatchedRecord,
  MerchantLedgerRow,
  PAYMENT_RAILS,
  PaymentRail,
  RailSummary,
  ReconException,
  ReconResult,
  ReconRules,
} from '../types/recon';
import { formatINR, formatSignedINR } from '../utils/formatters';

/**
 * Pure deterministic integer-paise calculation for contracted MDR, 18% GST on MDR,
 * and expected net settlement.
 * Never uses floating-point rupee division during subtraction or addition.
 */
export function calculateExpectedFeesPaise(
  grossPaise: number,
  refundPaise: number,
  rail: PaymentRail,
  rules: ReconRules
): ExpectedFeeCalc {
  const contractedMdrPct = rules.mdrRatesPct[rail] ?? 0;
  // Scale percentage by 10,000 -> integer basis-point-hundredths to avoid IEEE-754 drift
  const mdrScaled = Math.round(contractedMdrPct * 10000);
  const expectedMdrPaise = Math.round((grossPaise * mdrScaled) / 1_000_000);

  const gstScaled = Math.round(rules.gstOnMdrPct * 10000);
  const expectedGstPaise = Math.round((expectedMdrPaise * gstScaled) / 1_000_000);

  const expectedNetPaise =
    grossPaise - refundPaise - expectedMdrPaise - expectedGstPaise;

  return {
    contractedMdrPct,
    expectedMdrPaise,
    expectedGstPaise,
    expectedNetPaise,
  };
}

/**
 * Derives a deterministic settlement-batch reference cutoff timestamp from the dataset
 * (09:00 IST on the morning after the latest transaction/settlement date), unless explicitly passed.
 */
export function deriveReferenceTimestamp(
  merchantRows: MerchantLedgerRow[],
  gatewayRows: GatewaySettlementRow[]
): string {
  let maxMs = 0;
  for (const m of merchantRows) {
    const ms = Date.parse(m.txn_timestamp);
    if (!Number.isNaN(ms) && ms > maxMs) maxMs = ms;
  }
  for (const g of gatewayRows) {
    const ms = Date.parse(g.settlement_date);
    if (!Number.isNaN(ms) && ms > maxMs) maxMs = ms;
  }
  if (maxMs === 0) {
    return '2026-12-30T09:00:00+05:30';
  }
  // Convert max timestamp to IST calendar date and set cutoff to next morning 09:00 IST
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(maxMs + istOffsetMs);
  const year = istDate.getUTCFullYear();
  const month = istDate.getUTCMonth();
  const day = istDate.getUTCDate();
  const nextMorningIstUtcMs = Date.UTC(year, month, day + 1, 9, 0, 0) - istOffsetMs;
  const nextDate = new Date(nextMorningIstUtcMs + istOffsetMs);
  const yyyy = nextDate.getUTCFullYear();
  const mm = String(nextDate.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(nextDate.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T09:00:00+05:30`;
}

/**
 * Pure deterministic reconciliation engine.
 * Computes all matching, fee/GST validations, variance totals, and anomaly classifications
 * exclusively in integer paise without any AI/LLM involvement.
 */
export function runDeterministicReconciliation(
  merchantRows: MerchantLedgerRow[],
  gatewayRows: GatewaySettlementRow[],
  rules: ReconRules,
  explicitReferenceTimestamp?: string
): ReconResult {
  const referenceTimestamp =
    explicitReferenceTimestamp ?? deriveReferenceTimestamp(merchantRows, gatewayRows);
  const refMs = Date.parse(referenceTimestamp);
  const tolerance = Math.max(0, Math.round(rules.roundingTolerancePaise));

  const merchantByOrder = new Map<string, MerchantLedgerRow>();
  for (const row of merchantRows) {
    merchantByOrder.set(row.order_id, row);
  }

  const gatewayByOrder = new Map<string, GatewaySettlementRow[]>();
  for (const row of gatewayRows) {
    const existing = gatewayByOrder.get(row.order_id);
    if (existing) {
      existing.push(row);
    } else {
      gatewayByOrder.set(row.order_id, [row]);
    }
  }

  const matched: MatchedRecord[] = [];
  const exceptions: ReconException[] = [];

  // 1. Reconcile every Merchant Order against Gateway Settlements
  for (const m of merchantRows) {
    const expectedCalc = calculateExpectedFeesPaise(
      m.gross_amount_paise,
      m.refund_amount_paise,
      m.payment_rail,
      rules
    );
    const gwList = gatewayByOrder.get(m.order_id) ?? [];
    const txnMs = Date.parse(m.txn_timestamp);
    const ageHours =
      !Number.isNaN(refMs) && !Number.isNaN(txnMs)
        ? Math.max(0, Math.round(((refMs - txnMs) / (1000 * 60 * 60)) * 10) / 10)
        : null;

    // Case A: Missing from gateway settlement report
    if (gwList.length === 0) {
      const withinCutoff = ageHours !== null && ageHours <= rules.slaCutoffHours;
      if (withinCutoff) {
        exceptions.push({
          id: `EX-${m.order_id}`,
          orderId: m.order_id,
          category: 'TIMING_CUTOFF_DELAY',
          paymentRail: m.payment_rail,
          merchantRow: m,
          gatewayRows: [],
          expectedCalc,
          financialVariancePaise: 0,
          exposurePaise: 0,
          pendingSettlementPaise: expectedCalc.expectedNetPaise,
          mdrVariancePaise: 0,
          gstVariancePaise: 0,
          grossDiffPaise: 0,
          refundDiffPaise: 0,
          deterministicReason: `Late-cycle capture (${ageHours}h elapsed) still inside ${rules.slaCutoffHours}h settlement SLA cutoff. Pending expected net ${formatINR(expectedCalc.expectedNetPaise)} monitored for next T+1 batch.`,
          txnTimestamp: m.txn_timestamp,
          ageHours,
        });
      } else {
        exceptions.push({
          id: `EX-${m.order_id}`,
          orderId: m.order_id,
          category: 'MISSING_IN_GATEWAY',
          paymentRail: m.payment_rail,
          merchantRow: m,
          gatewayRows: [],
          expectedCalc,
          financialVariancePaise: -expectedCalc.expectedNetPaise,
          exposurePaise: expectedCalc.expectedNetPaise,
          pendingSettlementPaise: 0,
          mdrVariancePaise: 0,
          gstVariancePaise: 0,
          grossDiffPaise: -m.gross_amount_paise,
          refundDiffPaise: -m.refund_amount_paise,
          deterministicReason: `Captured order (${ageHours !== null ? `${ageHours}h elapsed` : 'past SLA'}) exceeded ${rules.slaCutoffHours}h settlement cutoff with zero gateway payout rows. Shortfall: ${formatINR(expectedCalc.expectedNetPaise)}.`,
          txnTimestamp: m.txn_timestamp,
          ageHours,
        });
      }
      continue;
    }

    // Case B: Duplicate settlement rows for same order_id
    if (gwList.length > 1) {
      const totalGwSettled = gwList.reduce((sum, g) => sum + g.net_settled_paise, 0);
      const totalGwMdr = gwList.reduce((sum, g) => sum + g.mdr_fee_paise, 0);
      const totalGwGst = gwList.reduce((sum, g) => sum + g.gst_on_mdr_paise, 0);
      const variancePaise = totalGwSettled - expectedCalc.expectedNetPaise;
      const utrList = gwList.map((g) => g.utr_number).join(', ');

      exceptions.push({
        id: `EX-${m.order_id}`,
        orderId: m.order_id,
        category: 'DUPLICATE_DEBIT',
        paymentRail: m.payment_rail,
        merchantRow: m,
        gatewayRows: gwList,
        expectedCalc,
        financialVariancePaise: variancePaise,
        exposurePaise: Math.abs(variancePaise),
        pendingSettlementPaise: 0,
        mdrVariancePaise: totalGwMdr - expectedCalc.expectedMdrPaise,
        gstVariancePaise: totalGwGst - expectedCalc.expectedGstPaise,
        grossDiffPaise:
          gwList.reduce((sum, g) => sum + g.gross_amount_paise, 0) - m.gross_amount_paise,
        refundDiffPaise:
          gwList.reduce((sum, g) => sum + g.refund_amount_paise, 0) - m.refund_amount_paise,
        deterministicReason: `Order settled ${gwList.length} times in gateway report under distinct UTRs (${utrList}). Total settled ${formatINR(totalGwSettled)} vs expected ${formatINR(expectedCalc.expectedNetPaise)} (${formatSignedINR(variancePaise)}).`,
        txnTimestamp: m.txn_timestamp,
        ageHours,
      });
      continue;
    }

    // Case C: Single gateway row — check gross/refund mismatch, then MDR/GST/net variance
    const gw = gwList[0];
    const grossDiffPaise = gw.gross_amount_paise - m.gross_amount_paise;
    const refundDiffPaise = gw.refund_amount_paise - m.refund_amount_paise;
    const mdrVariancePaise = gw.mdr_fee_paise - expectedCalc.expectedMdrPaise;
    const gstVariancePaise = gw.gst_on_mdr_paise - expectedCalc.expectedGstPaise;
    const netVariancePaise = gw.net_settled_paise - expectedCalc.expectedNetPaise;

    if (
      Math.abs(grossDiffPaise) > tolerance ||
      Math.abs(refundDiffPaise) > tolerance
    ) {
      const reasons: string[] = [];
      if (Math.abs(grossDiffPaise) > tolerance) {
        reasons.push(
          `Gross capture diff ${formatSignedINR(grossDiffPaise)} (Merchant ${formatINR(m.gross_amount_paise)} vs Gateway ${formatINR(gw.gross_amount_paise)})`
        );
      }
      if (Math.abs(refundDiffPaise) > tolerance) {
        reasons.push(
          `Refund diff ${formatSignedINR(refundDiffPaise)} (Merchant ${formatINR(m.refund_amount_paise)} vs Gateway ${formatINR(gw.refund_amount_paise)})`
        );
      }

      exceptions.push({
        id: `EX-${m.order_id}`,
        orderId: m.order_id,
        category: 'AMOUNT_MISMATCH',
        paymentRail: m.payment_rail,
        merchantRow: m,
        gatewayRows: [gw],
        expectedCalc,
        financialVariancePaise: netVariancePaise,
        exposurePaise: Math.abs(netVariancePaise),
        pendingSettlementPaise: 0,
        mdrVariancePaise,
        gstVariancePaise,
        grossDiffPaise,
        refundDiffPaise,
        deterministicReason: `${reasons.join('; ')}. Net settlement variance: ${formatSignedINR(netVariancePaise)}.`,
        txnTimestamp: m.txn_timestamp,
        ageHours,
      });
      continue;
    }

    if (
      Math.abs(mdrVariancePaise) > tolerance ||
      Math.abs(gstVariancePaise) > tolerance ||
      Math.abs(netVariancePaise) > tolerance
    ) {
      const parts: string[] = [];
      if (Math.abs(mdrVariancePaise) > tolerance) {
        const effectiveMdrPct =
          m.gross_amount_paise > 0
            ? (gw.mdr_fee_paise / m.gross_amount_paise) * 100
            : 0;
        parts.push(
          `MDR charged ${formatINR(gw.mdr_fee_paise)} (${effectiveMdrPct.toFixed(2)}%) vs contracted ${formatINR(expectedCalc.expectedMdrPaise)} (${expectedCalc.contractedMdrPct.toFixed(2)}%)`
        );
      }
      if (Math.abs(gstVariancePaise) > tolerance) {
        parts.push(
          `GST on MDR charged ${formatINR(gw.gst_on_mdr_paise)} vs expected ${formatINR(expectedCalc.expectedGstPaise)} (${rules.gstOnMdrPct.toFixed(1)}%)`
        );
      }
      if (parts.length === 0) {
        parts.push(
          `Gateway net settled ${formatINR(gw.net_settled_paise)} differs from calculated expected net ${formatINR(expectedCalc.expectedNetPaise)}`
        );
      }

      exceptions.push({
        id: `EX-${m.order_id}`,
        orderId: m.order_id,
        category: 'FEE_OR_GST_VARIANCE',
        paymentRail: m.payment_rail,
        merchantRow: m,
        gatewayRows: [gw],
        expectedCalc,
        financialVariancePaise: netVariancePaise,
        exposurePaise: Math.abs(netVariancePaise),
        pendingSettlementPaise: 0,
        mdrVariancePaise,
        gstVariancePaise,
        grossDiffPaise: 0,
        refundDiffPaise: 0,
        deterministicReason: `${parts.join('; ')}. Net settlement variance: ${formatSignedINR(netVariancePaise)}.`,
        txnTimestamp: m.txn_timestamp,
        ageHours,
      });
      continue;
    }

    // Exact match within rounding tolerance
    matched.push({
      orderId: m.order_id,
      merchantRow: m,
      gatewayRow: gw,
      expectedCalc,
      netVariancePaise,
    });
  }

  // 2. Detect Orphan Gateway Settlements (present in gateway report, absent from merchant ledger)
  for (const [orderId, gwList] of gatewayByOrder.entries()) {
    if (merchantByOrder.has(orderId)) continue;
    const totalSettled = gwList.reduce((sum, g) => sum + g.net_settled_paise, 0);
    const totalMdr = gwList.reduce((sum, g) => sum + g.mdr_fee_paise, 0);
    const totalGst = gwList.reduce((sum, g) => sum + g.gst_on_mdr_paise, 0);
    const first = gwList[0];

    exceptions.push({
      id: `EX-${orderId}`,
      orderId,
      category: 'ORPHAN_IN_GATEWAY',
      paymentRail: first.payment_rail,
      merchantRow: null,
      gatewayRows: gwList,
      expectedCalc: null,
      financialVariancePaise: totalSettled,
      exposurePaise: Math.abs(totalSettled),
      pendingSettlementPaise: 0,
      mdrVariancePaise: totalMdr,
      gstVariancePaise: totalGst,
      grossDiffPaise: gwList.reduce((sum, g) => sum + g.gross_amount_paise, 0),
      refundDiffPaise: gwList.reduce((sum, g) => sum + g.refund_amount_paise, 0),
      deterministicReason: `Gateway settled ${formatINR(totalSettled)} under UTR ${gwList.map((g) => g.utr_number).join(', ')} with no corresponding merchant ledger order (likely dropped payment webhook).`,
      txnTimestamp: first.settlement_date,
      ageHours: null,
    });
  }

  // Sort exceptions deterministically by exposure descending, then orderId
  exceptions.sort((a, b) => {
    if (b.exposurePaise !== a.exposurePaise) {
      return b.exposurePaise - a.exposurePaise;
    }
    return a.orderId.localeCompare(b.orderId);
  });

  // 3. Aggregate KPI Summaries in Integer Paise
  let totalMerchantVolumePaise = 0;
  let totalExpectedNetPaise = 0;
  for (const m of merchantRows) {
    totalMerchantVolumePaise += m.gross_amount_paise;
    const calc = calculateExpectedFeesPaise(
      m.gross_amount_paise,
      m.refund_amount_paise,
      m.payment_rail,
      rules
    );
    totalExpectedNetPaise += calc.expectedNetPaise;
  }

  let totalGatewaySettledPaise = 0;
  for (const g of gatewayRows) {
    totalGatewaySettledPaise += g.net_settled_paise;
  }

  let netFinancialVariancePaise = 0;
  let totalFinancialExposurePaise = 0;
  for (const ex of exceptions) {
    netFinancialVariancePaise += ex.financialVariancePaise;
    totalFinancialExposurePaise += ex.exposurePaise;
  }

  const totalMerchantOrders = merchantRows.length;
  const autoMatchRatePct =
    totalMerchantOrders > 0 ? (matched.length / totalMerchantOrders) * 100 : 0;

  // 4. Category Breakdown across all 6 exception types
  const categoryBreakdown: CategorySummary[] = EXCEPTION_CATEGORIES.map((cat) => {
    const items = exceptions.filter((e) => e.category === cat);
    return {
      category: cat,
      label: EXCEPTION_CATEGORY_LABELS[cat],
      count: items.length,
      exposurePaise: items.reduce((s, e) => s + e.exposurePaise, 0),
      pendingPaise: items.reduce((s, e) => s + e.pendingSettlementPaise, 0),
    };
  });

  // 5. Payment Rail Summary
  const railSummary: RailSummary[] = PAYMENT_RAILS.map((rail) => {
    const railMerchant = merchantRows.filter((m) => m.payment_rail === rail);
    const railMatched = matched.filter((m) => m.merchantRow.payment_rail === rail);
    const railGateway = gatewayRows.filter((g) => g.payment_rail === rail);
    const railExceptions = exceptions.filter((e) => e.paymentRail === rail);

    const feeVariancePaise = railExceptions
      .filter((e) => e.category === 'FEE_OR_GST_VARIANCE')
      .reduce((sum, e) => sum + e.financialVariancePaise, 0);

    return {
      rail,
      merchantCount: railMerchant.length,
      matchedCount: railMatched.length,
      matchedPct:
        railMerchant.length > 0
          ? (railMatched.length / railMerchant.length) * 100
          : 0,
      volumePaise: railMerchant.reduce((sum, m) => sum + m.gross_amount_paise, 0),
      settledPaise: railGateway.reduce((sum, g) => sum + g.net_settled_paise, 0),
      feeVariancePaise,
      openExceptionsCount: railExceptions.length,
    };
  });

  return {
    matched,
    exceptions,
    referenceTimestamp,
    summary: {
      totalMerchantOrders,
      totalGatewayRows: gatewayRows.length,
      totalMerchantVolumePaise,
      totalExpectedNetPaise,
      totalGatewaySettledPaise,
      netFinancialVariancePaise,
      totalFinancialExposurePaise,
      autoMatchRatePct,
      matchedCount: matched.length,
      totalExceptionsCount: exceptions.length,
    },
    categoryBreakdown,
    railSummary,
  };
}
