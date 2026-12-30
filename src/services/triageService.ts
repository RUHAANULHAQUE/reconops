import type { ExceptionItem, GeminiTriageResult } from '../types/recon.ts';
import { auth } from '../lib/firebase.ts';
import { formatINR, formatSignedINR } from '../utils/formatters.ts';
export { buildDeterministicLocalTriage } from './aiPrivacy.ts';

function buildExceptionDiffPayload(exception: ExceptionItem) {
  return {
    orderId: exception.order_id,
    exceptionType: exception.exception_type,
    exposureSide: exception.exposure_side,
    gateway: exception.gateway,
    paymentRail: exception.payment_rail,
    cardNetwork: exception.card_network,
    appliedMdrPct: `${(exception.applied_mdr_bps / 100).toFixed(2)}%`,
    utrNumbers: exception.utr_numbers,
    slaSeverity: exception.sla_severity,
    slaHours: exception.sla_hours,
    expectedMdrInr: formatINR(exception.expected_mdr_paise),
    expectedGstInr: formatINR(exception.expected_gst_paise),
    expectedNetInr: formatINR(exception.expected_net_paise),
    actualMdrInr: formatINR(exception.actual_mdr_paise),
    actualGstInr: formatINR(exception.actual_gst_paise),
    gatewayNetSettledInr: formatINR(exception.actual_net_settled_paise),
    bankCreditedInr: formatINR(exception.bank_credited_paise),
    feeVarianceInr: formatSignedINR(exception.fee_variance_paise),
    bankVarianceInr: formatSignedINR(exception.bank_variance_paise),
    financialVarianceInr: formatSignedINR(exception.financial_variance_paise),
    exposureInr: formatINR(exception.exposure_paise),
    deterministicReason: exception.deterministic_reason,
    merchantRecord: exception.merchant_record,
    gatewaySettlements: exception.gateway_records.map((g) => ({
      settlementId: g.settlement_id,
      utr: g.utr_number,
      entryType: g.entry_type,
      netSettledInr: formatINR(g.net_settled_paise),
      settlementDate: g.settlement_date,
      status: g.gateway_status,
      notes: g.notes,
    })),
    bankCredits: exception.bank_records.map((b) => ({
      bankTxnId: b.bank_txn_id,
      utr: b.utr_number,
      valueDate: b.value_date,
      creditInr: formatINR(b.credit_paise),
      narration: b.narration,
    })),
  };
}

async function getRequiredAuthHeader(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Authentication required for AI triage. Run `login` first.');
  }
  const token = await user.getIdToken();
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

export async function requestAiTriage(exception: ExceptionItem): Promise<GeminiTriageResult> {
  const headers = await getRequiredAuthHeader();
  const res = await fetch('/api/triage', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      exceptionDiff: buildExceptionDiffPayload(exception),
      exceptionDbId: exception.db_id,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `AI Triage request failed (HTTP ${res.status})`);
  }
  return data.triage as GeminiTriageResult;
}

export async function requestAiTriageByTarget(
  target: string,
  batchId?: number | null,
): Promise<GeminiTriageResult> {
  const headers = await getRequiredAuthHeader();
  const res = await fetch('/api/triage', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      target,
      batchId: batchId ?? undefined,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `AI Triage request failed (HTTP ${res.status})`);
  }
  return data.triage as GeminiTriageResult;
}

export async function requestBatchAiTriage(
  exceptions: ExceptionItem[],
): Promise<Array<{ orderId: string; triage?: GeminiTriageResult; error?: string }>> {
  const headers = await getRequiredAuthHeader();
  const res = await fetch('/api/triage/batch', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      items: exceptions.slice(0, 10).map((e) => ({
        exceptionDiff: buildExceptionDiffPayload(e),
        exceptionDbId: e.db_id,
      })),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Batch AI Triage failed (HTTP ${res.status})`);
  }
  return (data.results ?? []) as Array<{
    orderId: string;
    triage?: GeminiTriageResult;
    error?: string;
  }>;
}
