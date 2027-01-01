import {
  businessDaysBetween,
  diffCalendarDays,
  isWithinGraceWindow,
  type TenantBankingCalendar,
} from './calendar';
import { computeExpectedFees, selectBestFeeRule, type FeeRule } from './fees';
import { absBigInt, formatMoney } from './money';
import {
  gatewayDisplayName,
  normalizeUtr,
  type BankStatement,
  type CurrencyCode,
  type DiagnosticReport,
  type ExceptionType,
  type GatewayId,
  type GatewaySettlement,
  type MerchantOrder,
  type ReconException,
  type Severity,
  type SuggestedMatchCandidate,
  type SwitchAttempt,
} from './types';

export interface MatcherConfig {
  orgId: string;
  asOfDate: string;
  defaultCurrency: CurrencyCode;
  bankToleranceMinor: bigint;
  fuzzyAmountToleranceMinor: bigint;
  fuzzyDateWindowDays: number;
}

export function defaultMatcherConfig(orgId: string, asOfDate: string): MatcherConfig {
  return {
    orgId,
    asOfDate,
    defaultCurrency: 'INR',
    bankToleranceMinor: 100n,
    fuzzyAmountToleranceMinor: 100n,
    fuzzyDateWindowDays: 3,
  };
}

export interface UtrClearingState {
  key: string;
  gateway: GatewayId;
  utrNumber: string;
  currency: CurrencyCode;
  firstSeenDate: string;
  expectedPgNetMinor: bigint;
  confirmedBankMinor: bigint;
  appliedPgEntryIds: string[];
  appliedBankEntryIds: string[];
  hasNegativeCarryForward: boolean;
  bankVerified: boolean;
}

export interface ReconBatchCheckpoint {
  checkpointId: string;
  orgId: string;
  cutoffDate: string;
  currency: CurrencyCode;
  totalOrders: number;
  fourWayVerifiedOrders: number;
  switchAttemptsChecked: number;
  pgEntriesChecked: number;
  bankLinesChecked: number;
  openExceptions: number;
  suggestedMatchesPending: number;
  receivableAtRiskMinor: bigint;
  unallocatedCashLiabilityMinor: bigint;
}

export interface OrderFourWayGraph {
  order: MerchantOrder;
  switchAttempts: SwitchAttempt[];
  gatewayEntries: GatewaySettlement[];
  linkedUtrs: string[];
}

export interface ReconciliationOutput {
  checkpoint: ReconBatchCheckpoint;
  graphs: OrderFourWayGraph[];
  exceptions: ReconException[];
  suggestedMatches: SuggestedMatchCandidate[];
  utrStates: UtrClearingState[];
}

export function runFourWayReconciliation(
  config: MatcherConfig,
  calendar: TenantBankingCalendar,
  feeRules: FeeRule[],
  orders: MerchantOrder[],
  switchAttempts: SwitchAttempt[],
  pgEntries: GatewaySettlement[],
  bankStatements: BankStatement[],
): ReconciliationOutput {
  const nowIso = new Date().toISOString();
  const exceptions: ReconException[] = [];
  const suggestedMatches: SuggestedMatchCandidate[] = [];
  let excSeq = 1;
  const nextExcId = () => `exc-${String(excSeq++).padStart(4, '0')}`;

  // Step 0: Stage bank statements by normalized UTR and build composite (gateway, utr) clearing states
  const bankByUtr = new Map<string, BankStatement[]>();
  const claimedBankUtrs = new Set<string>();
  for (const stmt of bankStatements) {
    const utr = normalizeUtr(stmt.utrNumber);
    if (!utr) continue;
    const list = bankByUtr.get(utr) ?? [];
    list.push(stmt);
    bankByUtr.set(utr, list);
  }

  const utrStateMap = new Map<string, UtrClearingState>();
  for (const pg of pgEntries) {
    const utr = normalizeUtr(pg.utrNumber);
    if (!utr) continue;
    const compositeKey = `${pg.gateway}:${utr}`;
    let st = utrStateMap.get(compositeKey);
    if (!st) {
      st = {
        key: compositeKey,
        gateway: pg.gateway,
        utrNumber: utr,
        currency: pg.currency,
        firstSeenDate: pg.settledDate,
        expectedPgNetMinor: 0n,
        confirmedBankMinor: 0n,
        appliedPgEntryIds: [],
        appliedBankEntryIds: [],
        hasNegativeCarryForward: false,
        bankVerified: false,
      };
      utrStateMap.set(compositeKey, st);
    }
    if (pg.settledDate < st.firstSeenDate) {
      st.firstSeenDate = pg.settledDate;
    }
    st.expectedPgNetMinor += pg.netMinor;
    st.appliedPgEntryIds.push(pg.id);
    if (pg.isCarryForwardNegative) {
      st.hasNegativeCarryForward = true;
    }
  }

  for (const st of utrStateMap.values()) {
    const matchedBank = bankByUtr.get(st.utrNumber);
    if (matchedBank && matchedBank.length > 0) {
      claimedBankUtrs.add(st.utrNumber);
      for (const b of matchedBank) {
        st.confirmedBankMinor += b.signedMinor;
        st.appliedBankEntryIds.push(b.id);
      }
      const variance = absBigInt(st.expectedPgNetMinor - st.confirmedBankMinor);
      st.bankVerified = variance <= config.bankToleranceMinor;
    }
  }

  // Pass 1: Build order graphs & exact indices (orderId -> pgPaymentId -> rrn)
  const graphsByOrderId = new Map<string, OrderFourWayGraph>();
  const orderByPgPayId = new Map<string, string>();
  const orderByRrn = new Map<string, string>();

  for (const o of orders) {
    const clonedOrder: MerchantOrder = { ...o };
    if (o.pgPaymentId?.trim()) {
      orderByPgPayId.set(o.pgPaymentId.trim(), o.orderId);
    }
    if (o.rrn?.trim()) {
      orderByRrn.set(o.rrn.trim(), o.orderId);
    }
    graphsByOrderId.set(o.orderId, {
      order: clonedOrder,
      switchAttempts: [],
      gatewayEntries: [],
      linkedUtrs: [],
    });
  }

  // Attach Leg 2: Switch Attempts
  for (const sw of switchAttempts) {
    const g = graphsByOrderId.get(sw.orderId);
    if (g) {
      if (sw.pgPaymentId?.trim()) orderByPgPayId.set(sw.pgPaymentId.trim(), sw.orderId);
      if (sw.rrn?.trim()) orderByRrn.set(sw.rrn.trim(), sw.orderId);
      g.switchAttempts.push(sw);
    } else if (sw.status === 'CAPTURED') {
      exceptions.push({
        id: nextExcId(),
        orgId: config.orgId,
        exceptionType: 'UNMATCHED_SWITCH_ATTEMPT',
        severity: 'P1_HIGH',
        exposureSide: 'UNALLOCATED_CASH_LIABILITY',
        gateway: sw.routedGateway,
        orderId: sw.orderId,
        pgPaymentId: sw.pgPaymentId,
        utrNumber: null,
        currency: sw.currency,
        expectedMinor: 0n,
        actualMinor: sw.amountMinor,
        varianceMinor: -sw.amountMinor,
        summary: `Captured switch attempt ${sw.attemptId} on ${gatewayDisplayName(sw.routedGateway)} has no OMS order ${sw.orderId}`,
        details: { attempt_id: sw.attemptId },
        detectedAt: nowIso,
      });
    }
  }

  // Attach Leg 3: Gateway Settlements
  const orphanPgEntries: GatewaySettlement[] = [];
  for (const pg of pgEntries) {
    let matchedOid: string | undefined;
    if (pg.orderId && graphsByOrderId.has(pg.orderId)) {
      matchedOid = pg.orderId;
    } else if (pg.pgPaymentId?.trim()) {
      matchedOid = orderByPgPayId.get(pg.pgPaymentId.trim());
    } else if (pg.rrn?.trim()) {
      matchedOid = orderByRrn.get(pg.rrn.trim());
    }

    if (matchedOid) {
      const g = graphsByOrderId.get(matchedOid)!;
      const utr = normalizeUtr(pg.utrNumber);
      if (utr) {
        const key = `${pg.gateway}:${utr}`;
        if (!g.linkedUtrs.includes(key)) {
          g.linkedUtrs.push(key);
        }
      }
      g.gatewayEntries.push(pg);
    } else {
      orphanPgEntries.push(pg);
    }
  }

  // Pass 2: Evaluate each 4-way order graph
  const unmatchedCapturedOrders: string[] = [];
  let fourWayVerifiedOrders = 0;

  for (const [oid, graph] of graphsByOrderId.entries()) {
    const order = graph.order;
    const isCapturedActive =
      order.captureTrack === 'CAPTURED' || order.captureTrack === 'PARTIALLY_CAPTURED';

    if (!isCapturedActive) {
      const strayPayments = graph.gatewayEntries
        .filter((e) => e.entryKind === 'PAYMENT' && e.grossMinor > 0n)
        .reduce((acc, e) => acc + e.grossMinor, 0n);
      if (strayPayments > 0n) {
        exceptions.push({
          id: nextExcId(),
          orgId: config.orgId,
          exceptionType: 'DUPLICATE_DEBIT',
          severity: 'P0_CRITICAL',
          exposureSide: 'UNALLOCATED_CASH_LIABILITY',
          gateway: order.gateway,
          orderId: oid,
          pgPaymentId: order.pgPaymentId,
          utrNumber: null,
          currency: order.currency,
          expectedMinor: 0n,
          actualMinor: strayPayments,
          varianceMinor: -strayPayments,
          summary: `Non-captured order ${oid} received positive PG settlement of ${formatMoney(strayPayments, order.currency)}`,
          details: {},
          detectedAt: nowIso,
        });
      }
      continue;
    }

    if (
      order.settlementTrack === 'RESOLVED_CLOSED' ||
      order.settlementTrack === 'WRITTEN_OFF'
    ) {
      continue;
    }

    // Check cross-gateway double-debit
    const positivePayments = graph.gatewayEntries.filter(
      (e) => e.entryKind === 'PAYMENT' && e.grossMinor > 0n,
    );
    const totalPaidGross = positivePayments.reduce((acc, e) => acc + e.grossMinor, 0n);
    let hasDuplicateDebit = false;

    if (positivePayments.length > 1 && totalPaidGross > order.grossMinor) {
      hasDuplicateDebit = true;
      const excess = totalPaidGross - order.grossMinor;
      const entryIds = positivePayments.map((e) => e.id);
      exceptions.push({
        id: nextExcId(),
        orgId: config.orgId,
        exceptionType: 'DUPLICATE_DEBIT',
        severity: 'P0_CRITICAL',
        exposureSide: 'UNALLOCATED_CASH_LIABILITY',
        gateway: order.gateway,
        orderId: oid,
        pgPaymentId: order.pgPaymentId,
        utrNumber: null,
        currency: order.currency,
        expectedMinor: order.grossMinor,
        actualMinor: order.grossMinor + excess,
        varianceMinor: -excess,
        summary: `Duplicate customer debit across gateway settlements for order ${oid}: [${entryIds.join(', ')}]`,
        details: { duplicate_entries: entryIds.join(',') },
        detectedAt: nowIso,
      });
    } else {
      const capturedSwitches = graph.switchAttempts.filter((a) => a.status === 'CAPTURED');
      const distinctSwitchGateways = new Set(capturedSwitches.map((a) => a.routedGateway));
      if (distinctSwitchGateways.size > 1) {
        hasDuplicateDebit = true;
        const gws = capturedSwitches.map((a) => `${a.routedGateway}:${a.attemptId}`);
        exceptions.push({
          id: nextExcId(),
          orgId: config.orgId,
          exceptionType: 'DUPLICATE_DEBIT',
          severity: 'P0_CRITICAL',
          exposureSide: 'UNALLOCATED_CASH_LIABILITY',
          gateway: order.gateway,
          orderId: oid,
          pgPaymentId: order.pgPaymentId,
          utrNumber: null,
          currency: order.currency,
          expectedMinor: order.grossMinor,
          actualMinor: order.grossMinor * BigInt(capturedSwitches.length),
          varianceMinor: -(order.grossMinor * BigInt(capturedSwitches.length - 1)),
          summary: `Multi-gateway switch double-capture detected for order ${oid}: [${gws.join(', ')}]`,
          details: { switch_attempts: gws.join(',') },
          detectedAt: nowIso,
        });
      }
    }

    // No PG entries attached -> DelayedSettlement or MissingInPg
    if (graph.gatewayEntries.length === 0) {
      unmatchedCapturedOrders.push(oid);
      const withinGrace = isWithinGraceWindow(
        calendar,
        order.gateway,
        order.paymentRail,
        order.orderDate,
        config.asOfDate,
      );
      const elapsedBdays = businessDaysBetween(calendar, order.orderDate, config.asOfDate);
      const excType: ExceptionType = withinGrace ? 'DELAYED_SETTLEMENT' : 'MISSING_IN_PG';
      const sev: Severity = withinGrace ? 'P3_LOW' : 'P1_HIGH';
      exceptions.push({
        id: nextExcId(),
        orgId: config.orgId,
        exceptionType: excType,
        severity: sev,
        exposureSide: 'RECEIVABLE_AT_RISK',
        gateway: order.gateway,
        orderId: oid,
        pgPaymentId: order.pgPaymentId,
        utrNumber: null,
        currency: order.currency,
        expectedMinor: order.grossMinor,
        actualMinor: 0n,
        varianceMinor: order.grossMinor,
        summary: `Order ${oid} (${formatMoney(order.grossMinor, order.currency)}) not found in ${gatewayDisplayName(order.gateway)} settlement (${elapsedBdays} business days elapsed)`,
        details: { elapsed_business_days: String(elapsedBdays) },
        detectedAt: nowIso,
      });
      continue;
    }

    // Compare payment gross & audit contractual fees / GST / TDS
    let paymentGrossSum = 0n;
    let allUtrsBankVerified = graph.linkedUtrs.length > 0;

    for (const pg of graph.gatewayEntries) {
      if (pg.entryKind !== 'PAYMENT') continue;
      paymentGrossSum += pg.grossMinor;

      const rule = selectBestFeeRule(
        feeRules,
        pg.gateway,
        pg.paymentRail,
        pg.cardNetwork ?? order.cardNetwork,
        pg.currency,
        pg.settledDate,
      );
      if (rule) {
        const expected = computeExpectedFees(rule, pg.grossMinor);
        const feeDiff = pg.feeMinor - expected.totalFeeMinor;
        if (feeDiff > expected.toleranceMinor) {
          exceptions.push({
            id: nextExcId(),
            orgId: config.orgId,
            exceptionType: 'FEE_OVERCHARGE',
            severity: 'P2_MEDIUM',
            exposureSide: 'RECEIVABLE_AT_RISK',
            gateway: pg.gateway,
            orderId: oid,
            pgPaymentId: pg.pgPaymentId,
            utrNumber: pg.utrNumber,
            currency: pg.currency,
            expectedMinor: expected.totalFeeMinor,
            actualMinor: pg.feeMinor,
            varianceMinor: feeDiff,
            summary: `Fee overcharge on ${oid} (${gatewayDisplayName(pg.gateway)}): PG charged ${formatMoney(pg.feeMinor, pg.currency)} vs rule '${rule.name}' ${formatMoney(expected.totalFeeMinor, pg.currency)}`,
            details: { rule_name: rule.name },
            detectedAt: nowIso,
          });
        }
        const taxDiff = pg.taxMinor - expected.gstTaxMinor;
        if (absBigInt(taxDiff) > expected.toleranceMinor) {
          exceptions.push({
            id: nextExcId(),
            orgId: config.orgId,
            exceptionType: 'TAX_VARIANCE',
            severity: 'P2_MEDIUM',
            exposureSide: taxDiff > 0n ? 'RECEIVABLE_AT_RISK' : 'OPERATIONAL_ONLY',
            gateway: pg.gateway,
            orderId: oid,
            pgPaymentId: pg.pgPaymentId,
            utrNumber: pg.utrNumber,
            currency: pg.currency,
            expectedMinor: expected.gstTaxMinor,
            actualMinor: pg.taxMinor,
            varianceMinor: taxDiff,
            summary: `GST variance on ${oid}: PG charged ${formatMoney(pg.taxMinor, pg.currency)} vs expected ${formatMoney(expected.gstTaxMinor, pg.currency)}`,
            details: {},
            detectedAt: nowIso,
          });
        }
      }
    }

    const expectedGross = order.grossMinor + order.customerSurchargeMinor;
    if (
      paymentGrossSum > 0n &&
      absBigInt(expectedGross - paymentGrossSum) > config.bankToleranceMinor
    ) {
      const diff = expectedGross - paymentGrossSum;
      exceptions.push({
        id: nextExcId(),
        orgId: config.orgId,
        exceptionType: 'AMOUNT_MISMATCH',
        severity: 'P1_HIGH',
        exposureSide: diff > 0n ? 'RECEIVABLE_AT_RISK' : 'UNALLOCATED_CASH_LIABILITY',
        gateway: order.gateway,
        orderId: oid,
        pgPaymentId: order.pgPaymentId,
        utrNumber: null,
        currency: order.currency,
        expectedMinor: expectedGross,
        actualMinor: paymentGrossSum,
        varianceMinor: diff,
        summary: `Order ${oid} gross mismatch: OMS ${formatMoney(expectedGross, order.currency)} vs PG ${formatMoney(paymentGrossSum, order.currency)}`,
        details: {},
        detectedAt: nowIso,
      });
      allUtrsBankVerified = false;
    }

    for (const utrKey of graph.linkedUtrs) {
      const st = utrStateMap.get(utrKey);
      if (!st || !st.bankVerified) {
        allUtrsBankVerified = false;
      }
    }

    if (allUtrsBankVerified && !hasDuplicateDebit) {
      fourWayVerifiedOrders += 1;
      graph.order.settlementTrack = 'FOUR_WAY_VERIFIED';
    }
  }

  // Pass 2b: Check UTR-level bank settlement integrity
  for (const st of utrStateMap.values()) {
    if (st.appliedPgEntryIds.length === 0) continue;
    if (st.appliedBankEntryIds.length === 0) {
      if (st.expectedPgNetMinor < 0n && st.hasNegativeCarryForward) {
        continue;
      }
      const withinGrace = isWithinGraceWindow(
        calendar,
        st.gateway,
        'UNKNOWN',
        st.firstSeenDate,
        config.asOfDate,
      );
      exceptions.push({
        id: nextExcId(),
        orgId: config.orgId,
        exceptionType: withinGrace ? 'DELAYED_SETTLEMENT' : 'MISSING_IN_BANK',
        severity: withinGrace ? 'P3_LOW' : 'P0_CRITICAL',
        exposureSide:
          st.expectedPgNetMinor >= 0n ? 'RECEIVABLE_AT_RISK' : 'UNALLOCATED_CASH_LIABILITY',
        gateway: st.gateway,
        orderId: null,
        pgPaymentId: null,
        utrNumber: st.utrNumber,
        currency: st.currency,
        expectedMinor: st.expectedPgNetMinor,
        actualMinor: 0n,
        varianceMinor: st.expectedPgNetMinor,
        summary: `UTR ${st.utrNumber} (${gatewayDisplayName(st.gateway)}) settled ${formatMoney(st.expectedPgNetMinor, st.currency)} in PG (${st.appliedPgEntryIds.length} entries) but missing from bank statement`,
        details: { pg_entry_count: String(st.appliedPgEntryIds.length) },
        detectedAt: nowIso,
      });
    } else if (!st.bankVerified) {
      const variance = st.expectedPgNetMinor - st.confirmedBankMinor;
      exceptions.push({
        id: nextExcId(),
        orgId: config.orgId,
        exceptionType: 'BANK_AMOUNT_MISMATCH',
        severity: 'P0_CRITICAL',
        exposureSide: variance > 0n ? 'RECEIVABLE_AT_RISK' : 'UNALLOCATED_CASH_LIABILITY',
        gateway: st.gateway,
        orderId: null,
        pgPaymentId: null,
        utrNumber: st.utrNumber,
        currency: st.currency,
        expectedMinor: st.expectedPgNetMinor,
        actualMinor: st.confirmedBankMinor,
        varianceMinor: variance,
        summary: `UTR ${st.utrNumber} (${gatewayDisplayName(st.gateway)}) bank amount mismatch: PG expected ${formatMoney(st.expectedPgNetMinor, st.currency)} vs Bank ${formatMoney(st.confirmedBankMinor, st.currency)}`,
        details: {},
        detectedAt: nowIso,
      });
    }
  }

  // Pass 2c: Unidentified bank credits
  for (const [utr, stmts] of bankByUtr.entries()) {
    if (claimedBankUtrs.has(utr)) continue;
    const total = stmts.reduce((acc, s) => acc + s.signedMinor, 0n);
    const ccy = stmts[0]?.currency ?? config.defaultCurrency;
    exceptions.push({
      id: nextExcId(),
      orgId: config.orgId,
      exceptionType: 'UNIDENTIFIED_BANK_CREDIT',
      severity: 'P1_HIGH',
      exposureSide: 'UNALLOCATED_CASH_LIABILITY',
      gateway: null,
      orderId: null,
      pgPaymentId: null,
      utrNumber: utr,
      currency: ccy,
      expectedMinor: 0n,
      actualMinor: total,
      varianceMinor: -total,
      summary: `Bank statement UTR ${utr} (${stmts[0]?.bankAccount ?? '-'}) of ${formatMoney(total, ccy)} has no matching gateway settlement`,
      details: { bank_account: stmts[0]?.bankAccount ?? '' },
      detectedAt: nowIso,
    });
  }

  // Pass 3: Bounded amount + date-window fuzzy matching (never auto-closes books)
  const matchedOrphanIds = new Set<string>();
  const claimedOrdersPass3 = new Set<string>();
  let candSeq = 1;

  for (const pg of orphanPgEntries) {
    if (pg.entryKind !== 'PAYMENT') continue;
    let best:
      | { order: MerchantOrder; amtDiff: bigint; dateDiff: number; score: number }
      | null = null;

    for (const oid of unmatchedCapturedOrders) {
      if (claimedOrdersPass3.has(oid)) continue;
      const g = graphsByOrderId.get(oid);
      if (!g) continue;
      const order = g.order;
      if (order.gateway !== pg.gateway || order.currency !== pg.currency) continue;
      const amtDiff = absBigInt(order.grossMinor - pg.grossMinor);
      const dateDiff = diffCalendarDays(order.orderDate, pg.settledDate);
      if (
        amtDiff <= config.fuzzyAmountToleranceMinor &&
        dateDiff >= -1 &&
        dateDiff <= config.fuzzyDateWindowDays
      ) {
        let score = 70;
        if (amtDiff === 0n) score += 15;
        if (Math.abs(dateDiff) <= 1) score += 10;
        if (order.paymentRail === pg.paymentRail) score += 5;

        const isBetter =
          !best ||
          score > best.score ||
          (score === best.score && amtDiff < best.amtDiff) ||
          (score === best.score &&
            amtDiff === best.amtDiff &&
            Math.abs(dateDiff) < Math.abs(best.dateDiff));
        if (isBetter) {
          best = { order, amtDiff, dateDiff, score };
        }
      }
    }

    if (best) {
      matchedOrphanIds.add(pg.id);
      claimedOrdersPass3.add(best.order.orderId);
      const candId = `cand-${String(candSeq++).padStart(4, '0')}`;
      const cand: SuggestedMatchCandidate = {
        id: candId,
        orgId: config.orgId,
        orderId: best.order.orderId,
        pgEntryId: pg.id,
        gateway: pg.gateway,
        currency: pg.currency,
        orderAmountMinor: best.order.grossMinor,
        pgAmountMinor: pg.grossMinor,
        dateDiffDays: best.dateDiff,
        confidenceScore: best.score,
        rationale: `Pass-3 heuristic: same gateway (${gatewayDisplayName(pg.gateway)}), amount diff ${best.amtDiff.toString()}p, date diff ${best.dateDiff}d, rail match=${best.order.paymentRail === pg.paymentRail}`,
      };
      suggestedMatches.push(cand);
      exceptions.push({
        id: nextExcId(),
        orgId: config.orgId,
        exceptionType: 'SUGGESTED_MATCH',
        severity: 'P2_MEDIUM',
        exposureSide: 'OPERATIONAL_ONLY',
        gateway: pg.gateway,
        orderId: best.order.orderId,
        pgPaymentId: pg.pgPaymentId,
        utrNumber: pg.utrNumber,
        currency: best.order.currency,
        expectedMinor: best.order.grossMinor,
        actualMinor: pg.grossMinor,
        varianceMinor: best.order.grossMinor - pg.grossMinor,
        summary: `Pass-3 SUGGESTED_MATCH (${best.score}%): order ${best.order.orderId} <-> PG entry ${pg.id} (requires Maker-Checker)`,
        details: { candidate_id: candId },
        detectedAt: nowIso,
      });
    }
  }

  for (const pg of orphanPgEntries) {
    if (matchedOrphanIds.has(pg.id)) continue;
    exceptions.push({
      id: nextExcId(),
      orgId: config.orgId,
      exceptionType: 'ORPHAN_PG_SETTLEMENT',
      severity: 'P1_HIGH',
      exposureSide: 'UNALLOCATED_CASH_LIABILITY',
      gateway: pg.gateway,
      orderId: pg.orderId,
      pgPaymentId: pg.pgPaymentId,
      utrNumber: pg.utrNumber,
      currency: pg.currency,
      expectedMinor: 0n,
      actualMinor: pg.grossMinor,
      varianceMinor: -pg.grossMinor,
      summary: `Orphan PG settlement ${pg.id} on ${gatewayDisplayName(pg.gateway)} (${formatMoney(pg.grossMinor, pg.currency)}) has no matching OMS order`,
      details: {},
      detectedAt: nowIso,
    });
  }

  // Aggregate strictly non-netted Receivable-at-Risk vs Unallocated-Cash-Liability
  let receivableAtRiskMinor = 0n;
  let unallocatedCashLiabilityMinor = 0n;
  for (const ex of exceptions) {
    if (ex.currency !== config.defaultCurrency) continue;
    if (ex.exposureSide === 'RECEIVABLE_AT_RISK') {
      receivableAtRiskMinor += absBigInt(ex.varianceMinor);
    } else if (ex.exposureSide === 'UNALLOCATED_CASH_LIABILITY') {
      unallocatedCashLiabilityMinor += absBigInt(ex.varianceMinor);
    }
  }

  const severityOrder: Record<Severity, number> = {
    P0_CRITICAL: 0,
    P1_HIGH: 1,
    P2_MEDIUM: 2,
    P3_LOW: 3,
  };
  exceptions.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);

  const checkpoint: ReconBatchCheckpoint = {
    checkpointId: `ckpt-${config.asOfDate.replace(/-/g, '')}-${orders.length}`,
    orgId: config.orgId,
    cutoffDate: config.asOfDate,
    currency: config.defaultCurrency,
    totalOrders: orders.length,
    fourWayVerifiedOrders,
    switchAttemptsChecked: switchAttempts.length,
    pgEntriesChecked: pgEntries.length,
    bankLinesChecked: bankStatements.length,
    openExceptions: exceptions.length,
    suggestedMatchesPending: suggestedMatches.length,
    receivableAtRiskMinor,
    unallocatedCashLiabilityMinor,
  };

  return {
    checkpoint,
    graphs: Array.from(graphsByOrderId.values()),
    exceptions,
    suggestedMatches,
    utrStates: Array.from(utrStateMap.values()),
  };
}

/**
 * 100% Deterministic, Zero-AI Exception Triage & Gateway Escalation Runbook Engine.
 */
export function diagnoseException(ex: ReconException): DiagnosticReport {
  const gw = ex.gateway ? gatewayDisplayName(ex.gateway) : 'Unknown Gateway';
  const order = ex.orderId ?? 'N/A';
  const payId = ex.pgPaymentId ?? 'N/A';
  const utr = ex.utrNumber ?? 'N/A';

  const priorityRank =
    ex.severity === 'P0_CRITICAL'
      ? 1
      : ex.severity === 'P1_HIGH'
        ? 2
        : ex.severity === 'P2_MEDIUM'
          ? 3
          : 4;

  const map: Record<ExceptionType, [string, string, string]> = {
    DUPLICATE_DEBIT: [
      'RC_DUPLICATE_CAPTURE',
      'Order was captured multiple times (often due to cross-gateway switch retry or webhook replay).',
      'Immediately verify customer ledger, initiate auto-refund on the secondary gateway attempt, and require Checker approval before closing.',
    ],
    MISSING_IN_BANK: [
      'RC_UTR_UNCREDITED',
      'Gateway reported settlement UTR past the RBI clearing grace window, but corporate bank statement contains no matching credit.',
      'Pull MT940/CAMT.053 intraday feed, verify beneficiary account mapping, and raise P0 UTR trace ticket with gateway settlement desk.',
    ],
    BANK_AMOUNT_MISMATCH: [
      'RC_UTR_AMOUNT_VARIANCE',
      'Sum of PG net entries under composite (gateway, UTR) differs from bank statement credit beyond tolerance.',
      'Inspect all PG settlement rows sharing this UTR, check for uningested adjustment/reserve files, or attach manual BankUtrAllocation proof.',
    ],
    MISSING_IN_PG: [
      'RC_UNSETTLED_OVERDUE',
      'Captured OMS order exceeded configured T+N business-day SLA without appearing in gateway settlement reports.',
      'Query gateway payment status API by pg_payment_id/RRN to confirm capture vs auto-reversal; escalate with payment reference if captured.',
    ],
    DELAYED_SETTLEMENT: [
      'RC_IN_GRACE_WINDOW',
      'Order or UTR is still inside the configured RBI/gateway T+N business-day clearing window.',
      'Monitor automatically on next settlement cycle; no escalation required until grace window expires.',
    ],
    AMOUNT_MISMATCH: [
      'RC_GROSS_MISMATCH',
      'OMS order gross (+ customer surcharge) does not match settled gateway gross.',
      'Compare OMS invoice breakdown against gateway capture payload and FeeBearer configuration.',
    ],
    FEE_OVERCHARGE: [
      'RC_MDR_OVERCHARGE',
      'Gateway deducted higher MDR than configured contractual FeeRule for this rail/card network.',
      'Export FeeOvercharge schedule for the billing cycle and submit credit-note claim to gateway account manager.',
    ],
    TAX_VARIANCE: [
      'RC_GST_VARIANCE',
      'Tax deducted on gateway fee deviates from expected GST bps rate.',
      'Verify gateway GST rate configuration and GSTIN state-code split (CGST+SGST vs IGST).',
    ],
    TDS_VARIANCE: [
      'RC_TDS_TCS_VARIANCE',
      'Statutory withholding (TDS 194-O / TCS Sec 52) deviates from configured bps rule.',
      'Reconcile against Form 26AS / GSTR-2B withholding certificate and update tenant FeeRule effective dates.',
    ],
    FX_RATE_VARIANCE: [
      'RC_FX_SLIPPAGE',
      'Cross-border settlement FX realized rate deviated beyond configured tolerance.',
      'Verify card-scheme FX conversion rate and markup bps; post residual to 4810/5810 Realized FX Gain/Loss.',
    ],
    ORPHAN_PG_SETTLEMENT: [
      'RC_ORPHAN_PG_ENTRY',
      'Gateway settled a payment that does not match any OMS order (possible webhook drop or un-synced channel).',
      'Search OMS by RRN/customer reference; if matched via Pass-3, route through Maker-Checker confirmation.',
    ],
    UNIDENTIFIED_BANK_CREDIT: [
      'RC_UNIDENTIFIED_BANK_LINE',
      'Corporate bank statement credit UTR does not match any ingested gateway settlement batch.',
      'Ingest missing gateway settlement file for the value date or tag non-PG treasury transfer.',
    ],
    UNMATCHED_SWITCH_ATTEMPT: [
      'RC_ORPHAN_SWITCH_ATTEMPT',
      'Orchestrator/switch logged a captured attempt without a corresponding OMS order.',
      'Audit OMS order creation failure logs and reconcile against downstream PG settlement.',
    ],
    SUGGESTED_MATCH: [
      'RC_PASS3_CANDIDATE',
      'Pass-3 bounded amount+date heuristic paired an unmatched order with an orphan PG settlement.',
      'Review candidate in Maker-Checker queue; approve or reject explicitly (never auto-posted).',
    ],
    NEGATIVE_CARRY_FORWARD_UNVERIFIED: [
      'RC_NEG_CARRY_FORWARD',
      'Net-negative settlement balance carried forward into 2190 awaits offset confirmation in next payout.',
      'Verify deduction line in subsequent gateway payout batch.',
    ],
    CHARGEBACK_WITHOUT_BANK_REVERSAL: [
      'RC_CB_UNVERIFIED_WIN',
      'Chargeback marked won by gateway but bank reversal UTR is not yet verified.',
      'Keep case in WON_PENDING_BANK_REVERSAL until CHARGEBACK_REVERSAL UTR clears in bank statement.',
    ],
    MANUAL_ALLOCATION_CEILING_EXCEEDED: [
      'RC_ALLOC_CEILING',
      'Attempted manual bank UTR allocation exceeds available unallocated bank statement credit.',
      'Review existing BankUtrAllocations on this UTR before adjusting proof amounts.',
    ],
  };

  const [rootCauseCode, probableCause, recommendedAction] = map[ex.exceptionType];
  const gatewayTicketDraft = `[${rootCauseCode}] ${gw} Escalation | Order: ${order} | PG Payment: ${payId} | UTR: ${utr} | Expected: ${formatMoney(ex.expectedMinor, ex.currency)} | Actual: ${formatMoney(ex.actualMinor, ex.currency)} | Variance: ${formatMoney(ex.varianceMinor, ex.currency)} | Summary: ${ex.summary}`;

  return {
    rootCauseCode,
    priorityRank,
    probableCause,
    recommendedAction,
    gatewayTicketDraft,
  };
}
