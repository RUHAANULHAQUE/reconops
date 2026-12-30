import type { ExceptionItem, GeminiTriageResult } from '../types/recon';
import { formatINR } from '../utils/formatters';

/**
 * Audit Item #23: RBI Data-Localization & PII Scrubbing / Tokenization layer for AI Exception Triage.
 *
 * Before any exception payload leaves the server to an external LLM endpoint:
 *   1. Scrubs Indian PII patterns: UPI VPAs (user@okaxis / 9876543210@ybl), mobile numbers,
 *      email addresses, PANs, and 9-18 digit bank/card account numbers.
 *   2. Reversibly tokenizes business identifiers (`orderId`, `merchant_txn_id`, `settlementId`,
 *      `utr`, `bankTxnId`, `bank_account`) into opaque tokens (`ORD_TOK_1`, `UTR_TOK_1`, ...).
 *   3. After receiving the AI triage response, `detokenizeTriageResult` restores the real
 *      identifiers locally for operator display.
 *   4. Provides `buildDeterministicLocalTriage` for `LOCAL_SANDBOX` or when `AI_TRIAGE_DISABLED=true`.
 */

export interface TokenMap {
  tokenToReal: Map<string, string>;
  realToToken: Map<string, string>;
  counters: Record<string, number>;
}

export interface ScrubbedPayload {
  sanitizedPayload: Record<string, unknown>;
  tokenMap: TokenMap;
  piiRedactionCount: number;
}

const UPI_VPA_REGEX =
  /\b[a-zA-Z0-9._-]{2,64}@(okaxis|okhdfcbank|okicici|oksbi|ybl|ibl|axl|paytm|upi|apl|fbl|icici|hdfcbank|sbi|kotak|indus|federal|aubank|yesbank|barodampay|pingpay|naviaxis|airtel|jio|waaxis|wahdfcbank|waicici|wasbi)\b/gi;
const EMAIL_REGEX = /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g;
const INDIAN_MOBILE_REGEX = /(?:\+91[\s-]?)?\b[6-9]\d{9}\b/g;
const PAN_REGEX = /\b[A-Z]{5}\d{4}[A-Z]\b/g;
const LONG_DIGIT_ACCT_REGEX = /\b\d{9,18}\b/g;

function createTokenMap(): TokenMap {
  return {
    tokenToReal: new Map(),
    realToToken: new Map(),
    counters: {},
  };
}

function registerToken(
  map: TokenMap,
  prefix: string,
  realValue: string | null | undefined,
): string {
  const clean = (realValue ?? '').trim();
  if (!clean) return '';
  const existing = map.realToToken.get(clean);
  if (existing) return existing;
  const nextIdx = (map.counters[prefix] ?? 0) + 1;
  map.counters[prefix] = nextIdx;
  const token = `${prefix}_TOK_${nextIdx}`;
  map.realToToken.set(clean, token);
  map.tokenToReal.set(token, clean);
  return token;
}

export function scrubFreeTextPii(
  input: string,
  tokenMap?: TokenMap,
): { text: string; redactions: number } {
  let text = input || '';
  let redactions = 0;

  if (tokenMap) {
    const entries = Array.from(tokenMap.realToToken.entries()).sort(
      (a, b) => b[0].length - a[0].length,
    );
    for (const [real, tok] of entries) {
      if (real.length >= 4 && text.includes(real)) {
        text = text.split(real).join(tok);
      }
    }
  }

  text = text.replace(UPI_VPA_REGEX, () => {
    redactions++;
    return '[REDACTED_VPA]';
  });
  text = text.replace(EMAIL_REGEX, () => {
    redactions++;
    return '[REDACTED_EMAIL]';
  });
  text = text.replace(PAN_REGEX, () => {
    redactions++;
    return '[REDACTED_PAN]';
  });
  text = text.replace(INDIAN_MOBILE_REGEX, () => {
    redactions++;
    return '[REDACTED_PHONE]';
  });
  text = text.replace(LONG_DIGIT_ACCT_REGEX, () => {
    redactions++;
    return '[REDACTED_ACCT]';
  });

  return { text, redactions };
}

const KEY_TOKEN_PREFIX: Record<string, string> = {
  orderId: 'ORD',
  order_id: 'ORD',
  merchantTxnId: 'MTX',
  merchant_txn_id: 'MTX',
  settlementId: 'STL',
  settlement_id: 'STL',
  payoutBatchId: 'BAT',
  payout_batch_id: 'BAT',
  utr: 'UTR',
  utrNumber: 'UTR',
  utr_number: 'UTR',
  utrNumbers: 'UTR',
  utr_numbers: 'UTR',
  linkedBankUtr: 'UTR',
  linked_bank_utr: 'UTR',
  bankTxnId: 'BNK',
  bank_txn_id: 'BNK',
  bankAccount: 'ACCT',
  bank_account: 'ACCT',
};

function collectTokensRecursive(value: unknown, tokenMap: TokenMap, depth = 0): void {
  if (depth > 5 || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 30)) {
      collectTokensRecursive(item, tokenMap, depth + 1);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const prefix = KEY_TOKEN_PREFIX[k];
      if (prefix) {
        if (typeof v === 'string' && v.trim()) {
          registerToken(tokenMap, prefix, v);
        } else if (Array.isArray(v)) {
          for (const elem of v) {
            if (typeof elem === 'string' && elem.trim()) {
              registerToken(tokenMap, prefix, elem);
            }
          }
        }
      } else {
        collectTokensRecursive(v, tokenMap, depth + 1);
      }
    }
  }
}

export function scrubAndTokenizePayload(payload: Record<string, unknown>): ScrubbedPayload {
  const tokenMap = createTokenMap();
  collectTokensRecursive(payload, tokenMap);
  let piiRedactionCount = 0;

  function transform(value: unknown, parentKey = '', depth = 0): unknown {
    if (depth > 5) return '[TRUNCATED]';
    if (value === null || value === undefined) return value;
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const prefix = KEY_TOKEN_PREFIX[parentKey];
      if (prefix && value.trim()) {
        return registerToken(tokenMap, prefix, value);
      }
      const res = scrubFreeTextPii(value, tokenMap);
      piiRedactionCount += res.redactions;
      return res.text;
    }
    if (Array.isArray(value)) {
      const prefix = KEY_TOKEN_PREFIX[parentKey];
      return value.slice(0, 25).map((item) => {
        if (prefix && typeof item === 'string' && item.trim()) {
          return registerToken(tokenMap, prefix, item);
        }
        return transform(item, '', depth + 1);
      });
    }
    if (typeof value === 'object') {
      const clean: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
        clean[k] = transform(v, k, depth + 1);
      }
      return clean;
    }
    return String(value);
  }

  return {
    sanitizedPayload: transform(payload) as Record<string, unknown>,
    tokenMap,
    piiRedactionCount,
  };
}

function detokenizeString(input: string, tokenMap: TokenMap): string {
  let out = input || '';
  for (const [tok, real] of tokenMap.tokenToReal.entries()) {
    if (out.includes(tok)) {
      out = out.split(tok).join(real);
    }
  }
  return out;
}

export function detokenizeTriageResult(
  result: GeminiTriageResult,
  tokenMap: TokenMap,
): GeminiTriageResult {
  return {
    ...result,
    root_cause_hypothesis: detokenizeString(result.root_cause_hypothesis, tokenMap),
    recommended_steps: (result.recommended_steps ?? []).map((s) =>
      detokenizeString(s, tokenMap),
    ),
    ops_ticket_title: detokenizeString(result.ops_ticket_title, tokenMap),
    ops_ticket_body: detokenizeString(result.ops_ticket_body, tokenMap),
    gateway_escalation_email: detokenizeString(result.gateway_escalation_email, tokenMap),
  };
}

function mapSlaSeverityLabel(
  sev: ExceptionItem['sla_severity'],
): GeminiTriageResult['severity'] {
  switch (sev) {
    case 'P0':
      return 'P0 - Critical';
    case 'P1':
      return 'P1 - High';
    case 'P3':
      return 'P3 - Low';
    default:
      return 'P2 - Medium';
  }
}

/**
 * Audit #23 & #26: Deterministic, offline, zero-PII-egress local triage engine.
 * Used in LOCAL_SANDBOX mode or when AI_TRIAGE_DISABLED=true on the server.
 */
export function buildDeterministicLocalTriage(exc: ExceptionItem): GeminiTriageResult {
  const utrRef = exc.utr_numbers.length > 0 ? exc.utr_numbers.join(', ') : 'N/A';
  const expInr = formatINR(exc.exposure_paise);
  const varInr = formatINR(Math.abs(exc.financial_variance_paise));
  const gwLabel = exc.gateway.toUpperCase();
  const severity = mapSlaSeverityLabel(exc.sla_severity);

  let ownerTeam: GeminiTriageResult['owner_team'] = 'Payment Ops';
  let rootCause = exc.deterministic_reason;
  let recommendedSteps: string[] = [];

  switch (exc.exception_type) {
    case 'BANK_CREDIT_MISSING':
      ownerTeam = 'Finance & Accounting';
      rootCause = `Gateway (${gwLabel}) reported settlement UTR ${utrRef} for ${exc.order_id} (${expInr}), but no matching bank credit arrived past the T+N business-day grace window. Funds are at risk of nodal settlement delay or rejection.`;
      recommendedSteps = [
        `Verify UTR ${utrRef} directly in corporate net-banking across all active nodal/current accounts.`,
        `Request NEFT/RTGS payment trace & RBI reference proof from ${gwLabel} Settlement Support.`,
        `Hold ERP clearing posting until bank credit lands or obtain Checker approval before write-off.`,
      ];
      break;
    case 'BANK_AMOUNT_MISMATCH':
      ownerTeam = 'Finance & Accounting';
      rootCause = `Bank UTR ${utrRef} net credit does not reconcile against the signed sum of ${gwLabel} settlement lines (variance ${varInr}). This typically indicates an unrecorded batch-level TDS/Reserve deduction or short bank remittance.`;
      recommendedSteps = [
        `Run \`inspect ${utrRef}\` to review every SALE, REFUND, TDS_194O, Reserve, and Fee line under this UTR.`,
        `Verify whether a batch-level TDS, Reserve, or Fee Adjustment row was omitted from the gateway CSV.`,
        `Escalate short/excess payout discrepancy to ${gwLabel} nodal desk with bank statement extract.`,
      ];
      break;
    case 'FEE_OR_GST_VARIANCE':
      ownerTeam = 'Gateway Partner Support';
      rootCause = `${gwLabel} deducted MDR/GST above contracted rate card for ${exc.payment_rail} (${exc.card_network}), resulting in ${formatINR(Math.abs(exc.fee_variance_paise))} fee variance on ${exc.order_id}. Check contracted slab and card-network classification.`;
      recommendedSteps = [
        `Verify contracted commercial MDR tier & effective date for ${gwLabel} / ${exc.payment_rail} / ${exc.card_network}.`,
        `Raise fee dispute ticket with ${gwLabel} KAM citing settlement line and GST invoice variance.`,
        `Track credit-note fee adjustment in the next T+1 settlement batch.`,
      ];
      break;
    case 'ORPHAN_IN_GATEWAY':
    case 'UNCAPTURED_SETTLED':
      ownerTeam = 'Backend Engineering';
      rootCause = `${gwLabel} settled ${exc.order_id} (${expInr}) without a corresponding CAPTURED order in the merchant OMS. This indicates either a dropped capture webhook or an out-of-sync order state.`;
      recommendedSteps = [
        `Inspect OMS webhook ingestion logs for ${exc.order_id} and gateway settlement IDs.`,
        `Confirm whether goods/services were fulfilled; if unfulfilled, initiate customer refund via ${gwLabel}.`,
        `Backfill the missing OMS order record and re-run incremental reconciliation.`,
      ];
      break;
    case 'CHARGEBACK_DISPUTE':
    case 'UNCOLLECTED_CHARGEBACK_WIN':
      ownerTeam = 'Payment Ops';
      rootCause =
        exc.exception_type === 'UNCOLLECTED_CHARGEBACK_WIN'
          ? `Chargeback case for ${exc.order_id} (${expInr}) is marked WON, but no bank-verified CHARGEBACK_REVERSAL UTR has landed yet. Receivable remains uncollected on the gateway clearing account.`
          : `Chargeback debit of ${expInr} was deducted on ${exc.order_id} by ${gwLabel} under UTR ${utrRef}. Timely representment evidence is required before the card-network deadline.`;
      recommendedSteps = [
        `Review linked dispute via \`chargebacks list\` and confirm representment deadline and ARN.`,
        `Compile delivery/POD & auth logs and update via \`chargebacks update CB-${exc.order_id}\`.`,
        `Verify reversal credit UTR in bank statements before clearing the dispute receivable.`,
      ];
      break;
    case 'REFUND_MISMATCH':
      ownerTeam = 'Payment Ops';
      rootCause = `Refund amount or refund UTR settlement for ${exc.order_id} diverges from merchant OMS refund records by ${varInr}. Separate refund UTR batches or partial refunds should be verified across Leg 1 and Leg 2.`;
      recommendedSteps = [
        `Cross-check merchant refund ID and gateway refund settlement line for ${exc.order_id}.`,
        `Verify whether the refund settled in a separate T+N refund UTR payout.`,
        `Confirm customer refund credit before resolving the exception.`,
      ];
      break;
    case 'DUPLICATE_DEBIT':
    case 'DUPLICATE_MERCHANT_ORDER':
      ownerTeam = 'Backend Engineering';
      rootCause = `Duplicate settlement or duplicate OMS order detected for ${exc.order_id} (${expInr}). Verify whether a duplicate capture occurred or an overlapping CSV file was exported twice.`;
      recommendedSteps = [
        `Run \`inspect ${exc.order_id}\` to inspect all settlement lines and OMS records.`,
        `Confirm customer was not double-charged; trigger gateway reversal if duplicate capture occurred.`,
        `Re-ingest clean OMS file with \`--reset-duplicates\` if caused by duplicate OMS export.`,
      ];
      break;
    default:
      ownerTeam = 'Payment Ops';
      recommendedSteps = [
        `Run \`inspect ${exc.order_id}\` to examine full 3-way Merchant -> Gateway -> Bank diff.`,
        `Verify whether T+1/T+2 rolling settlement arrives in the next daily gateway/bank file.`,
        `Assign owner via \`assign ${exc.order_id} <email>\` and document investigation status.`,
      ];
  }

  return {
    severity,
    sla_hours: exc.sla_hours,
    owner_team: ownerTeam,
    root_cause_hypothesis: `[Deterministic Local Triage] ${rootCause}`,
    recommended_steps: recommendedSteps,
    ops_ticket_title: `[${exc.sla_severity}] ${exc.exception_type} - ${exc.order_id} (${gwLabel} / ${expInr})`,
    ops_ticket_body: `## Summary\n- Order: ${exc.order_id}\n- Gateway / Rail: ${gwLabel} / ${exc.payment_rail} (${exc.card_network})\n- Exception: ${exc.exception_type} (${severity})\n\n## Deterministic Evidence\n- Exposure: ${expInr} (${exc.exposure_side})\n- Financial Variance: ${varInr}\n- UTR(s): ${utrRef}\n- Reason: ${exc.deterministic_reason}\n\n## Acceptance Criteria\n- Verify root cause against gateway settlement & bank statement UTR.\n- Resolve with verified bank proof or Maker-Checker approval.`,
    gateway_escalation_email: `Subject: [${exc.sla_severity}] ${gwLabel} Reconciliation Exception - ${exc.order_id} (${expInr})\n\nHi ${gwLabel} Settlement Desk,\n\nWe observed a ${exc.exception_type} discrepancy on Order ${exc.order_id} (Rail: ${exc.payment_rail}, UTR: ${utrRef}, Exposure: ${expInr}).\n\nDeterministic Finding: ${exc.deterministic_reason}\n\nKindly share the settlement trace / credit note timeline within our ${exc.sla_hours}h SLA.\n\nRegards,\nReconOps Finance Operations`,
    generated_at: new Date().toISOString(),
    model: 'deterministic-local-v1',
  };
}
