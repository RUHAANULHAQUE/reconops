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
  detectedGateway?: GatewayProvider;
}

export const BUILTIN_GATEWAY_MAPS: Record<
  Exclude<GatewayProvider, 'custom'>,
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

export function parseCsvMatrix(csvText: string): { headers: string[]; records: Record<string, string>[] } {
  const cleaned = csvText.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return { headers: [], records: [] };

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

  if (rows.length === 0) return { headers: [], records: [] };

  const headers = rows[0].map((h) => h.trim());
  const records: Record<string, string>[] = [];
  for (let i = 1; i < rows.length; i++) {
    const line = rows[i];
    if (line.every((v) => v === '')) continue;
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      obj[h] = line[idx] ?? '';
    });
    records.push(obj);
  }
  return { headers, records };
}

function getField(
  rec: Record<string, string>,
  canonicalKey: string,
  map?: Record<string, string>,
): string {
  const mappedCol = map?.[canonicalKey];
  if (mappedCol && rec[mappedCol] !== undefined) {
    return rec[mappedCol];
  }
  if (rec[canonicalKey] !== undefined) {
    return rec[canonicalKey];
  }
  // Case-insensitive fallback
  const target = (mappedCol ?? canonicalKey).toLowerCase();
  for (const [k, v] of Object.entries(rec)) {
    if (k.toLowerCase() === target) return v;
  }
  return '';
}

export function normalizePaymentRail(raw: string): PaymentRail {
  const s = (raw ?? '').trim().toLowerCase();
  if (s.includes('upi')) return 'UPI';
  if (s.includes('credit') || s === 'cc') return 'Credit Card';
  if (s.includes('debit') || s === 'dc') return 'Debit Card';
  if (s.includes('net') || s === 'nb') return 'NetBanking';
  return 'UPI';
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

export function normalizeGateway(raw: string, fallback: GatewayProvider = 'razorpay'): GatewayProvider {
  const s = (raw ?? '').trim().toLowerCase();
  if (s.includes('razor')) return 'razorpay';
  if (s.includes('cashfree') || s === 'cf') return 'cashfree';
  if (s.includes('payu')) return 'payu';
  if (s.includes('billdesk') || s === 'bd') return 'billdesk';
  if (s.includes('paytm')) return 'paytm';
  if (s === 'custom') return 'custom';
  return fallback;
}

export function normalizeEntryType(raw: string): GatewayEntryType {
  const s = (raw ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (s.includes('CHARGEBACK_REV') || s.includes('DISPUTE_WON')) return 'CHARGEBACK_REVERSAL';
  if (s.includes('CHARGEBACK') || s.includes('DISPUTE')) return 'CHARGEBACK_DEBIT';
  if (s.includes('INSTANT_REFUND')) return 'INSTANT_REFUND_FEE';
  if (s.includes('RESERVE_REL')) return 'ROLLING_RESERVE_RELEASE';
  if (s.includes('RESERVE')) return 'ROLLING_RESERVE_HOLD';
  if (s.includes('TDS') || s.includes('194O')) return 'TDS_194O';
  return 'SALE';
}

function parseInr(val: string): number {
  const cleaned = (val ?? '').replace(/[₹,\s]/g, '');
  if (!cleaned) return 0;
  const num = Number(cleaned);
  return Number.isFinite(num) ? rupeesToPaise(num) : 0;
}

/**
 * Inspects CSV headers to auto-detect whether a dropped file is a Merchant Ledger,
 * Bank Statement, or a specific Indian Payment Gateway settlement export.
 */
export function detectCsvSource(headers: string[]): {
  sourceKind: 'merchant' | 'gateway' | 'bank';
  gateway?: GatewayProvider;
} {
  const lower = new Set(headers.map((h) => h.trim().toLowerCase()));
  if (lower.has('bank_txn_id') || (lower.has('narration') && (lower.has('credit_inr') || lower.has('credit_amount') || lower.has('credit')))) {
    return { sourceKind: 'bank' };
  }
  if (lower.has('merchant_txn_id') || lower.has('expected_net_inr') || lower.has('order_status')) {
    return { sourceKind: 'merchant' };
  }
  if (lower.has('cf_settlement_id') || lower.has('utr_no')) {
    return { sourceKind: 'gateway', gateway: 'cashfree' };
  }
  if (lower.has('payu_settlement_id') || lower.has('bank_ref_num')) {
    return { sourceKind: 'gateway', gateway: 'payu' };
  }
  if (lower.has('bd_batch_id') || lower.has('tdr_amt')) {
    return { sourceKind: 'gateway', gateway: 'billdesk' };
  }
  if (lower.has('entity_id') && lower.has('utr') && lower.has('settled_at')) {
    return { sourceKind: 'gateway', gateway: 'razorpay' };
  }
  return { sourceKind: 'gateway', gateway: 'paytm' };
}

export function parseMerchantCsv(
  csvText: string,
  customMap?: Record<string, string>,
): ParsedCsvResult<MerchantOrderRecord> {
  const { headers, records } = parseCsvMatrix(csvText);
  const errors: string[] = [];
  const rows: MerchantOrderRecord[] = [];

  records.forEach((rec, idx) => {
    const orderId = getField(rec, 'order_id', customMap);
    if (!orderId) {
      errors.push(`Row ${idx + 2}: missing order_id`);
      return;
    }
    const rail = normalizePaymentRail(getField(rec, 'payment_rail', customMap));
    const network = normalizeCardNetwork(getField(rec, 'card_network', customMap), rail);
    const gateway = normalizeGateway(getField(rec, 'gateway', customMap), 'razorpay');
    const gross = parseInr(getField(rec, 'gross_amount_inr', customMap));
    const refund = parseInr(getField(rec, 'refund_amount_inr', customMap));
    const expectedNetRaw = getField(rec, 'expected_net_inr', customMap);
    const expectedNet = expectedNetRaw ? parseInr(expectedNetRaw) : gross - refund;

    rows.push({
      order_id: orderId,
      merchant_txn_id: getField(rec, 'merchant_txn_id', customMap) || `MTX-${idx + 1}`,
      gateway,
      payment_rail: rail,
      card_network: network,
      gross_amount_paise: gross,
      refund_amount_paise: refund,
      expected_net_paise: expectedNet,
      txn_timestamp: getField(rec, 'txn_timestamp', customMap) || '2026-12-28T12:00:00+05:30',
      order_status: getField(rec, 'order_status', customMap) || 'CAPTURED',
    });
  });

  return { rows, headers, errors };
}

export function parseGatewayCsv(
  csvText: string,
  gateway: GatewayProvider = 'razorpay',
  customMap?: Record<string, string>,
): ParsedCsvResult<GatewaySettlementRecord> {
  const { headers, records } = parseCsvMatrix(csvText);
  const autoDetected = detectCsvSource(headers).gateway;
  const resolvedGateway = gateway === 'custom' ? 'custom' : gateway || autoDetected || 'razorpay';
  const effectiveMap =
    customMap ??
    (resolvedGateway !== 'custom' ? BUILTIN_GATEWAY_MAPS[resolvedGateway] : undefined);

  const errors: string[] = [];
  const rows: GatewaySettlementRecord[] = [];

  records.forEach((rec, idx) => {
    const orderId = getField(rec, 'order_id', effectiveMap);
    const settlementId = getField(rec, 'settlement_id', effectiveMap) || `STL-IMP-${idx + 1}`;
    if (!orderId) {
      errors.push(`Row ${idx + 2}: missing order_id`);
      return;
    }

    const rail = normalizePaymentRail(getField(rec, 'payment_rail', effectiveMap));
    const network = normalizeCardNetwork(getField(rec, 'card_network', effectiveMap), rail);
    const entryType = normalizeEntryType(getField(rec, 'entry_type', effectiveMap));
    const rowGateway = normalizeGateway(getField(rec, 'gateway', effectiveMap), resolvedGateway);

    const gross = parseInr(getField(rec, 'gross_amount_inr', effectiveMap));
    const refund = parseInr(getField(rec, 'refund_amount_inr', effectiveMap));
    const mdr = parseInr(getField(rec, 'mdr_fee_inr', effectiveMap));
    const gst = parseInr(getField(rec, 'gst_on_mdr_inr', effectiveMap));

    let netSettled: number;
    const netRaw = getField(rec, 'net_settled_inr', effectiveMap);
    if (netRaw) {
      netSettled = parseInr(netRaw);
    } else {
      const credit = parseInr(getField(rec, 'net_credit_inr', effectiveMap));
      const debit = parseInr(getField(rec, 'net_debit_inr', effectiveMap));
      netSettled = credit > 0 || debit > 0 ? credit - debit : gross - refund - mdr - gst;
    }

    rows.push({
      settlement_id: settlementId,
      order_id: orderId,
      utr_number: getField(rec, 'utr_number', effectiveMap),
      gateway: rowGateway,
      payment_rail: rail,
      card_network: network,
      entry_type: entryType,
      gross_amount_paise: gross,
      refund_amount_paise: refund,
      mdr_fee_paise: mdr,
      gst_on_mdr_paise: gst,
      tds_paise: entryType === 'TDS_194O' ? Math.abs(netSettled) : 0,
      reserve_paise:
        entryType === 'ROLLING_RESERVE_HOLD' || entryType === 'ROLLING_RESERVE_RELEASE'
          ? Math.abs(netSettled)
          : 0,
      adjustment_paise: entryType === 'SALE' ? 0 : netSettled,
      net_settled_paise: netSettled,
      settlement_date: getField(rec, 'settlement_date', effectiveMap) || '2026-12-29',
      gateway_status: getField(rec, 'gateway_status', effectiveMap) || 'SETTLED',
      notes: getField(rec, 'notes', effectiveMap) || undefined,
    });
  });

  return { rows, headers, errors, detectedGateway: resolvedGateway };
}

export function parseBankStatementCsv(
  csvText: string,
  customMap?: Record<string, string>,
): ParsedCsvResult<BankStatementRecord> {
  const { headers, records } = parseCsvMatrix(csvText);
  const errors: string[] = [];
  const rows: BankStatementRecord[] = [];

  records.forEach((rec, idx) => {
    const utr =
      getField(rec, 'utr_number', customMap) ||
      getField(rec, 'utr', customMap) ||
      getField(rec, 'reference_no', customMap);
    if (!utr) {
      errors.push(`Row ${idx + 2}: missing utr_number`);
      return;
    }

    const credit =
      parseInr(getField(rec, 'credit_inr', customMap)) ||
      parseInr(getField(rec, 'credit_amount', customMap)) ||
      parseInr(getField(rec, 'credit', customMap));
    const debit =
      parseInr(getField(rec, 'debit_inr', customMap)) ||
      parseInr(getField(rec, 'debit_amount', customMap)) ||
      parseInr(getField(rec, 'debit', customMap));

    rows.push({
      bank_txn_id: getField(rec, 'bank_txn_id', customMap) || `BNK-IMP-${idx + 1}`,
      value_date:
        getField(rec, 'value_date', customMap) ||
        getField(rec, 'date', customMap) ||
        '2026-12-29',
      utr_number: utr,
      credit_paise: credit,
      debit_paise: debit,
      narration: getField(rec, 'narration', customMap) || `BANK CREDIT ${utr}`,
      bank_account: getField(rec, 'bank_account', customMap) || 'HDFC-CA-50200048192011',
    });
  });

  return { rows, headers, errors };
}
