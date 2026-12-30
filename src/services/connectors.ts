import crypto from 'node:crypto';
import type {
  BankStatementRecord,
  CardNetwork,
  GatewayEntryType,
  GatewayProvider,
  GatewaySettlementRecord,
  PaymentRail,
} from '../types/recon';
import {
  buildDeterministicBankTxnId,
  parseBankStatementCsv,
  parseCamt053BankStatement,
  parseMt940BankStatement,
} from '../utils/csvParser';

/**
 * Audit Item #24: Real Production Gateway & Bank Sync Connectors + Verified Webhook Ingestion.
 *
 * Strictly NEVER imports or seeds synthetic demo data into PostgreSQL.
 * If server credentials are not configured in environment variables, throws
 * `ConnectorNotConfiguredError` (HTTP 503) listing the exact required env vars.
 */

export class ConnectorNotConfiguredError extends Error {
  readonly code = 'CONNECTOR_NOT_CONFIGURED';
  readonly httpStatus = 503;
  readonly requiredEnvVars: string[];

  constructor(connector: string, requiredEnvVars: string[]) {
    super(
      `Connector '${connector}' is not configured. Configure server env var(s): ${requiredEnvVars.join(', ')}. Synthetic demo data is strictly disabled in Cloud PostgreSQL mode.`,
    );
    this.name = 'ConnectorNotConfiguredError';
    this.requiredEnvVars = requiredEnvVars;
  }
}

function readConfiguredEnv(name: string): string | null {
  const raw = (process.env[name] ?? '').trim();
  if (!raw) return null;
  // Guard against unconfigured placeholder/numeric stubs
  if (/^\d{10,}$/.test(raw)) return null;
  if (raw.startsWith('your_') || raw.includes('REPLACE_ME')) return null;
  return raw;
}

function mapApiRail(raw: string | undefined): PaymentRail {
  const v = (raw ?? '').toLowerCase();
  if (v.includes('upi')) return 'UPI';
  if (v.includes('credit')) return 'Credit Card';
  if (v.includes('debit')) return 'Debit Card';
  if (v.includes('netbanking') || v.includes('nb')) return 'NetBanking';
  if (v.includes('card')) return 'Credit Card';
  return 'UNKNOWN';
}

function mapApiEntryType(raw: string | undefined): GatewayEntryType {
  const v = (raw ?? '').toLowerCase();
  if (v.includes('refund')) return 'REFUND';
  if (v.includes('chargeback') && (v.includes('rev') || v.includes('won') || v.includes('credit'))) {
    return 'CHARGEBACK_REVERSAL';
  }
  if (v.includes('chargeback') || v.includes('dispute')) return 'CHARGEBACK_DEBIT';
  if (v.includes('tds')) return 'TDS_194O';
  if (v.includes('reserve') && v.includes('release')) return 'ROLLING_RESERVE_RELEASE';
  if (v.includes('reserve') || v.includes('hold')) return 'ROLLING_RESERVE_HOLD';
  if (v.includes('adjustment') || v.includes('fee')) return 'FEE_ADJUSTMENT';
  return 'SALE';
}

function mapApiCardNetwork(raw: string | undefined): CardNetwork {
  const v = (raw ?? '').toLowerCase();
  if (v.includes('amex') || v.includes('diners') || v.includes('corp')) return 'corporate';
  if (v.includes('rupay')) return 'rupay_credit';
  if (v.includes('intl') || v.includes('international')) return 'international';
  if (v.includes('emi')) return 'emi';
  if (v.includes('visa') || v.includes('master')) return 'visa_mc_domestic';
  return 'standard';
}

export async function fetchGatewaySettlementsFromConnector(params: {
  connector: GatewayProvider;
  fromDate?: string;
  toDate?: string;
}): Promise<{ rows: GatewaySettlementRecord[]; summary: string }> {
  const today = new Date();
  const toIso = params.toDate ?? today.toISOString().slice(0, 10);
  const fromIso =
    params.fromDate ??
    new Date(today.getTime() - 2 * 24 * 3600 * 1000).toISOString().slice(0, 10);

  if (params.connector === 'razorpay') {
    const keyId = readConfiguredEnv('RAZORPAY_KEY_ID');
    const keySecret = readConfiguredEnv('RAZORPAY_KEY_SECRET');
    if (!keyId || !keySecret) {
      throw new ConnectorNotConfiguredError('razorpay', [
        'RAZORPAY_KEY_ID',
        'RAZORPAY_KEY_SECRET',
      ]);
    }
    const [year, month, day] = toIso.split('-').map(Number);
    const url = `https://api.razorpay.com/v1/settlements/recon/combined?year=${year}&month=${month}&day=${day}&count=100`;
    const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const resp = await fetch(url, {
      headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
    });
    if (!resp.ok) {
      throw new Error(`Razorpay Settlement Recon API returned HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as {
      items?: Array<Record<string, unknown>>;
    };
    const items = data.items ?? [];
    const rows: GatewaySettlementRecord[] = items.map((it) => {
      const entityId = String(it.entity_id ?? it.id ?? '');
      const payoutBatchId = String(it.settlement_id ?? '');
      const entryType = mapApiEntryType(String(it.type ?? 'payment'));
      const amount = Number(it.amount ?? 0);
      const fee = Number(it.fee ?? 0);
      const tax = Number(it.tax ?? 0);
      const credit = Number(it.credit ?? 0);
      const debit = Number(it.debit ?? 0);
      const net = credit - debit;
      const settledAtSec = Number(it.settled_at ?? it.created_at ?? 0);
      const settlementDate = settledAtSec
        ? new Date(settledAtSec * 1000).toISOString().slice(0, 10)
        : toIso;
      return {
        settlement_id: entityId || `RZP-${payoutBatchId}-${String(it.order_id ?? '')}`,
        payout_batch_id: payoutBatchId || undefined,
        order_id: String(it.order_id ?? ''),
        utr_number: String(it.settlement_utr ?? '').trim().toUpperCase(),
        gateway: 'razorpay',
        payment_rail: mapApiRail(String(it.method ?? '')),
        card_network: mapApiCardNetwork(String(it.card_network ?? '')),
        entry_type: entryType,
        gross_amount_paise: entryType === 'SALE' ? Math.abs(amount) : 0,
        refund_amount_paise: entryType === 'REFUND' ? Math.abs(amount) : 0,
        mdr_fee_paise: Math.max(0, fee - tax),
        gst_on_mdr_paise: Math.max(0, tax),
        tds_paise: entryType === 'TDS_194O' ? Math.abs(net) : 0,
        reserve_paise:
          entryType === 'ROLLING_RESERVE_HOLD' || entryType === 'ROLLING_RESERVE_RELEASE'
            ? net
            : 0,
        adjustment_paise:
          entryType === 'CHARGEBACK_DEBIT' ||
          entryType === 'CHARGEBACK_REVERSAL' ||
          entryType === 'FEE_ADJUSTMENT'
            ? net
            : 0,
        net_settled_paise: net,
        settlement_date: settlementDate,
        gateway_status: String(it.status ?? 'SETTLED').toUpperCase(),
        notes: String(it.description ?? ''),
      };
    });
    return {
      rows,
      summary: `Fetched ${rows.length} live Razorpay combined recon rows for ${toIso}`,
    };
  }

  if (params.connector === 'cashfree') {
    const clientId = readConfiguredEnv('CASHFREE_CLIENT_ID');
    const clientSecret = readConfiguredEnv('CASHFREE_CLIENT_SECRET');
    if (!clientId || !clientSecret) {
      throw new ConnectorNotConfiguredError('cashfree', [
        'CASHFREE_CLIENT_ID',
        'CASHFREE_CLIENT_SECRET',
      ]);
    }
    const baseUrl = readConfiguredEnv('CASHFREE_API_BASE') ?? 'https://api.cashfree.com/pg';
    const resp = await fetch(`${baseUrl}/settlement/recon`, {
      method: 'POST',
      headers: {
        'x-client-id': clientId,
        'x-client-secret': clientSecret,
        'x-api-version': '2023-08-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        pagination: { limit: 1000 },
        filters: {
          start_date: `${fromIso}T00:00:00+05:30`,
          end_date: `${toIso}T23:59:59+05:30`,
        },
      }),
    });
    if (!resp.ok) {
      throw new Error(`Cashfree Settlement Recon API returned HTTP ${resp.status}`);
    }
    const payload = (await resp.json()) as { data?: Array<Record<string, unknown>> };
    const rows: GatewaySettlementRecord[] = (payload.data ?? []).map((it) => {
      const eventType = mapApiEntryType(String(it.event_type ?? 'PAYMENT'));
      const settlementAmountPaise = Math.round(Number(it.event_settlement_amount ?? 0) * 100);
      const orderAmountPaise = Math.round(Number(it.order_amount ?? 0) * 100);
      const feePaise = Math.round(Number(it.service_charge ?? 0) * 100);
      const taxPaise = Math.round(Number(it.service_tax ?? 0) * 100);
      return {
        settlement_id: String(it.event_id ?? it.cf_payment_id ?? ''),
        payout_batch_id: String(it.cf_settlement_id ?? ''),
        order_id: String(it.order_id ?? ''),
        utr_number: String(it.settlement_utr ?? '').trim().toUpperCase(),
        gateway: 'cashfree',
        payment_rail: mapApiRail(String(it.payment_method ?? '')),
        card_network: mapApiCardNetwork(String(it.card_network ?? '')),
        entry_type: eventType,
        gross_amount_paise: eventType === 'SALE' ? Math.abs(orderAmountPaise) : 0,
        refund_amount_paise: eventType === 'REFUND' ? Math.abs(orderAmountPaise) : 0,
        mdr_fee_paise: feePaise,
        gst_on_mdr_paise: taxPaise,
        tds_paise: eventType === 'TDS_194O' ? Math.abs(settlementAmountPaise) : 0,
        reserve_paise:
          eventType === 'ROLLING_RESERVE_HOLD' || eventType === 'ROLLING_RESERVE_RELEASE'
            ? settlementAmountPaise
            : 0,
        adjustment_paise:
          eventType === 'CHARGEBACK_DEBIT' ||
          eventType === 'CHARGEBACK_REVERSAL' ||
          eventType === 'FEE_ADJUSTMENT'
            ? settlementAmountPaise
            : 0,
        net_settled_paise: settlementAmountPaise,
        settlement_date: String(it.settlement_date ?? toIso).slice(0, 10),
        gateway_status: String(it.event_status ?? 'SETTLED').toUpperCase(),
        notes: String(it.remarks ?? ''),
      };
    });
    return {
      rows,
      summary: `Fetched ${rows.length} live Cashfree settlement recon rows (${fromIso}..${toIso})`,
    };
  }

  if (params.connector === 'payu') {
    const key = readConfiguredEnv('PAYU_MERCHANT_KEY');
    const salt = readConfiguredEnv('PAYU_SALT');
    if (!key || !salt) {
      throw new ConnectorNotConfiguredError('payu', ['PAYU_MERCHANT_KEY', 'PAYU_SALT']);
    }
    const command = 'get_settlement_details';
    const hash = crypto
      .createHash('sha512')
      .update(`${key}|${command}|${toIso}|${salt}`)
      .digest('hex');
    const body = new URLSearchParams({ key, command, var1: toIso, hash });
    const resp = await fetch('https://info.payu.in/merchant/postservice.php?form=2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!resp.ok) {
      throw new Error(`PayU Settlement API returned HTTP ${resp.status}`);
    }
    const payload = (await resp.json()) as {
      Txn_details?: Array<Record<string, unknown>>;
    };
    const rows: GatewaySettlementRecord[] = (payload.Txn_details ?? []).map((it) => {
      const entryType = mapApiEntryType(String(it.action ?? 'capture'));
      const gross = Math.round(Number(it.transaction_amount ?? 0) * 100);
      const fee = Math.round(Number(it.mer_service_fee ?? 0) * 100);
      const tax = Math.round(Number(it.mer_service_tax ?? 0) * 100);
      const net = Math.round(Number(it.mer_net_amount ?? 0) * 100);
      return {
        settlement_id: String(it.payuid ?? it.mihpayid ?? ''),
        payout_batch_id: String(it.settlement_id ?? ''),
        order_id: String(it.txnid ?? ''),
        utr_number: String(it.utr_number ?? '').trim().toUpperCase(),
        gateway: 'payu',
        payment_rail: mapApiRail(String(it.mode ?? '')),
        card_network: 'standard',
        entry_type: entryType,
        gross_amount_paise: entryType === 'SALE' ? gross : 0,
        refund_amount_paise: entryType === 'REFUND' ? Math.abs(gross) : 0,
        mdr_fee_paise: fee,
        gst_on_mdr_paise: tax,
        tds_paise: 0,
        reserve_paise: 0,
        adjustment_paise: 0,
        net_settled_paise: net,
        settlement_date: String(it.settlement_date ?? toIso).slice(0, 10),
        gateway_status: String(it.status ?? 'SETTLED').toUpperCase(),
      };
    });
    return {
      rows,
      summary: `Fetched ${rows.length} live PayU settlement rows for ${toIso}`,
    };
  }

  if (params.connector === 'paytm') {
    const mid = readConfiguredEnv('PAYTM_MID');
    const key = readConfiguredEnv('PAYTM_MERCHANT_KEY');
    if (!mid || !key) {
      throw new ConnectorNotConfiguredError('paytm', ['PAYTM_MID', 'PAYTM_MERCHANT_KEY']);
    }
    throw new ConnectorNotConfiguredError('paytm', [
      'PAYTM_MID',
      'PAYTM_MERCHANT_KEY',
      'PAYTM_SETTLEMENT_ENDPOINT',
    ]);
  }

  throw new ConnectorNotConfiguredError(params.connector, [
    `${params.connector.toUpperCase()}_API_KEY`,
    `${params.connector.toUpperCase()}_API_SECRET`,
  ]);
}

export async function fetchBankStatementsFromConnector(params: {
  connector: string;
}): Promise<{ rows: BankStatementRecord[]; format: 'csv' | 'mt940' | 'camt053'; summary: string }> {
  const endpoint = readConfiguredEnv('BANK_H2H_FEED_URL');
  const bearerToken = readConfiguredEnv('BANK_H2H_API_TOKEN');
  if (!endpoint || !bearerToken) {
    throw new ConnectorNotConfiguredError(params.connector, [
      'BANK_H2H_FEED_URL',
      'BANK_H2H_API_TOKEN',
    ]);
  }

  const resp = await fetch(endpoint, {
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      Accept: 'text/plain, application/xml, text/csv, application/json',
    },
  });
  if (!resp.ok) {
    throw new Error(`Bank H2H feed endpoint returned HTTP ${resp.status}`);
  }
  const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
  const bodyText = await resp.text();

  if (contentType.includes('xml') || bodyText.trimStart().startsWith('<')) {
    const parsed = parseCamt053BankStatement(bodyText);
    return {
      rows: parsed.rows,
      format: 'camt053',
      summary: `Fetched ${parsed.rows.length} CAMT.053 bank entries from ${params.connector}`,
    };
  }
  if (bodyText.includes(':61:') && bodyText.includes(':20:')) {
    const parsed = parseMt940BankStatement(bodyText);
    return {
      rows: parsed.rows,
      format: 'mt940',
      summary: `Fetched ${parsed.rows.length} MT940 bank entries from ${params.connector}`,
    };
  }
  const parsed = parseBankStatementCsv(bodyText);
  return {
    rows: parsed.rows,
    format: 'csv',
    summary: `Fetched ${parsed.rows.length} CSV bank entries from ${params.connector}`,
  };
}

/**
 * Audit #24: Constant-time HMAC-SHA256 webhook signature verification for live gateway webhooks.
 */
export function verifyGatewayWebhookSignature(params: {
  gateway: GatewayProvider;
  rawBody: string;
  headers: Record<string, string | string[] | undefined>;
}): { ok: boolean; error?: string } {
  const getHeader = (name: string): string => {
    const val = params.headers[name.toLowerCase()];
    return Array.isArray(val) ? val[0] ?? '' : val ?? '';
  };

  if (params.gateway === 'razorpay') {
    const secret = readConfiguredEnv('RAZORPAY_WEBHOOK_SECRET');
    if (!secret) {
      return { ok: false, error: 'RAZORPAY_WEBHOOK_SECRET is not configured on the server.' };
    }
    const sig = getHeader('x-razorpay-signature').trim();
    if (!sig) return { ok: false, error: 'Missing x-razorpay-signature header.' };
    const expected = crypto.createHmac('sha256', secret).update(params.rawBody).digest('hex');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, error: 'Invalid Razorpay webhook HMAC signature.' };
    }
    return { ok: true };
  }

  if (params.gateway === 'cashfree') {
    const secret = readConfiguredEnv('CASHFREE_WEBHOOK_SECRET');
    if (!secret) {
      return { ok: false, error: 'CASHFREE_WEBHOOK_SECRET is not configured on the server.' };
    }
    const sig = getHeader('x-webhook-signature').trim();
    const ts = getHeader('x-webhook-timestamp').trim();
    if (!sig || !ts) {
      return { ok: false, error: 'Missing x-webhook-signature or x-webhook-timestamp header.' };
    }
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${ts}${params.rawBody}`)
      .digest('base64');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, error: 'Invalid Cashfree webhook HMAC signature.' };
    }
    return { ok: true };
  }

  const envKey = `${params.gateway.toUpperCase()}_WEBHOOK_SECRET`;
  const secret = readConfiguredEnv(envKey);
  if (!secret) {
    return { ok: false, error: `${envKey} is not configured on the server.` };
  }
  const sig = getHeader('x-webhook-signature').trim();
  if (!sig) return { ok: false, error: 'Missing x-webhook-signature header.' };
  const expected = crypto.createHmac('sha256', secret).update(params.rawBody).digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, error: `Invalid ${params.gateway} webhook HMAC signature.` };
  }
  return { ok: true };
}

export function normalizeWebhookToGatewayRows(
  gateway: GatewayProvider,
  payload: Record<string, unknown>,
): GatewaySettlementRecord[] {
  const event = String(payload.event ?? payload.type ?? '').toLowerCase();
  const payloadObj = (payload.payload as Record<string, unknown> | undefined) ?? payload;

  // Razorpay settlement.processed or payment.captured webhook shape
  if (gateway === 'razorpay') {
    const settlementEntity = (
      (payloadObj.settlement as Record<string, unknown> | undefined)?.entity ??
      (payloadObj.payment as Record<string, unknown> | undefined)?.entity ??
      payloadObj
    ) as Record<string, unknown>;
    const entityId = String(settlementEntity.id ?? '');
    if (!entityId) return [];
    const amount = Number(settlementEntity.amount ?? 0);
    const fee = Number(settlementEntity.fee ?? 0);
    const tax = Number(settlementEntity.tax ?? 0);
    const entryType: GatewayEntryType = event.includes('refund')
      ? 'REFUND'
      : event.includes('dispute')
        ? 'CHARGEBACK_DEBIT'
        : 'SALE';
    return [
      {
        settlement_id: entityId,
        payout_batch_id: String(settlementEntity.settlement_id ?? ''),
        order_id: String(settlementEntity.order_id ?? ''),
        utr_number: String(settlementEntity.utr ?? '').trim().toUpperCase(),
        gateway: 'razorpay',
        payment_rail: mapApiRail(String(settlementEntity.method ?? '')),
        card_network: mapApiCardNetwork(String(settlementEntity.card_network ?? '')),
        entry_type: entryType,
        gross_amount_paise: entryType === 'SALE' ? Math.abs(amount) : 0,
        refund_amount_paise: entryType === 'REFUND' ? Math.abs(amount) : 0,
        mdr_fee_paise: Math.max(0, fee - tax),
        gst_on_mdr_paise: Math.max(0, tax),
        tds_paise: 0,
        reserve_paise: 0,
        adjustment_paise: entryType === 'CHARGEBACK_DEBIT' ? -Math.abs(amount) : 0,
        net_settled_paise:
          entryType === 'SALE' ? amount - fee : -Math.abs(amount),
        settlement_date: new Date().toISOString().slice(0, 10),
        gateway_status: String(settlementEntity.status ?? 'SETTLED').toUpperCase(),
        notes: `Webhook event: ${event || 'settlement'}`,
      },
    ];
  }

  // Generic / Cashfree / PayU / Paytm webhook settlement line
  const data = ((payload.data as Record<string, unknown> | undefined) ?? payload) as Record<
    string,
    unknown
  >;
  const settlementId = String(
    data.settlement_id ?? data.event_id ?? data.cf_payment_id ?? data.id ?? '',
  );
  if (!settlementId) return [];
  const gross = Math.round(Number(data.gross_amount_inr ?? data.order_amount ?? 0) * 100);
  const net = Math.round(
    Number(data.net_settled_inr ?? data.event_settlement_amount ?? data.order_amount ?? 0) * 100,
  );
  const fee = Math.round(Number(data.mdr_fee_inr ?? data.service_charge ?? 0) * 100);
  const tax = Math.round(Number(data.gst_on_mdr_inr ?? data.service_tax ?? 0) * 100);
  const entryType = mapApiEntryType(String(data.entry_type ?? data.event_type ?? event));

  return [
    {
      settlement_id: settlementId,
      payout_batch_id: String(data.payout_batch_id ?? data.cf_settlement_id ?? ''),
      order_id: String(data.order_id ?? ''),
      utr_number: String(data.utr_number ?? data.settlement_utr ?? '').trim().toUpperCase(),
      gateway,
      payment_rail: mapApiRail(String(data.payment_rail ?? data.payment_method ?? '')),
      card_network: mapApiCardNetwork(String(data.card_network ?? '')),
      entry_type: entryType,
      gross_amount_paise: entryType === 'SALE' ? gross : 0,
      refund_amount_paise: entryType === 'REFUND' ? Math.abs(gross || net) : 0,
      mdr_fee_paise: fee,
      gst_on_mdr_paise: tax,
      tds_paise: entryType === 'TDS_194O' ? Math.abs(net) : 0,
      reserve_paise: 0,
      adjustment_paise: 0,
      net_settled_paise: net,
      settlement_date: String(data.settlement_date ?? new Date().toISOString().slice(0, 10)).slice(
        0,
        10,
      ),
      gateway_status: String(data.gateway_status ?? 'SETTLED').toUpperCase(),
      notes: `Webhook event: ${event || 'settlement'}`,
    },
  ];
}

export { buildDeterministicBankTxnId };
