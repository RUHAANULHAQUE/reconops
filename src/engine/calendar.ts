import type { GatewayId, PaymentRail } from './types';

export interface TenantBankingCalendar {
  sundayClosed: boolean;
  allSaturdaysClosed: boolean;
  secondAndFourthSaturdayClosed: boolean;
  holidays: Set<string>; // YYYY-MM-DD
  slaDaysByGatewayRail: Map<string, number>;
  slaDaysByGateway: Map<string, number>;
  defaultSlaDays: number;
}

export function createIndiaRbiCalendar(): TenantBankingCalendar {
  const holidays = new Set<string>();
  for (const year of [2025, 2026, 2027]) {
    holidays.add(`${year}-01-26`); // Republic Day
    holidays.add(`${year}-08-15`); // Independence Day
    holidays.add(`${year}-10-02`); // Gandhi Jayanti
    holidays.add(`${year}-12-25`); // Christmas
  }
  for (const [m, d] of [
    [3, 4],
    [3, 21],
    [4, 3],
    [5, 1],
    [10, 20],
    [11, 8],
  ]) {
    holidays.add(`2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
  }

  const slaDaysByGatewayRail = new Map<string, number>();
  const indianPgs: GatewayId[] = ['razorpay', 'cashfree', 'payu', 'billdesk', 'paytm', 'phonepe'];
  for (const gw of indianPgs) {
    slaDaysByGatewayRail.set(`${gw}:UPI`, 1);
    slaDaysByGatewayRail.set(`${gw}:RUPAY_DEBIT`, 1);
    slaDaysByGatewayRail.set(`${gw}:DEBIT_CARD`, 2);
    slaDaysByGatewayRail.set(`${gw}:CREDIT_CARD`, 2);
    slaDaysByGatewayRail.set(`${gw}:NETBANKING`, 2);
    slaDaysByGatewayRail.set(`${gw}:INTERNATIONAL_CARD`, 3);
    slaDaysByGatewayRail.set(`${gw}:EMI`, 3);
  }

  const slaDaysByGateway = new Map<string, number>([['stripe', 3]]);

  return {
    sundayClosed: true,
    allSaturdaysClosed: false,
    secondAndFourthSaturdayClosed: true,
    holidays,
    slaDaysByGatewayRail,
    slaDaysByGateway,
    defaultSlaDays: 2,
  };
}

function parseIsoDate(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function toIsoDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function diffCalendarDays(fromIso: string, toIso: string): number {
  const ms = parseIsoDate(toIso).getTime() - parseIsoDate(fromIso).getTime();
  return Math.round(ms / 86_400_000);
}

export function isBusinessDay(cal: TenantBankingCalendar, dateIso: string): boolean {
  if (cal.holidays.has(dateIso)) return false;
  const d = parseIsoDate(dateIso);
  const dow = d.getUTCDay(); // 0 = Sun, 6 = Sat
  if (dow === 0 && cal.sundayClosed) return false;
  if (dow === 6) {
    if (cal.allSaturdaysClosed) return false;
    if (cal.secondAndFourthSaturdayClosed) {
      const nth = Math.floor((d.getUTCDate() - 1) / 7) + 1;
      if (nth === 2 || nth === 4) return false;
    }
    return true;
  }
  return true;
}

export function addBusinessDays(
  cal: TenantBankingCalendar,
  startIso: string,
  businessDays: number,
): string {
  const cursor = parseIsoDate(startIso);
  let remaining = businessDays;
  while (remaining > 0) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    if (isBusinessDay(cal, toIsoDate(cursor))) {
      remaining -= 1;
    }
  }
  return toIsoDate(cursor);
}

export function businessDaysBetween(
  cal: TenantBankingCalendar,
  fromIso: string,
  toIso: string,
): number {
  if (toIso <= fromIso) return 0;
  const cursor = parseIsoDate(fromIso);
  const end = parseIsoDate(toIso);
  let count = 0;
  while (cursor < end) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    if (isBusinessDay(cal, toIsoDate(cursor))) {
      count += 1;
    }
  }
  return count;
}

export function slaBusinessDays(
  cal: TenantBankingCalendar,
  gateway: GatewayId,
  rail: PaymentRail,
): number {
  const byRail = cal.slaDaysByGatewayRail.get(`${gateway}:${rail}`);
  if (byRail !== undefined) return byRail;
  const byGw = cal.slaDaysByGateway.get(gateway);
  if (byGw !== undefined) return byGw;
  return cal.defaultSlaDays;
}

export function isWithinGraceWindow(
  cal: TenantBankingCalendar,
  gateway: GatewayId,
  rail: PaymentRail,
  orderDate: string,
  asOfDate: string,
): boolean {
  const sla = slaBusinessDays(cal, gateway, rail);
  const dueDate = addBusinessDays(cal, orderDate, sla);
  return asOfDate <= dueDate;
}
