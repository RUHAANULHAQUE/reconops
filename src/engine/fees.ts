import { absBigInt, bpsHalfUp, splitHalf } from './money';
import type { CardNetwork, CurrencyCode, GatewayId, PaymentRail } from './types';

export interface FeeRule {
  id: string;
  name: string;
  gateway: GatewayId | null;
  paymentRail: PaymentRail | null;
  cardNetwork: CardNetwork | null;
  currency: CurrencyCode;
  effectiveFrom: string;
  effectiveTo: string | null;
  bps: number;
  flatMinor: bigint;
  gstBps: number;
  tds194oBps: number;
  tcsSec52Bps: number;
  toleranceMinor: bigint;
}

export interface ExpectedFeeBreakdown {
  ruleId: string;
  ruleName: string;
  baseMdrMinor: bigint;
  totalFeeMinor: bigint;
  gstTaxMinor: bigint;
  cgstMinor: bigint;
  sgstMinor: bigint;
  tds194oMinor: bigint;
  tcsSec52Minor: bigint;
  expectedNetMinor: bigint;
  toleranceMinor: bigint;
}

export function defaultIndianFeeRules(): FeeRule[] {
  return [
    {
      id: 'rule-upi-zero-mdr',
      name: 'UPI Zero-MDR Mandate',
      gateway: null,
      paymentRail: 'UPI',
      cardNetwork: null,
      currency: 'INR',
      effectiveFrom: '2025-01-01',
      effectiveTo: null,
      bps: 0,
      flatMinor: 0n,
      gstBps: 1800,
      tds194oBps: 0,
      tcsSec52Bps: 0,
      toleranceMinor: 5n,
    },
    {
      id: 'rule-rupay-zero-mdr',
      name: 'RuPay Debit Zero-MDR',
      gateway: null,
      paymentRail: 'RUPAY_DEBIT',
      cardNetwork: 'RUPAY',
      currency: 'INR',
      effectiveFrom: '2025-01-01',
      effectiveTo: null,
      bps: 0,
      flatMinor: 0n,
      gstBps: 1800,
      tds194oBps: 0,
      tcsSec52Bps: 0,
      toleranceMinor: 5n,
    },
    {
      id: 'rule-cc-standard',
      name: 'Standard Credit Card 2.00%',
      gateway: null,
      paymentRail: 'CREDIT_CARD',
      cardNetwork: null,
      currency: 'INR',
      effectiveFrom: '2025-01-01',
      effectiveTo: null,
      bps: 200,
      flatMinor: 0n,
      gstBps: 1800,
      tds194oBps: 0,
      tcsSec52Bps: 0,
      toleranceMinor: 100n,
    },
    {
      id: 'rule-cc-amex',
      name: 'Amex Credit Card 2.95%',
      gateway: null,
      paymentRail: 'CREDIT_CARD',
      cardNetwork: 'AMEX',
      currency: 'INR',
      effectiveFrom: '2025-01-01',
      effectiveTo: null,
      bps: 295,
      flatMinor: 0n,
      gstBps: 1800,
      tds194oBps: 0,
      tcsSec52Bps: 0,
      toleranceMinor: 100n,
    },
    {
      id: 'rule-netbanking-standard',
      name: 'Netbanking 1.50%',
      gateway: null,
      paymentRail: 'NETBANKING',
      cardNetwork: null,
      currency: 'INR',
      effectiveFrom: '2025-01-01',
      effectiveTo: null,
      bps: 150,
      flatMinor: 0n,
      gstBps: 1800,
      tds194oBps: 0,
      tcsSec52Bps: 0,
      toleranceMinor: 100n,
    },
  ];
}

function ruleMatches(
  rule: FeeRule,
  gateway: GatewayId,
  rail: PaymentRail,
  cardNetwork: CardNetwork | null,
  currency: CurrencyCode,
  txDate: string,
): boolean {
  if (rule.currency !== currency) return false;
  if (txDate < rule.effectiveFrom) return false;
  if (rule.effectiveTo && txDate > rule.effectiveTo) return false;
  if (rule.gateway && rule.gateway !== gateway) return false;
  if (rule.paymentRail && rule.paymentRail !== rail) return false;
  if (rule.cardNetwork && rule.cardNetwork !== cardNetwork) return false;
  return true;
}

function specificityRank(rule: FeeRule): number {
  return (
    (rule.cardNetwork ? 4 : 0) +
    (rule.paymentRail ? 2 : 0) +
    (rule.gateway ? 1 : 0)
  );
}

export function selectBestFeeRule(
  rules: FeeRule[],
  gateway: GatewayId,
  rail: PaymentRail,
  cardNetwork: CardNetwork | null,
  currency: CurrencyCode,
  txDate: string,
): FeeRule | null {
  let best: FeeRule | null = null;
  for (const r of rules) {
    if (!ruleMatches(r, gateway, rail, cardNetwork, currency, txDate)) continue;
    if (!best) {
      best = r;
      continue;
    }
    const rSpec = specificityRank(r);
    const bSpec = specificityRank(best);
    if (rSpec > bSpec || (rSpec === bSpec && r.effectiveFrom > best.effectiveFrom)) {
      best = r;
    }
  }
  return best;
}

export function computeExpectedFees(rule: FeeRule, grossMinor: bigint): ExpectedFeeBreakdown {
  const absGross = absBigInt(grossMinor);
  const baseMdrMinor = bpsHalfUp(absGross, rule.bps) + rule.flatMinor;
  const gstTaxMinor = bpsHalfUp(baseMdrMinor, rule.gstBps);
  const [cgstMinor, sgstMinor] = splitHalf(gstTaxMinor);
  const tds194oMinor = bpsHalfUp(absGross, rule.tds194oBps);
  const tcsSec52Minor = bpsHalfUp(absGross, rule.tcsSec52Bps);
  const expectedNetMinor =
    grossMinor - baseMdrMinor - gstTaxMinor - tds194oMinor - tcsSec52Minor;

  return {
    ruleId: rule.id,
    ruleName: rule.name,
    baseMdrMinor,
    totalFeeMinor: baseMdrMinor,
    gstTaxMinor,
    cgstMinor,
    sgstMinor,
    tds194oMinor,
    tcsSec52Minor,
    expectedNetMinor,
    toleranceMinor: rule.toleranceMinor,
  };
}

/**
 * Mirrors `lua_adapters/default_rules.lua` (`compute_fee`) using strictly integer BigInt arithmetic.
 */
export function evaluateBuiltinLuaFeeRule(input: {
  grossMinor: bigint;
  paymentRail: PaymentRail;
  cardNetwork: CardNetwork | null;
}): {
  mdrMinor: bigint;
  gstMinor: bigint;
  cgstMinor: bigint;
  sgstMinor: bigint;
  netMinor: bigint;
  appliedBps: number;
} {
  let bps = 150;
  if (input.paymentRail === 'UPI' || input.paymentRail === 'RUPAY_DEBIT') {
    bps = 0;
  } else if (input.cardNetwork === 'AMEX') {
    bps = 295;
  } else if (input.paymentRail === 'CREDIT_CARD') {
    bps = 200;
  }
  const mdrMinor = bpsHalfUp(input.grossMinor, bps);
  const gstMinor = bpsHalfUp(mdrMinor, 1800);
  const [cgstMinor, sgstMinor] = splitHalf(gstMinor);
  const netMinor = input.grossMinor - mdrMinor - gstMinor;
  return { mdrMinor, gstMinor, cgstMinor, sgstMinor, netMinor, appliedBps: bps };
}
