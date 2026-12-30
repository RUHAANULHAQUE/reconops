import { AiTriageResult, ReconException, ReconRules } from '../types/recon';
import { formatINR, formatSignedINR, formatTimestampIST } from '../utils/formatters';

/**
 * Builds a strictly read-only deterministic payload from reconEngine outputs
 * to pass to the server-side Gemini triage endpoint.
 * Gemini never computes or modifies any financial figure.
 */
export function buildDeterministicTriagePayload(
  exception: ReconException,
  rules: ReconRules,
  referenceTimestamp: string
) {
  return {
    exceptionId: exception.id,
    orderId: exception.orderId,
    category: exception.category,
    paymentRail: exception.paymentRail,
    deterministicReason: exception.deterministicReason,
    reconciliationCutoffReferenceIST: formatTimestampIST(referenceTimestamp),
    ageHours: exception.ageHours,
    activePolicy: {
      contractedMdrPct: rules.mdrRatesPct[exception.paymentRail],
      gstOnMdrPct: rules.gstOnMdrPct,
      roundingToleranceInr: formatINR(rules.roundingTolerancePaise),
      slaCutoffHours: rules.slaCutoffHours,
    },
    merchantRecord: exception.merchantRow
      ? {
          merchantTxnId: exception.merchantRow.merchant_txn_id,
          orderStatus: exception.merchantRow.order_status,
          txnTimestampIST: formatTimestampIST(exception.merchantRow.txn_timestamp),
          grossAmountInr: formatINR(exception.merchantRow.gross_amount_paise),
          refundAmountInr: formatINR(exception.merchantRow.refund_amount_paise),
          ledgerExpectedNetInr: formatINR(exception.merchantRow.expected_net_paise),
        }
      : null,
    expectedDeterministicFees: exception.expectedCalc
      ? {
          contractedMdrPct: exception.expectedCalc.contractedMdrPct,
          expectedMdrInr: formatINR(exception.expectedCalc.expectedMdrPaise),
          expectedGstInr: formatINR(exception.expectedCalc.expectedGstPaise),
          calculatedExpectedNetInr: formatINR(exception.expectedCalc.expectedNetPaise),
        }
      : null,
    gatewayRecords: exception.gatewayRows.map((g) => ({
      settlementId: g.settlement_id,
      utrNumber: g.utr_number,
      settlementDate: g.settlement_date,
      gatewayStatus: g.gateway_status,
      grossAmountInr: formatINR(g.gross_amount_paise),
      refundAmountInr: formatINR(g.refund_amount_paise),
      mdrChargedInr: formatINR(g.mdr_fee_paise),
      gstChargedInr: formatINR(g.gst_on_mdr_paise),
      netSettledInr: formatINR(g.net_settled_paise),
    })),
    deterministicVariances: {
      financialVarianceInr: formatSignedINR(exception.financialVariancePaise),
      financialVariancePaise: exception.financialVariancePaise,
      financialExposureInr: formatINR(exception.exposurePaise),
      pendingSettlementInr: formatINR(exception.pendingSettlementPaise),
      mdrVarianceInr: formatSignedINR(exception.mdrVariancePaise),
      gstVarianceInr: formatSignedINR(exception.gstVariancePaise),
      grossDiffInr: formatSignedINR(exception.grossDiffPaise),
      refundDiffInr: formatSignedINR(exception.refundDiffPaise),
    },
  };
}

/**
 * Calls the server-side /api/triage endpoint for a single deterministic exception.
 * Never imports @google/genai on the client.
 */
export async function runExceptionTriage(
  exception: ReconException,
  rules: ReconRules,
  referenceTimestamp: string
): Promise<AiTriageResult> {
  const payload = buildDeterministicTriagePayload(exception, rules, referenceTimestamp);

  const response = await fetch('/api/triage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ exceptionDiff: payload }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      typeof data?.error === 'string'
        ? data.error
        : `Triage service returned HTTP ${response.status}.`
    );
  }

  if (!data?.triage) {
    throw new Error('Malformed triage response from server.');
  }

  return data.triage as AiTriageResult;
}
