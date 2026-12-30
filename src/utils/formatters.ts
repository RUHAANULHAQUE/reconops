/**
 * Integer-paise financial conversion and Indian (en-IN) formatting utilities.
 * All monetary math operates exclusively on integer paise to prevent IEEE-754 drift.
 */

export function rupeesToPaise(rupees: number): number {
  if (!Number.isFinite(rupees)) {
    return 0;
  }
  return Math.round(rupees * 100);
}

export function paiseToRupees(paise: number): number {
  return paise / 100;
}

const inrFormatter = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const inrCompactFormatter = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

/**
 * Formats integer paise in Indian lakh/crore grouping: e.g. ₹12,45,800.00
 */
export function formatINR(paise: number): string {
  const isNegative = paise < 0;
  const absRupees = Math.abs(paise) / 100;
  const formatted = inrFormatter.format(absRupees);
  return isNegative ? `-₹${formatted}` : `₹${formatted}`;
}

/**
 * Formats integer paise with explicit +/- sign for variance display.
 */
export function formatSignedINR(paise: number): string {
  if (paise === 0) {
    return '₹0.00';
  }
  const absRupees = Math.abs(paise) / 100;
  const formatted = inrFormatter.format(absRupees);
  return paise > 0 ? `+₹${formatted}` : `-₹${formatted}`;
}

/**
 * Formats integer paise without decimal places for chart axes.
 */
export function formatINRWhole(paise: number): string {
  const isNegative = paise < 0;
  const absRupees = Math.round(Math.abs(paise) / 100);
  const formatted = inrCompactFormatter.format(absRupees);
  return isNegative ? `-₹${formatted}` : `₹${formatted}`;
}

export function formatPaiseRaw(paise: number): string {
  const sign = paise > 0 ? '+' : '';
  return `${sign}${paise.toLocaleString('en-IN')} p`;
}

export function formatPct(pct: number, decimals = 2): string {
  return `${pct.toFixed(decimals)}%`;
}

export function formatTimestampIST(isoString: string): string {
  if (!isoString) return '—';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return isoString;
  }
  const formatted = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
  return `${formatted} IST`;
}

export function formatDateShort(dateStr: string): string {
  if (!dateStr) return '—';
  const date = new Date(dateStr);
  if (Number.isNaN(date.getTime())) {
    return dateStr;
  }
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date);
}
