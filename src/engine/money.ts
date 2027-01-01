import type { CurrencyCode } from './types';

const CURRENCY_SYMBOLS: Record<CurrencyCode, string> = {
  INR: '₹',
  USD: '$',
  EUR: '€',
  GBP: '£',
  AED: 'AED ',
};

export function absBigInt(v: bigint): bigint {
  return v < 0n ? -v : v;
}

/**
 * Pure integer basis-points multiplication with half-up rounding (`bps / 10_000`).
 * Zero floating-point arithmetic, matching `MoneyI128::bps_half_up` in Rust.
 */
export function bpsHalfUp(minor: bigint, bps: number): bigint {
  if (minor === 0n || bps === 0) return 0n;
  const neg = (minor < 0n) !== (bps < 0);
  const absMinor = absBigInt(minor);
  const absBps = BigInt(Math.abs(Math.trunc(bps)));
  const num = absMinor * absBps + 5_000n;
  const res = num / 10_000n;
  return neg ? -res : res;
}

/**
 * Exact 50/50 integer split for Indian intra-state CGST + SGST.
 * Odd paise remainder goes to SGST (`cgst + sgst === total`).
 */
export function splitHalf(minor: bigint): [bigint, bigint] {
  const half = minor / 2n;
  const rem = minor - half;
  return [half, rem];
}

export function formatDecimalString(minor: bigint): string {
  const neg = minor < 0n;
  const abs = absBigInt(minor);
  const major = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${major.toString()}.${frac}`;
}

/**
 * Formats minor units with Indian grouping for INR (e.g. ₹1,50,000.00) or standard grouping.
 */
export function formatMoney(minor: bigint, currency: CurrencyCode = 'INR'): string {
  const neg = minor < 0n;
  const abs = absBigInt(minor);
  const majorStr = (abs / 100n).toString();
  const frac = (abs % 100n).toString().padStart(2, '0');
  const grouped = currency === 'INR' ? formatIndianGrouping(majorStr) : formatStandardGrouping(majorStr);
  const sym = CURRENCY_SYMBOLS[currency] ?? `${currency} `;
  return `${neg ? '-' : ''}${sym}${grouped}.${frac}`;
}

function formatIndianGrouping(intStr: string): string {
  if (intStr.length <= 3) return intStr;
  const lastThree = intStr.slice(-3);
  const rest = intStr.slice(0, -3);
  const groupedRest = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${groupedRest},${lastThree}`;
}

function formatStandardGrouping(intStr: string): string {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
