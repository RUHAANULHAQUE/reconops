import type {
  BankStatementRecord,
  CardNetwork,
  GatewayEntryType,
  GatewayProvider,
  GatewaySettlementRecord,
  MerchantOrderRecord,
  PaymentRail,
} from '../types/recon.ts';
import { rupeesToPaise } from './formatters.ts';

export interface ParsedCsvResult<T> {
  rows: T[];
  headers: string[];
  errors: string[];
  warnings: string[];
  preambleLinesSkipped?: number;
  detectedGateway?: GatewayProvider;
}

export const BUILTIN_GATEWAY_MAPS: Record<
  Exclude<GatewayProvider, 'custom' | 'unknown'>,
  Record<string, string>
> = {
  razorpay: {
    settlement_id: 'settlement_id',
    order_id: 'order_id',
    utr_number: 'utr',
    payment_rail: 'method',
    card_network: 'card_network',
    entry_type: 'type',
    gross_amount_inr: 'amount',
    refund_amount_inr: 'refund_amount',
    mdr_fee_inr: 'fee',
    gst_on_mdr_inr: 'tax',
    net_credit_inr: 'credit',
    net_debit_inr: 'debit',
    settlement_date: 'settled_at',
    gateway_status: 'status',
    notes: 'notes',
  },
  cashfree: {
    settlement_id: 'CF_SETTLEMENT_ID',
    order_id: 'ORDER_ID',
    utr_number: 'UTR_NO',
    payment_rail: 'PAYMENT_MODE',
    card_network: 'CARD_TYPE',
    entry_type: 'EVENT_TYPE',
    gross_amount_inr: 'ORDER_AMOUNT',
    refund_amount_inr: 'REFUND_AMT',
    mdr_fee_inr: 'SERVICE_CHARGE',
    gst_on_mdr_inr: 'SERVICE_TAX',
    net_settled_inr: 'SETTLEMENT_AMT',
    settlement_date: 'SETTLEMENT_DATE',
    gateway_status: 'STATUS',
  },
  payu: {
    settlement_id: 'payu_settlement_id',
    order_id: 'txnid',
    utr_number: 'bank_ref_num',
    payment_rail: 'mode',
    card_network: 'network',
    entry_type: 'action_type',
    gross_amount_inr: 'amount',
    refund_amount_inr: 'refund_amt',
    mdr_fee_inr: 'merchant_service_fee',
    gst_on_mdr_inr: 'gst_amt',
    net_settled_inr: 'net_amount_debit_credit',
    settlement_date: 'settlement_date',
    gateway_status: 'status',
  },
  billdesk: {
    settlement_id: 'BD_BATCH_ID',
    order_id: 'CUSTOMER_REF_NO',
    utr_number: 'UTR_NUMBER',
    payment_rail: 'INSTRUMENT',
    card_network: 'NETWORK',
    entry_type: 'TXN_TYPE',
    gross_amount_inr: 'GROSS_AMT',
    refund_amount_inr: 'REFUND_AMT',
    mdr_fee_inr: 'TDR_AMT',
    gst_on_mdr_inr: 'GST_AMT',
    net_settled_inr: 'NET_PAYOUT',
    settlement_date: 'PAYOUT_DATE',
    gateway_status: 'STATUS',
  },
  paytm: {
    settlement_id: 'settlement_id',
    order_id: 'order_id',
    utr_number: 'utr_number',
    payment_rail: 'payment_rail',
    card_network: 'card_network',
    entry_type: 'entry_type',
    gross_amount_inr: 'gross_amount_inr',
    refund_amount_inr: 'refund_amount_inr',
    mdr_fee_inr: 'mdr_fee_inr',
    gst_on_mdr_inr: 'gst_on_mdr_inr',
    net_settled_inr: 'net_settled_inr',
    settlement_date: 'settlement_date',
    gateway_status: 'gateway_status',
  },
};

const KNOWN_HEADER_TOKENS = new Set([
  'order_id',
  'orderid',
  'merchant_txn_id',
  'txnid',
  'customer_ref_no',
  'settlement_id',
  'cf_settlement_id',
  'payu_settlement_id',
  'bd_batch_id',
  'utr',
  'utr_no',
  'utr_number',
  'bank_ref_num',
  'bank_txn_id',
  'narration',
  'particulars',
  'description',
  'transaction remarks',
  'value date',
  'value_date',
  'txn date',
  'date',
  'credit',
  'credit_inr',
  'credit_amount',
  'deposit amt.',
  'deposit amt',
  'withdrawal amt.',
  'withdrawal amt',
  'debit',
  'debit_inr',
  'debit_amount',
  'cr/dr',
  'dr/cr',
  'gross_amount_inr',
  'amount',
  'order_amount',
  'gross_amt',
  'method',
  'payment_rail',
  'payment_mode',
  'mode',
  'instrument',
  'settled_at',
  'settlement_date',
  'payout_date',
  'chq./ref.no.',
  'chq/ref number',
  'reference no',
  'reference_no',
]);

/**
 * Low-level RFC-4180 CSV tokenizer returning raw matrix rows.
 */
export function parseRawCsvRows(csvText: string): string[][] {
  const cleaned = csvText.replace(/^\uFEFF/, '');
  if (!cleaned.trim()) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell.trim());
        cell = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(cell.trim());
        rows.push(row);
        row = [];
        cell = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(cell.trim());
        rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows;
}

/**
 * Auto-scans up to the first 30 rows to locate the true CSV header row,
 * skipping Indian bank statement preamble lines (HDFC/ICICI/Axis/SBI account summaries,
 * date range banners, and dashed separator lines).
 */
export function findHeaderRowIndex(rows: string[][]): number {
  const maxScan = Math.min(rows.length, 30);
  let bestIdx = 0;
  let bestScore = -1;

  for (let i = 0; i < maxScan; i++) {
    const cells = rows[i].map((c) => c.trim().toLowerCase());
    const nonEmpty = cells.filter(Boolean);
    if (nonEmpty.length < 3) continue;
    // Skip dashed separator rows like "**********,----------"
    if (nonEmpty.every((c) => /^[-*=_\s]+$/.test(c))) continue;

    let score = 0;
    for (const c of nonEmpty) {
      const normalized = c.replace(/\s+/g, ' ');
      if (KNOWN_HEADER_TOKENS.has(normalized) || KNOWN_HEADER_TOKENS.has(normalized.replace(/\s+/g, '_'))) {
        score += 3;
      } else if (
        normalized.includes('utr') ||
        normalized.includes('order') ||
        normalized.includes('narration') ||
        normalized.includes('particular') ||
        normalized.includes('deposit') ||
        normalized.includes('withdrawal') ||
        normalized.includes('credit') ||
        normalized.includes('debit') ||
        normalized.includes('settlement') ||
        normalized.includes('amount')
      ) {
        score += 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestScore > 0 ? bestIdx : 0;
}

export function parseCsvMatrix(csvText: string): {
  headers: string[];
  records: Record<string, string>[];
  preambleLinesSkipped: number;
} {
  const rows = parseRawCsvRows(csvText);
  if (rows.length === 0) return { headers: [], records: [], preambleLinesSkipped: 0 };

  const headerIdx = findHeaderRowIndex(rows);
  const headers = rows[headerIdx].map((h) => h.trim());
  const records: Record<string, string>[] = [];

  for (let i = headerIdx + 1; i < rows.length; i++) {
    const line = rows[i];
    if (line.every((v) => v === '' || /^[-*=_]+$/.test(v))) continue;
    // Skip trailing bank summary footer rows
    const joined = line.join(' ').toLowerCase();
    if (
      joined.startsWith('statement summary') ||
      joined.startsWith('opening balance') ||
      joined.startsWith('closing balance') ||
      joined.startsWith('total debit') ||
      joined.startsWith('total credit') ||
      joined.startsWith('end of statement')
    ) {
      continue;
    }
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      obj[h] = line[idx] ?? '';
    });
    records.push(obj);
  }
  return { headers, records, preambleLinesSkipped: headerIdx };
}

function getField(
  rec: Record<string, string>,
  canonicalKey: string,
  map?: Record<string, string>,
  aliases: string[] = [],
): string {
  const candidates = [
    ...(map?.[canonicalKey] ? [map[canonicalKey]] : []),
    canonicalKey,
    ...aliases,
  ];

  for (const key of candidates) {
    if (rec[key] !== undefined && rec[key] !== '') return rec[key];
  }
  // Case-insensitive + whitespace-normalized fallback
  const lowerEntries = Object.entries(rec).map(([k, v]) => [k.trim().toLowerCase(), v] as const);
  for (const key of candidates) {
    const target = key.trim().toLowerCase();
    const hit = lowerEntries.find(([k]) => k === target);
    if (hit && hit[1] !== '') return hit[1];
  }
  return '';
}

/**
 * Audit Item #21: Never silently coerce unrecognized payment rails to 'UPI'.
 */
export function normalizePaymentRail(raw: string): PaymentRail {
  const s = (raw ?? '').trim().toLowerCase();
  if (!s) return 'UNKNOWN';
  if (s.includes('upi') || s === 'vpa' || s === 'gpay' || s === 'phonepe') return 'UPI';
  if (s.includes('credit') || s === 'cc' || s === 'credit_card') return 'Credit Card';
  if (s.includes('debit') || s === 'dc' || s === 'debit_card') return 'Debit Card';
  if (s.includes('net') || s === 'nb' || s === 'netbanking' || s === 'neft' || s === 'rtgs' || s === 'imps') {
    return 'NetBanking';
  }
  return 'UNKNOWN';
}

export function normalizeCardNetwork(raw: string, rail: PaymentRail): CardNetwork {
  const s = (raw ?? '').trim().toLowerCase();
  if (s.includes('rupay') && (s.includes('debit') || rail === 'Debit Card')) return 'rupay_debit';
  if (s.includes('rupay') && (s.includes('credit') || rail === 'Credit Card')) return 'rupay_credit';
  if (s.includes('corp')) return 'corporate';
  if (s.includes('intl') || s.includes('inter')) return 'international';
  if (s.includes('emi')) return 'emi';
  if (s.includes('visa') || s.includes('master') || s.includes('domestic')) {
    return 'visa_mc_domestic';
  }
  return 'standard';
}

export function normalizeGateway(
  raw: string,
  fallback: GatewayProvider = 'unknown',
): GatewayProvider {
  const s = (raw ?? '').trim().toLowerCase();
  if (s.includes('razor') || s === 'rzp') return 'razorpay';
  if (s.includes('cashfree') || s === 'cf') return 'cashfree';
  if (s.includes('payu')) return 'payu';
  if (s.includes('billdesk') || s === 'bd') return 'billdesk';
  if (s.includes('paytm')) return 'paytm';
  if (s === 'custom') return 'custom';
  return fallback;
}

/**
 * Audit Item #5: First-class REFUND entry type alongside SALE and Adjustments.
 */
export function normalizeEntryType(raw: string): GatewayEntryType {
  const s = (raw ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!s || s === 'SALE' || s === 'PAYMENT' || s === 'CAPTURE' || s === 'SETTLEMENT') return 'SALE';
  if (s.includes('INSTANT_REFUND')) return 'INSTANT_REFUND_FEE';
  if (
    s === 'REFUND' ||
    s === 'CREDIT_NOTE' ||
    s === 'PARTIAL_REFUND' ||
    s === 'FULL_REFUND' ||
    s.startsWith('REFUND_')
  ) {
    return 'REFUND';
  }
  if (s.includes('CHARGEBACK_REV') || s.includes('DISPUTE_WON')) return 'CHARGEBACK_REVERSAL';
  if (s.includes('CHARGEBACK') || s.includes('DISPUTE')) return 'CHARGEBACK_DEBIT';
  if (s.includes('RESERVE_REL')) return 'ROLLING_RESERVE_RELEASE';
  if (s.includes('RESERVE')) return 'ROLLING_RESERVE_HOLD';
  if (s.includes('TDS') || s.includes('194O')) return 'TDS_194O';
  return 'SALE';
}

/**
 * Audit Item #21: Parses Indian accounting currency formats:
 *   "₹1,25,000.50", "(1,200.00)", "1500.00 Cr", "2,400.00 Dr", "-450.25"
 */
export function parseAccountingInr(val: string): number {
  const raw = (val ?? '').trim();
  if (!raw) return 0;

  let isNegative = false;
  let cleaned = raw;

  // Accounting parentheses: (1,200.50) => negative
  if (/^\(.*\)$/.test(cleaned)) {
    isNegative = true;
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (/\bdr\.?$/i.test(cleaned)) {
    isNegative = true;
    cleaned = cleaned.replace(/\bdr\.?$/i, '').trim();
  } else if (/\bcr\.?$/i.test(cleaned)) {
    cleaned = cleaned.replace(/\bcr\.?$/i, '').trim();
  }

  cleaned = cleaned.replace(/(?:₹|rs\.?|inr|,|\s)/gi, '');
  if (!cleaned) return 0;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return 0;
  const paise = rupeesToPaise(Math.abs(num));
  return isNegative || num < 0 ? -paise : paise;
}

const MONTH_MAP: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12',
};

/**
 * Audit Item #21: Normalizes DD/MM/YYYY, DD-MM-YYYY, DD-MMM-YYYY, DD/MM/YY, and ISO dates to YYYY-MM-DD (or ISO).
 */
export function normalizeIndianDate(raw: string, keepTimestamp = false): string {
  const s = (raw ?? '').trim();
  if (!s) return '';

  // Already ISO YYYY-MM-DD or YYYY-MM-DDTHH:mm...
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return keepTimestamp ? s : s.slice(0, 10);
  }

  // DD/MM/YYYY or DD-MM-YYYY (with optional time)
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:\s+(\d{1,2}:\d{2}(?::\d{2})?))?/);
  if (dmy) {
    const dd = dmy[1].padStart(2, '0');
    const mm = dmy[2].padStart(2, '0');
    const yyyy = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    const datePart = `${yyyy}-${mm}-${dd}`;
    if (keepTimestamp && dmy[4]) {
      const time = dmy[4].length === 5 ? `${dmy[4]}:00` : dmy[4];
      return `${datePart}T${time}+05:30`;
    }
    return datePart;
  }

  // DD-MMM-YYYY or DD MMM YYYY (e.g. 29-Dec-2026)
  const dMonY = s.match(/^(\d{1,2})[\-\s]([A-Za-z]{3})[\-\s](\d{2,4})/);
  if (dMonY) {
    const dd = dMonY[1].padStart(2, '0');
    const mm = MONTH_MAP[dMonY[2].toLowerCase()];
    if (mm) {
      const yyyy = dMonY[3].length === 2 ? `20${dMonY[3]}` : dMonY[3];
      return `${yyyy}-${mm}-${dd}`;
    }
  }

  return s;
}

/**
 * Audit Item #21: Extracts Indian NEFT/RTGS/IMPS/UPI/Gateway UTR reference from bank narration/particulars.
 */
export function extractUtrFromNarration(narration: string): string {
  const text = (narration ?? '').trim().toUpperCase();
  if (!text) return '';

  // Explicit UTR label
  const labeled = text.match(/\bUTR[:\s\-\/#]*([A-Z0-9]{12,24})\b/);
  if (labeled) return labeled[1];

  // Standard Indian IFSC-prefixed NEFT/RTGS UTR (e.g. HDFCR52026122810001, SBINR5..., ICICR5..., AXISR5..., YESBR5..., KOTKR5..., UTIBR5...)
  const bankUtr = text.match(/\b([A-Z]{4}[A-Z0-9]\d{11,18})\b/);
  if (bankUtr) return bankUtr[1];

  // Slash-delimited NEFT/RTGS/IMPS/UPI narration: e.g. "NEFT CR-HDFC0000240-RAZORPAY-HDFCR52026122810001" or "IMPS/P2A/636214891234/..."
  const slashMatch = text.match(/(?:NEFT|RTGS|IMPS|UPI)[\/\-]([A-Z0-9]{12,22})\b/);
  if (slashMatch) return slashMatch[1];

  // 12-digit UPI RRN
  const upiRrn = text.match(/\bUPI[\/\-][A-Z]*[\/\-]?(\d{12})\b/);
  if (upiRrn) return upiRrn[1];

  return '';
}

/**
 * Audit Item #21: Strictly detects CSV source type without silent 'paytm' fallback.
 */
export function detectCsvSource(headers: string[]): {
  sourceKind: 'merchant' | 'gateway' | 'bank' | 'unknown';
  gateway?: GatewayProvider;
} {
  const lower = new Set(headers.map((h) => h.trim().toLowerCase()));
  const hasAny = (keys: string[]) => keys.some((k) => lower.has(k));

  if (
    hasAny(['bank_txn_id', 'deposit amt.', 'deposit amt', 'withdrawal amt.', 'withdrawal amt']) ||
    (hasAny(['narration', 'particulars', 'transaction remarks']) &&
      hasAny(['credit_inr', 'credit_amount', 'credit', 'amount', 'deposit amt.', 'deposit amt']))
  ) {
    return { sourceKind: 'bank' };
  }
  if (hasAny(['merchant_txn_id', 'expected_net_inr', 'order_status'])) {
    return { sourceKind: 'merchant' };
  }
  if (hasAny(['cf_settlement_id', 'utr_no', 'service_charge'])) {
    return { sourceKind: 'gateway', gateway: 'cashfree' };
  }
  if (hasAny(['payu_settlement_id', 'bank_ref_num', 'merchant_service_fee'])) {
    return { sourceKind: 'gateway', gateway: 'payu' };
  }
  if (hasAny(['bd_batch_id', 'tdr_amt', 'customer_ref_no'])) {
    return { sourceKind: 'gateway', gateway: 'billdesk' };
  }
  if (hasAny(['entity_id', 'settled_at']) && hasAny(['utr', 'fee', 'tax'])) {
    return { sourceKind: 'gateway', gateway: 'razorpay' };
  }
  if (
    hasAny(['settlement_id', 'utr_number']) &&
    hasAny(['mdr_fee_inr', 'net_settled_inr', 'gst_on_mdr_inr'])
  ) {
    return { sourceKind: 'gateway', gateway: 'paytm' };
  }
  return { sourceKind: 'unknown', gateway: 'unknown' };
}

export function parseMerchantCsv(
  csvText: string,
  customMap?: Record<string, string>,
): ParsedCsvResult<MerchantOrderRecord> {
  const { headers, records, preambleLinesSkipped } = parseCsvMatrix(csvText);
  const errors: string[] = [];
  const warnings: string[] = [];
  const rows: MerchantOrderRecord[] = [];

  records.forEach((rec, idx) => {
    const orderId = getField(rec, 'order_id', customMap, ['orderid', 'order_no']);
    if (!orderId) {
      errors.push(`Row ${idx + preambleLinesSkipped + 2}: missing order_id`);
      return;
    }
    const rawRail = getField(rec, 'payment_rail', customMap, ['rail', 'method', 'payment_mode']);
    const rail = normalizePaymentRail(rawRail);
    if (rail === 'UNKNOWN') {
      warnings.push(
        `Row ${idx + preambleLinesSkipped + 2} (${orderId}): unrecognized payment_rail "${rawRail || '<blank>'}" recorded as UNKNOWN.`,
      );
    }
    const network = normalizeCardNetwork(getField(rec, 'card_network', customMap, ['network']), rail);
    const rawGw = getField(rec, 'gateway', customMap, ['pg', 'provider']);
    const gateway = rawGw ? normalizeGateway(rawGw, 'unknown') : 'razorpay';
    if (gateway === 'unknown') {
      warnings.push(`Row ${idx + preambleLinesSkipped + 2} (${orderId}): unrecognized gateway "${rawGw}".`);
    }

    const gross = Math.abs(parseAccountingInr(getField(rec, 'gross_amount_inr', customMap, ['gross_amount', 'amount'])));
    const refund = Math.abs(parseAccountingInr(getField(rec, 'refund_amount_inr', customMap, ['refund_amount'])));
    const expectedNetRaw = getField(rec, 'expected_net_inr', customMap, ['expected_net']);
    const expectedNet = expectedNetRaw ? parseAccountingInr(expectedNetRaw) : gross - refund;
    const rawTs = getField(rec, 'txn_timestamp', customMap, ['timestamp', 'created_at', 'txn_date']);

    rows.push({
      order_id: orderId.trim(),
      merchant_txn_id: getField(rec, 'merchant_txn_id', customMap, ['txn_id']) || `MTX-${idx + 1}`,
      gateway,
      payment_rail: rail,
      card_network: network,
      gross_amount_paise: gross,
      refund_amount_paise: refund,
      expected_net_paise: expectedNet,
      txn_timestamp: normalizeIndianDate(rawTs, true) || new Date().toISOString(),
      order_status: (getField(rec, 'order_status', customMap, ['status']) || 'CAPTURED').trim().toUpperCase(),
    });
  });

  return { rows, headers, errors, warnings, preambleLinesSkipped };
}

export function parseGatewayCsv(
  csvText: string,
  gateway?: GatewayProvider,
  customMap?: Record<string, string>,
): ParsedCsvResult<GatewaySettlementRecord> {
  const { headers, records, preambleLinesSkipped } = parseCsvMatrix(csvText);
  const detected = detectCsvSource(headers);
  const resolvedGateway: GatewayProvider =
    gateway && gateway !== 'unknown'
      ? gateway
      : detected.gateway && detected.gateway !== 'unknown'
        ? detected.gateway
        : 'unknown';

  const effectiveMap =
    customMap ??
    (resolvedGateway !== 'custom' && resolvedGateway !== 'unknown'
      ? BUILTIN_GATEWAY_MAPS[resolvedGateway]
      : undefined);

  const errors: string[] = [];
  const warnings: string[] = [];
  const rows: GatewaySettlementRecord[] = [];

  if (resolvedGateway === 'unknown' && !customMap) {
    errors.push(
      `Unable to auto-detect gateway format from CSV headers [${headers.slice(0, 6).join(', ')}]. Specify --gw <razorpay|cashfree|payu|billdesk|paytm> or a --map profile.`,
    );
    return { rows, headers, errors, warnings, preambleLinesSkipped, detectedGateway: 'unknown' };
  }

  records.forEach((rec, idx) => {
    const orderId = getField(rec, 'order_id', effectiveMap, ['orderid', 'txnid', 'customer_ref_no']);
    const settlementId =
      getField(rec, 'settlement_id', effectiveMap, ['cf_settlement_id', 'payu_settlement_id', 'bd_batch_id']) ||
      `STL-IMP-${idx + 1}`;
    if (!orderId) {
      errors.push(`Row ${idx + preambleLinesSkipped + 2}: missing order_id`);
      return;
    }

    const rawRail = getField(rec, 'payment_rail', effectiveMap, ['method', 'payment_mode', 'mode', 'instrument']);
    const rail = normalizePaymentRail(rawRail);
    if (rail === 'UNKNOWN') {
      warnings.push(`Row ${idx + preambleLinesSkipped + 2} (${orderId}): unrecognized payment_rail "${rawRail || '<blank>'}".`);
    }
    const network = normalizeCardNetwork(
      getField(rec, 'card_network', effectiveMap, ['card_type', 'network']),
      rail,
    );
    const entryType = normalizeEntryType(
      getField(rec, 'entry_type', effectiveMap, ['type', 'event_type', 'action_type', 'txn_type']),
    );
    const rawRowGw = getField(rec, 'gateway', effectiveMap);
    const rowGateway = rawRowGw ? normalizeGateway(rawRowGw, resolvedGateway) : resolvedGateway;

    const gross = Math.abs(parseAccountingInr(getField(rec, 'gross_amount_inr', effectiveMap, ['amount', 'order_amount', 'gross_amt'])));
    const refund = Math.abs(parseAccountingInr(getField(rec, 'refund_amount_inr', effectiveMap, ['refund_amt', 'refund_amount'])));
    const mdr = Math.abs(parseAccountingInr(getField(rec, 'mdr_fee_inr', effectiveMap, ['fee', 'service_charge', 'merchant_service_fee', 'tdr_amt'])));
    const gst = Math.abs(parseAccountingInr(getField(rec, 'gst_on_mdr_inr', effectiveMap, ['tax', 'service_tax', 'gst_amt'])));

    let netSettled: number;
    const netRaw = getField(rec, 'net_settled_inr', effectiveMap, ['settlement_amt', 'net_amount_debit_credit', 'net_payout']);
    if (netRaw) {
      netSettled = parseAccountingInr(netRaw);
    } else {
      const credit = Math.abs(parseAccountingInr(getField(rec, 'net_credit_inr', effectiveMap, ['credit'])));
      const debit = Math.abs(parseAccountingInr(getField(rec, 'net_debit_inr', effectiveMap, ['debit'])));
      if (credit > 0 || debit > 0) {
        netSettled = credit - debit;
      } else if (entryType === 'REFUND') {
        netSettled = -(refund || gross);
      } else {
        netSettled = gross - refund - mdr - gst;
      }
    }

    const rawDate = getField(rec, 'settlement_date', effectiveMap, ['settled_at', 'payout_date']);

    rows.push({
      settlement_id: settlementId.trim(),
      order_id: orderId.trim(),
      utr_number: getField(rec, 'utr_number', effectiveMap, ['utr', 'utr_no', 'bank_ref_num']).trim(),
      gateway: rowGateway,
      payment_rail: rail,
      card_network: network,
      entry_type: entryType,
      gross_amount_paise: gross,
      refund_amount_paise: entryType === 'REFUND' ? (refund || Math.abs(netSettled) || gross) : refund,
      mdr_fee_paise: mdr,
      gst_on_mdr_paise: gst,
      tds_paise: entryType === 'TDS_194O' ? Math.abs(netSettled) : 0,
      reserve_paise:
        entryType === 'ROLLING_RESERVE_HOLD' || entryType === 'ROLLING_RESERVE_RELEASE'
          ? Math.abs(netSettled)
          : 0,
      adjustment_paise: entryType === 'SALE' || entryType === 'REFUND' ? 0 : netSettled,
      net_settled_paise: netSettled,
      settlement_date: normalizeIndianDate(rawDate, false) || new Date().toISOString().slice(0, 10),
      gateway_status: (getField(rec, 'gateway_status', effectiveMap, ['status']) || 'SETTLED').trim().toUpperCase(),
      notes: getField(rec, 'notes', effectiveMap) || undefined,
    });
  });

  return { rows, headers, errors, warnings, preambleLinesSkipped, detectedGateway: resolvedGateway };
}

/**
 * Audit Item #21: Real Indian Bank Statement CSV parser supporting HDFC, ICICI, Axis, SBI preambles,
 * Narration UTR regex extraction, DD/MM/YYYY dates, separate Deposit/Withdrawal OR single Amount + Dr/Cr,
 * and accounting parentheses `(1,200.00)`.
 */
export function parseBankStatementCsv(
  csvText: string,
  customMap?: Record<string, string>,
): ParsedCsvResult<BankStatementRecord> {
  const { headers, records, preambleLinesSkipped } = parseCsvMatrix(csvText);
  const errors: string[] = [];
  const warnings: string[] = [];
  const rows: BankStatementRecord[] = [];

  records.forEach((rec, idx) => {
    const narration =
      getField(rec, 'narration', customMap, [
        'particulars',
        'description',
        'transaction remarks',
        'remarks',
      ]) || '';

    const explicitUtr = getField(rec, 'utr_number', customMap, [
      'utr',
      'utr_no',
      'reference_no',
      'reference no',
      'chq./ref.no.',
      'chq/ref number',
      'ref_no',
    ]).trim();

    const extractedUtr =
      explicitUtr && explicitUtr !== '0000000000000000'
        ? explicitUtr
        : extractUtrFromNarration(narration);

    if (!extractedUtr) {
      errors.push(`Row ${idx + preambleLinesSkipped + 2}: missing UTR (and none extractable from narration)`);
      return;
    }

    const creditRaw = getField(rec, 'credit_inr', customMap, [
      'credit_amount',
      'credit',
      'deposit amt.',
      'deposit amt',
      'credit (inr)',
    ]);
    const debitRaw = getField(rec, 'debit_inr', customMap, [
      'debit_amount',
      'debit',
      'withdrawal amt.',
      'withdrawal amt',
      'debit (inr)',
    ]);

    let credit = Math.abs(parseAccountingInr(creditRaw));
    let debit = Math.abs(parseAccountingInr(debitRaw));

    // Support single Amount + Dr/Cr column (ICICI/Axis/Kotak format)
    if (credit === 0 && debit === 0) {
      const amtRaw = getField(rec, 'amount', customMap, ['transaction amount', 'txn_amount']);
      const drCrRaw = getField(rec, 'dr_cr', customMap, ['dr/cr', 'cr/dr', 'type', 'txn_type'])
        .trim()
        .toUpperCase();
      const parsedAmt = parseAccountingInr(amtRaw);
      if (drCrRaw === 'DR' || drCrRaw === 'DEBIT' || drCrRaw === 'D' || parsedAmt < 0) {
        debit = Math.abs(parsedAmt);
      } else if (parsedAmt > 0) {
        credit = parsedAmt;
      }
    }

    const rawDate = getField(rec, 'value_date', customMap, [
      'value date',
      'value dt',
      'date',
      'txn date',
      'transaction date',
    ]);
    const normalizedDate = normalizeIndianDate(rawDate, false) || new Date().toISOString().slice(0, 10);
    const bankTxnId =
      getField(rec, 'bank_txn_id', customMap, ['tran_id', 'txn_id']) ||
      `BNK-${normalizedDate.replace(/-/g, '')}-${extractedUtr.slice(-8)}-${idx + 1}`;

    rows.push({
      bank_txn_id: bankTxnId.trim(),
      value_date: normalizedDate,
      utr_number: extractedUtr,
      credit_paise: credit,
      debit_paise: debit,
      narration: narration || `BANK CREDIT ${extractedUtr}`,
      bank_account:
        getField(rec, 'bank_account', customMap, ['account_no', 'account_number']) ||
        'HDFC-CA-50200048192011',
      source_format: 'csv',
    });
  });

  return { rows, headers, errors, warnings, preambleLinesSkipped };
}

/**
 * Audit Item #23: SWIFT MT940 Bank Statement Parser (:25:, :61:, :86: tags).
 */
export function parseMt940BankStatement(rawText: string): ParsedCsvResult<BankStatementRecord> {
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  const rows: BankStatementRecord[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  let account = 'MT940-ACCOUNT';
  let seq = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith(':25:')) {
      account = line.slice(4).trim() || account;
      continue;
    }
    if (line.startsWith(':61:')) {
      const payload = line.slice(4).trim();
      // Format: YYMMDD[MMDD](C|D|RC|RD)[currencyChar]<amount with comma>N<type><ref>
      const m = payload.match(/^(\d{6})(?:\d{4})?(RC|RD|C|D)[A-Z]?(\d+[,.]\d*)[A-Z0-9]{4}(.*)$/);
      if (!m) {
        errors.push(`MT940 line ${i + 1}: malformed :61: entry`);
        continue;
      }
      const yymmdd = m[1];
      const valueDate = `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
      const dc = m[2];
      const amountPaise = rupeesToPaise(Number(m[3].replace(',', '.')));
      const refPart = (m[4] ?? '').trim();

      // Gather following :86: narration lines
      let narration = refPart;
      if (i + 1 < lines.length && lines[i + 1].trim().startsWith(':86:')) {
        narration = lines[i + 1].trim().slice(4).trim();
        i++;
        while (i + 1 < lines.length && !lines[i + 1].trim().startsWith(':')) {
          narration += ' ' + lines[i + 1].trim();
          i++;
        }
      }

      const utr = extractUtrFromNarration(`${refPart} ${narration}`) || refPart.replace(/^\/\//, '').trim();
      if (!utr) {
        errors.push(`MT940 line ${i + 1}: missing UTR in :61:/:86:`);
        continue;
      }
      const isCredit = dc === 'C' || dc === 'RD';
      rows.push({
        bank_txn_id: `MT940-${valueDate.replace(/-/g, '')}-${seq++}`,
        value_date: valueDate,
        utr_number: utr,
        credit_paise: isCredit ? amountPaise : 0,
        debit_paise: isCredit ? 0 : amountPaise,
        narration: narration.trim(),
        bank_account: account,
        source_format: 'mt940',
      });
    }
  }

  return {
    rows,
    headers: ['MT940:25', 'MT940:61', 'MT940:86'],
    errors,
    warnings,
  };
}

/**
 * Audit Item #23: ISO 20022 CAMT.053 XML Bank Statement Parser (<Ntry> elements).
 */
export function parseCamt053BankStatement(xmlText: string): ParsedCsvResult<BankStatementRecord> {
  const rows: BankStatementRecord[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  const acctMatch = xmlText.match(/<Acct>[\s\S]*?<Id>[\s\S]*?(?:<IBAN>|<Id>)([^<]+)(?:<\/IBAN>|<\/Id>)/i);
  const account = acctMatch ? acctMatch[1].trim() : 'CAMT053-ACCOUNT';

  const ntryRegex = /<Ntry\b[^>]*>([\s\S]*?)<\/Ntry>/gi;
  let match: RegExpExecArray | null;
  let idx = 1;

  while ((match = ntryRegex.exec(xmlText)) !== null) {
    const block = match[1];
    const amtMatch = block.match(/<Amt\b[^>]*>([^<]+)<\/Amt>/i);
    const indMatch = block.match(/<CdtDbtInd>([^<]+)<\/CdtDbtInd>/i);
    const dateMatch =
      block.match(/<ValDt>[\s\S]*?<Dt>([^<]+)<\/Dt>/i) ||
      block.match(/<BookgDt>[\s\S]*?<Dt>([^<]+)<\/Dt>/i);
    const refMatch =
      block.match(/<AcctSvcrRef>([^<]+)<\/AcctSvcrRef>/i) ||
      block.match(/<EndToEndId>([^<]+)<\/EndToEndId>/i);
    const ustrdMatch = block.match(/<Ustrd>([^<]+)<\/Ustrd>/i);

    const amountPaise = amtMatch ? Math.abs(parseAccountingInr(amtMatch[1])) : 0;
    const ind = (indMatch?.[1] ?? 'CRDT').trim().toUpperCase();
    const valueDate = normalizeIndianDate(dateMatch?.[1] ?? '', false) || new Date().toISOString().slice(0, 10);
    const narration = (ustrdMatch?.[1] ?? refMatch?.[1] ?? '').trim();
    const utr =
      extractUtrFromNarration(`${refMatch?.[1] ?? ''} ${narration}`) ||
      (refMatch?.[1] ?? '').trim();

    if (!utr) {
      errors.push(`CAMT.053 <Ntry #${idx}>: missing UTR/AcctSvcrRef`);
      idx++;
      continue;
    }

    const isCredit = ind === 'CRDT';
    rows.push({
      bank_txn_id: `CAMT-${valueDate.replace(/-/g, '')}-${idx++}`,
      value_date: valueDate,
      utr_number: utr,
      credit_paise: isCredit ? amountPaise : 0,
      debit_paise: isCredit ? 0 : amountPaise,
      narration: narration || `CAMT.053 ${utr}`,
      bank_account: account,
      source_format: 'camt053',
    });
  }

  return {
    rows,
    headers: ['CAMT053:Ntry', 'Amt', 'CdtDbtInd', 'ValDt', 'AcctSvcrRef'],
    errors,
    warnings,
  };
}
