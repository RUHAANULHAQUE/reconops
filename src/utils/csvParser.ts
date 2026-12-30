import {
  AiTriageResult,
  AuditLogEntry,
  EXCEPTION_CATEGORY_LABELS,
  ExceptionWorkflowState,
  GatewaySettlementRow,
  MerchantLedgerRow,
  PaymentRail,
  PAYMENT_RAILS,
  ReconResult,
  ReconRules,
} from '../types/recon';
import {
  formatINR,
  formatPct,
  formatSignedINR,
  formatTimestampIST,
  paiseToRupees,
  rupeesToPaise,
} from './formatters';

export const MERCHANT_CSV_HEADERS = [
  'order_id',
  'merchant_txn_id',
  'payment_rail',
  'gross_amount_inr',
  'refund_amount_inr',
  'expected_net_inr',
  'txn_timestamp',
  'order_status',
] as const;

export const GATEWAY_CSV_HEADERS = [
  'settlement_id',
  'order_id',
  'utr_number',
  'payment_rail',
  'gross_amount_inr',
  'refund_amount_inr',
  'mdr_fee_inr',
  'gst_on_mdr_inr',
  'net_settled_inr',
  'settlement_date',
  'gateway_status',
] as const;

/**
 * RFC-4180 compliant CSV parser supporting quoted fields, embedded commas,
 * escaped double quotes (""), and LF/CRLF line breaks.
 */
export function parseCSVText(text: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  const cleanText = text.replace(/^\uFEFF/, ''); // strip UTF-8 BOM

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    const next = cleanText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentField += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentField += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        currentRow.push(currentField.trim());
        currentField = '';
      } else if (ch === '\r' && next === '\n') {
        currentRow.push(currentField.trim());
        if (currentRow.some((cell) => cell.length > 0)) {
          rows.push(currentRow);
        }
        currentRow = [];
        currentField = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        currentRow.push(currentField.trim());
        if (currentRow.some((cell) => cell.length > 0)) {
          rows.push(currentRow);
        }
        currentRow = [];
        currentField = '';
      } else {
        currentField += ch;
      }
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField.trim());
    if (currentRow.some((cell) => cell.length > 0)) {
      rows.push(currentRow);
    }
  }

  return rows;
}

function normalizeRail(raw: string): PaymentRail {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'upi') return 'UPI';
  if (cleaned === 'credit card' || cleaned === 'credit_card' || cleaned === 'cc') {
    return 'Credit Card';
  }
  if (cleaned === 'debit card' || cleaned === 'debit_card' || cleaned === 'dc') {
    return 'Debit Card';
  }
  if (cleaned === 'netbanking' || cleaned === 'net banking' || cleaned === 'nb') {
    return 'NetBanking';
  }
  const exact = PAYMENT_RAILS.find((r) => r.toLowerCase() === cleaned);
  if (exact) return exact;
  throw new Error(`Unsupported payment_rail value "${raw}". Expected one of: ${PAYMENT_RAILS.join(', ')}.`);
}

function parseRupeeField(raw: string, fieldName: string, rowNum: number): number {
  const cleaned = raw.replace(/[₹,\s]/g, '');
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Row ${rowNum}: Invalid numeric amount "${raw}" for ${fieldName}.`);
  }
  return rupeesToPaise(parsed);
}

export function parseMerchantLedgerCSV(csvText: string): MerchantLedgerRow[] {
  const matrix = parseCSVText(csvText);
  if (matrix.length < 2) {
    throw new Error('Merchant ledger CSV must contain a header row and at least one data row.');
  }

  const headerMap = new Map<string, number>();
  matrix[0].forEach((h, idx) => headerMap.set(h.trim().toLowerCase(), idx));

  const missing = MERCHANT_CSV_HEADERS.filter((col) => !headerMap.has(col));
  if (missing.length > 0) {
    throw new Error(`Merchant ledger CSV is missing required columns: ${missing.join(', ')}`);
  }

  const rows: MerchantLedgerRow[] = [];
  for (let i = 1; i < matrix.length; i++) {
    const line = matrix[i];
    const get = (col: string) => line[headerMap.get(col)!] ?? '';
    const orderId = get('order_id');
    if (!orderId) {
      throw new Error(`Row ${i + 1}: order_id is required.`);
    }

    rows.push({
      order_id: orderId,
      merchant_txn_id: get('merchant_txn_id'),
      payment_rail: normalizeRail(get('payment_rail')),
      gross_amount_paise: parseRupeeField(get('gross_amount_inr'), 'gross_amount_inr', i + 1),
      refund_amount_paise: parseRupeeField(get('refund_amount_inr'), 'refund_amount_inr', i + 1),
      expected_net_paise: parseRupeeField(get('expected_net_inr'), 'expected_net_inr', i + 1),
      txn_timestamp: get('txn_timestamp'),
      order_status: get('order_status') || 'CAPTURED',
    });
  }

  return rows;
}

export function parseGatewaySettlementCSV(csvText: string): GatewaySettlementRow[] {
  const matrix = parseCSVText(csvText);
  if (matrix.length < 2) {
    throw new Error('Gateway settlement CSV must contain a header row and at least one data row.');
  }

  const headerMap = new Map<string, number>();
  matrix[0].forEach((h, idx) => headerMap.set(h.trim().toLowerCase(), idx));

  const missing = GATEWAY_CSV_HEADERS.filter((col) => !headerMap.has(col));
  if (missing.length > 0) {
    throw new Error(`Gateway settlement CSV is missing required columns: ${missing.join(', ')}`);
  }

  const rows: GatewaySettlementRow[] = [];
  for (let i = 1; i < matrix.length; i++) {
    const line = matrix[i];
    const get = (col: string) => line[headerMap.get(col)!] ?? '';
    const orderId = get('order_id');
    const settlementId = get('settlement_id');
    if (!orderId || !settlementId) {
      throw new Error(`Row ${i + 1}: settlement_id and order_id are required.`);
    }

    rows.push({
      settlement_id: settlementId,
      order_id: orderId,
      utr_number: get('utr_number'),
      payment_rail: normalizeRail(get('payment_rail')),
      gross_amount_paise: parseRupeeField(get('gross_amount_inr'), 'gross_amount_inr', i + 1),
      refund_amount_paise: parseRupeeField(get('refund_amount_inr'), 'refund_amount_inr', i + 1),
      mdr_fee_paise: parseRupeeField(get('mdr_fee_inr'), 'mdr_fee_inr', i + 1),
      gst_on_mdr_paise: parseRupeeField(get('gst_on_mdr_inr'), 'gst_on_mdr_inr', i + 1),
      net_settled_paise: parseRupeeField(get('net_settled_inr'), 'net_settled_inr', i + 1),
      settlement_date: get('settlement_date'),
      gateway_status: get('gateway_status') || 'SETTLED',
    });
  }

  return rows;
}

export function escapeCSVCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function serializeMerchantLedgerCSV(rows: MerchantLedgerRow[]): string {
  const lines = [MERCHANT_CSV_HEADERS.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.order_id,
        r.merchant_txn_id,
        r.payment_rail,
        paiseToRupees(r.gross_amount_paise).toFixed(2),
        paiseToRupees(r.refund_amount_paise).toFixed(2),
        paiseToRupees(r.expected_net_paise).toFixed(2),
        r.txn_timestamp,
        r.order_status,
      ]
        .map(escapeCSVCell)
        .join(',')
    );
  }
  return lines.join('\n');
}

export function serializeGatewaySettlementCSV(rows: GatewaySettlementRow[]): string {
  const lines = [GATEWAY_CSV_HEADERS.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.settlement_id,
        r.order_id,
        r.utr_number,
        r.payment_rail,
        paiseToRupees(r.gross_amount_paise).toFixed(2),
        paiseToRupees(r.refund_amount_paise).toFixed(2),
        paiseToRupees(r.mdr_fee_paise).toFixed(2),
        paiseToRupees(r.gst_on_mdr_paise).toFixed(2),
        paiseToRupees(r.net_settled_paise).toFixed(2),
        r.settlement_date,
        r.gateway_status,
      ]
        .map(escapeCSVCell)
        .join(',')
    );
  }
  return lines.join('\n');
}

export function buildExceptionReportCSV(
  recon: ReconResult,
  workflowMap: Record<string, ExceptionWorkflowState>,
  triageMap: Record<string, AiTriageResult>
): string {
  const headers = [
    'exception_id',
    'order_id',
    'exception_category',
    'payment_rail',
    'workflow_status',
    'resolution_note',
    'merchant_gross_inr',
    'merchant_refund_inr',
    'expected_mdr_inr',
    'expected_gst_inr',
    'expected_net_inr',
    'gateway_utrs',
    'gateway_net_settled_inr',
    'financial_variance_inr',
    'financial_exposure_inr',
    'variance_paise',
    'deterministic_reason',
    'ai_severity',
    'ai_sla_hours',
    'ai_owner_team',
    'ai_root_cause_hypothesis',
    'ai_ops_ticket_title',
  ];

  const lines = [headers.join(',')];
  for (const ex of recon.exceptions) {
    const wf = workflowMap[ex.id];
    const ai = triageMap[ex.id];
    const gwNetTotal = ex.gatewayRows.reduce((acc, g) => acc + g.net_settled_paise, 0);
    const utrs = ex.gatewayRows.map((g) => g.utr_number).join(' | ');

    lines.push(
      [
        ex.id,
        ex.orderId,
        ex.category,
        ex.paymentRail,
        wf?.status ?? 'Open',
        wf?.resolutionNote ?? '',
        ex.merchantRow ? paiseToRupees(ex.merchantRow.gross_amount_paise).toFixed(2) : '',
        ex.merchantRow ? paiseToRupees(ex.merchantRow.refund_amount_paise).toFixed(2) : '',
        ex.expectedCalc ? paiseToRupees(ex.expectedCalc.expectedMdrPaise).toFixed(2) : '',
        ex.expectedCalc ? paiseToRupees(ex.expectedCalc.expectedGstPaise).toFixed(2) : '',
        ex.expectedCalc ? paiseToRupees(ex.expectedCalc.expectedNetPaise).toFixed(2) : '',
        utrs,
        ex.gatewayRows.length > 0 ? paiseToRupees(gwNetTotal).toFixed(2) : '',
        paiseToRupees(ex.financialVariancePaise).toFixed(2),
        paiseToRupees(ex.exposurePaise).toFixed(2),
        ex.financialVariancePaise,
        ex.deterministicReason,
        ai?.severity ?? '',
        ai?.sla_hours ?? '',
        ai?.owner_team ?? '',
        ai?.root_cause_hypothesis ?? '',
        ai?.ops_ticket_title ?? '',
      ]
        .map(escapeCSVCell)
        .join(',')
    );
  }
  return lines.join('\n');
}

export function buildExecutiveSummaryMarkdown(
  recon: ReconResult,
  rules: ReconRules,
  workflowMap: Record<string, ExceptionWorkflowState>,
  triageMap: Record<string, AiTriageResult>,
  auditLog: AuditLogEntry[]
): string {
  const openCount = recon.exceptions.filter((e) => {
    const status = workflowMap[e.id]?.status ?? 'Open';
    return status !== 'Resolved' && status !== 'Written Off';
  }).length;

  const resolvedCount = recon.exceptions.length - openCount;
  const lines: string[] = [
    '# ReconOps — Executive Payment Reconciliation Summary',
    '',
    `- **Generated At**: ${formatTimestampIST(new Date().toISOString())}`,
    `- **Reconciliation Cutoff Reference**: ${formatTimestampIST(recon.referenceTimestamp)}`,
    `- **Active Policy**: UPI ${rules.mdrRatesPct.UPI.toFixed(2)}% | Debit Card ${rules.mdrRatesPct['Debit Card'].toFixed(2)}% | Credit Card ${rules.mdrRatesPct['Credit Card'].toFixed(2)}% | NetBanking ${rules.mdrRatesPct.NetBanking.toFixed(2)}% | GST on MDR ${rules.gstOnMdrPct.toFixed(1)}% | Tolerance ${formatINR(rules.roundingTolerancePaise)} | SLA Cutoff ${rules.slaCutoffHours}h`,
    '',
    '## 1. Headline KPIs',
    '',
    '| Metric | Value |',
    '| --- | ---: |',
    `| Total Merchant Volume (Gross) | ${formatINR(recon.summary.totalMerchantVolumePaise)} |`,
    `| Total Expected Net Settlement | ${formatINR(recon.summary.totalExpectedNetPaise)} |`,
    `| Total Gateway Settled | ${formatINR(recon.summary.totalGatewaySettledPaise)} |`,
    `| Net Financial Variance | ${formatSignedINR(recon.summary.netFinancialVariancePaise)} |`,
    `| Gross Financial Exposure | ${formatINR(recon.summary.totalFinancialExposurePaise)} |`,
    `| Auto-Match Rate | ${formatPct(recon.summary.autoMatchRatePct)} (${recon.summary.matchedCount}/${recon.summary.totalMerchantOrders} merchant orders) |`,
    `| Open Exceptions | ${openCount} open (${resolvedCount} resolved/written off) |`,
    '',
    '## 2. Exception Breakdown by Category',
    '',
    '| Exception Type | Count | Financial Exposure (INR) | Timing Pending (INR) |',
    '| --- | ---: | ---: | ---: |',
    ...recon.categoryBreakdown.map(
      (c) =>
        `| ${c.label} (\`${c.category}\`) | ${c.count} | ${formatINR(c.exposurePaise)} | ${formatINR(c.pendingPaise)} |`
    ),
    '',
    '## 3. Payment Rail Performance',
    '',
    '| Payment Rail | Merchant Orders | Matched % | Gross Volume (INR) | Fee/GST Variance (INR) | Open Exceptions |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...recon.railSummary.map(
      (r) =>
        `| ${r.rail} | ${r.merchantCount} | ${formatPct(r.matchedPct)} | ${formatINR(r.volumePaise)} | ${formatSignedINR(r.feeVariancePaise)} | ${r.openExceptionsCount} |`
    ),
    '',
    '## 4. Active Exceptions Register',
    '',
    ...recon.exceptions.map((ex) => {
      const wf = workflowMap[ex.id]?.status ?? 'Open';
      const ai = triageMap[ex.id];
      const sevText = ai ? ` | AI: ${ai.severity} (${ai.owner_team}, ${ai.sla_hours}h SLA)` : '';
      return `- **${ex.orderId}** [${EXCEPTION_CATEGORY_LABELS[ex.category]}] (${ex.paymentRail}) — Status: ${wf} | Variance: ${formatSignedINR(ex.financialVariancePaise)}${sevText}\n  - ${ex.deterministicReason}`;
    }),
    '',
    `## 5. Audit Trail Snapshot (${auditLog.length} total immutable entries)`,
    '',
    ...auditLog
      .slice(0, 10)
      .map(
        (entry) =>
          `- \`${formatTimestampIST(entry.timestamp)}\` **${entry.actionType}** (${entry.actor}): ${entry.summary}`
      ),
    '',
  ];

  return lines.join('\n');
}

export function triggerFileDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}
