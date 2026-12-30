import type {
  AdjustmentLedgerItem,
  ExceptionItem,
  MatchedLedgerItem,
  ReconResult,
} from '../types/recon.ts';
import { formatINR, formatSignedINR } from './formatters.ts';

/**
 * Prevents CSV spreadsheet formula injection (=, +, -, @) when exporting local CSVs.
 */
export function sanitizeCsvCell(value: string | number | null | undefined): string {
  const str = String(value ?? '');
  const guarded = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\n\r]/.test(guarded)) {
    return `"${guarded.replace(/"/g, '""')}"`;
  }
  return guarded;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function toRupeesFixed(paise: number): string {
  return (paise / 100).toFixed(2);
}

/**
 * Tally Prime TallyXML Receipt & Journal Voucher Batch (Indian GST CGST 9% + SGST 9% split).
 */
export function buildTallyXml(
  batchCode: string,
  matched: MatchedLedgerItem[],
  adjustments: AdjustmentLedgerItem[],
): string {
  const totalBankDr = matched.reduce((s, m) => s + m.actual_net_settled_paise, 0);
  const totalMdrDr = matched.reduce((s, m) => s + m.actual_mdr_paise, 0);
  const totalGstDr = matched.reduce((s, m) => s + m.actual_gst_paise, 0);
  const cgstDr = Math.floor(totalGstDr / 2);
  const sgstDr = totalGstDr - cgstDr;
  const totalGrossCr = matched.reduce((s, m) => s + (m.gross_amount_paise - m.refund_amount_paise), 0);

  const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const adjVouchers = adjustments
    .map((a) => {
      const amt = toRupeesFixed(Math.abs(a.amount_paise));
      const isDebit = a.amount_paise < 0;
      const ledgerName =
        a.adjustment_type === 'TDS_194O'
          ? 'TDS Receivable u/s 194O'
          : a.adjustment_type.includes('RESERVE')
            ? 'Payment Gateway Rolling Reserve'
            : a.adjustment_type.includes('CHARGEBACK')
              ? 'Chargeback Disputes Control A/c'
              : 'Instant Refund Fee Expense';
      return `    <TALLYMESSAGE xmlns:UDF="TallyUDF">
      <VOUCHER VCHTYPE="Journal" ACTION="Create">
        <DATE>${escapeXml(a.settlement_date.replace(/-/g, '') || dateTag)}</DATE>
        <VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>
        <NARRATION>${escapeXml(`${batchCode} | ${a.adjustment_type} | ${a.order_id} | UTR ${a.utr_number}`)}</NARRATION>
        <ALLLEDGERENTRIES.LIST>
          <LEDGERNAME>${escapeXml(ledgerName)}</LEDGERNAME>
          <ISDEEMEDPOSITIVE>${isDebit ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE>
          <AMOUNT>${isDebit ? `-${amt}` : amt}</AMOUNT>
        </ALLLEDGERENTRIES.LIST>
        <ALLLEDGERENTRIES.LIST>
          <LEDGERNAME>${escapeXml(`${a.gateway.toUpperCase()} Nodal Clearing A/c`)}</LEDGERNAME>
          <ISDEEMEDPOSITIVE>${isDebit ? 'No' : 'Yes'}</ISDEEMEDPOSITIVE>
          <AMOUNT>${isDebit ? amt : `-${amt}`}</AMOUNT>
        </ALLLEDGERENTRIES.LIST>
      </VOUCHER>
    </TALLYMESSAGE>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <VOUCHER VCHTYPE="Journal" ACTION="Create">
            <DATE>${dateTag}</DATE>
            <VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>
            <NARRATION>${escapeXml(`ReconOps 3-Way Verified Settlement Batch ${batchCode} (${matched.length} orders)`)}</NARRATION>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>HDFC Current A/c 50200048192011</LEDGERNAME>
              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
              <AMOUNT>-${toRupeesFixed(totalBankDr)}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>Payment Gateway MDR Charges</LEDGERNAME>
              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
              <AMOUNT>-${toRupeesFixed(totalMdrDr)}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>Input CGST @ 9%</LEDGERNAME>
              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
              <AMOUNT>-${toRupeesFixed(cgstDr)}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>Input SGST @ 9%</LEDGERNAME>
              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
              <AMOUNT>-${toRupeesFixed(sgstDr)}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>Merchant Sales Clearing A/c</LEDGERNAME>
              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
              <AMOUNT>${toRupeesFixed(totalGrossCr)}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>
          </VOUCHER>
        </TALLYMESSAGE>
${adjVouchers}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;
}

/**
 * Zoho Books Manual Journal Import CSV.
 */
export function buildZohoBooksCsv(
  batchCode: string,
  matched: MatchedLedgerItem[],
  adjustments: AdjustmentLedgerItem[],
): string {
  const header = 'Journal Date,Reference Number,Journal Number Prefix,Notes,Account,Description,Debit,Credit,Currency Code';
  const today = new Date().toISOString().slice(0, 10);
  const lines: string[] = [header];

  const totalBank = matched.reduce((s, m) => s + m.actual_net_settled_paise, 0);
  const totalMdr = matched.reduce((s, m) => s + m.actual_mdr_paise, 0);
  const totalGst = matched.reduce((s, m) => s + m.actual_gst_paise, 0);
  const totalSales = matched.reduce((s, m) => s + (m.gross_amount_paise - m.refund_amount_paise), 0);

  const pushRow = (acc: string, desc: string, dr: number, cr: number) => {
    lines.push(
      [
        today,
        batchCode,
        'RECON-',
        `3-Way Verified Batch ${batchCode}`,
        acc,
        desc,
        dr > 0 ? toRupeesFixed(dr) : '0.00',
        cr > 0 ? toRupeesFixed(cr) : '0.00',
        'INR',
      ]
        .map(sanitizeCsvCell)
        .join(','),
    );
  };

  pushRow('HDFC Current Account', `3-Way Verified UTR Bank Credits (${matched.length} orders)`, totalBank, 0);
  pushRow('Bank & Payment Gateway Charges (MDR)', 'Contracted MDR across UPI/Cards/NB', totalMdr, 0);
  pushRow('Input Tax Credit - GST on MDR (18%)', '18% GST on Payment Gateway MDR', totalGst, 0);
  pushRow('Undeposited Merchant Sales Clearing', 'Cleared settled sales net of refunds', 0, totalSales);

  for (const a of adjustments) {
    const abs = Math.abs(a.amount_paise);
    const acc =
      a.adjustment_type === 'TDS_194O'
        ? 'TDS Receivable u/s 194O'
        : a.adjustment_type.includes('RESERVE')
          ? 'Gateway Rolling Reserve'
          : a.adjustment_type.includes('CHARGEBACK')
            ? 'Chargeback Receivable / Dispute'
            : 'Instant Refund Fee Expense';
    if (a.amount_paise < 0) {
      pushRow(acc, `${a.adjustment_type} ${a.order_id} (${a.utr_number})`, abs, 0);
      pushRow(`${a.gateway.toUpperCase()} Clearing`, `Offset ${a.settlement_id}`, 0, abs);
    } else {
      pushRow(`${a.gateway.toUpperCase()} Clearing`, `${a.adjustment_type} ${a.order_id}`, abs, 0);
      pushRow(acc, `Release ${a.settlement_id}`, 0, abs);
    }
  }

  return lines.join('\n');
}

/**
 * NetSuite Journal Entry Import CSV.
 */
export function buildNetSuiteCsv(
  batchCode: string,
  matched: MatchedLedgerItem[],
  adjustments: AdjustmentLedgerItem[],
): string {
  const header = 'External ID,TranDate,Subsidiary,Currency,Account Number,Account Name,Debit,Credit,Memo,Department';
  const today = new Date().toISOString().slice(0, 10);
  const lines: string[] = [header];

  const totalBank = matched.reduce((s, m) => s + m.actual_net_settled_paise, 0);
  const totalMdr = matched.reduce((s, m) => s + m.actual_mdr_paise, 0);
  const totalGst = matched.reduce((s, m) => s + m.actual_gst_paise, 0);
  const totalSales = matched.reduce((s, m) => s + (m.gross_amount_paise - m.refund_amount_paise), 0);

  const push = (acctNo: string, acctName: string, dr: number, cr: number, memo: string) => {
    lines.push(
      [
        `JE-${batchCode}`,
        today,
        'India FinTech Pvt Ltd',
        'INR',
        acctNo,
        acctName,
        dr > 0 ? toRupeesFixed(dr) : '',
        cr > 0 ? toRupeesFixed(cr) : '',
        memo,
        'Payment Operations',
      ]
        .map(sanitizeCsvCell)
        .join(','),
    );
  };

  push('1010', 'HDFC Nodal Operating Bank', totalBank, 0, `3-way confirmed credits ${batchCode}`);
  push('5120', 'Payment Processing MDR Expense', totalMdr, 0, `Tiered MDR ${batchCode}`);
  push('1410', 'GST Input Credit Receivable', totalGst, 0, `18% GST on MDR ${batchCode}`);
  push('1190', 'Payment Gateway Clearing A/c', 0, totalSales, `Cleared orders ${batchCode}`);

  for (const a of adjustments) {
    const abs = Math.abs(a.amount_paise);
    const dr = a.amount_paise < 0 ? abs : 0;
    const cr = a.amount_paise > 0 ? abs : 0;
    push('2145', `Adjustment - ${a.adjustment_type}`, dr, cr, `${a.order_id} | UTR ${a.utr_number}`);
    push('1190', 'Payment Gateway Clearing A/c', cr, dr, `Offset ${a.settlement_id}`);
  }

  return lines.join('\n');
}

/**
 * Local Jira Ticket JSON Payload (ready for Jira REST API v3 import / CLI paste).
 */
export function buildJiraPayloadJson(exc: ExceptionItem): string {
  const title =
    exc.triage?.ops_ticket_title ??
    `[${exc.sla_severity}] ${exc.exception_type} on ${exc.order_id} (${formatSignedINR(exc.financial_variance_paise)})`;
  const description =
    exc.triage?.ops_ticket_body ??
    `Deterministic 3-Way Variance Report\n\n- Order ID: ${exc.order_id}\n- Gateway: ${exc.gateway.toUpperCase()}\n- Rail / Network: ${exc.payment_rail} (${exc.card_network})\n- UTR(s): ${exc.utr_numbers.join(', ') || 'NONE'}\n- Financial Variance: ${formatSignedINR(exc.financial_variance_paise)}\n- Exposure: ${formatINR(exc.exposure_paise)}\n- SLA Deadline: ${exc.sla_deadline_at}\n- Reason: ${exc.deterministic_reason}`;

  return JSON.stringify(
    {
      fields: {
        project: { key: 'PAYOPS' },
        issuetype: { name: 'Incident' },
        priority: { name: exc.sla_severity === 'P0' ? 'Highest' : exc.sla_severity === 'P1' ? 'High' : 'Medium' },
        summary: title,
        description,
        labels: ['reconops', exc.exception_type.toLowerCase(), exc.gateway, exc.sla_severity.toLowerCase()],
      },
    },
    null,
    2,
  );
}

/**
 * Local Slack Block Kit JSON Payload.
 */
export function buildSlackBlockKitJson(exc: ExceptionItem): string {
  return JSON.stringify(
    {
      text: `[${exc.sla_severity}] ReconOps Exception: ${exc.order_id} (${exc.exception_type})`,
      blocks: [
        {
          type: 'header',
          text: {
            type: 'plain_text',
            text: `[${exc.sla_severity}] ${exc.exception_type} — ${exc.order_id}`,
          },
        },
        {
          type: 'section',
          fields: [
            { type: 'mrkdwn', text: `*Gateway:*\n${exc.gateway.toUpperCase()}` },
            { type: 'mrkdwn', text: `*Rail / Network:*\n${exc.payment_rail} (${exc.card_network})` },
            { type: 'mrkdwn', text: `*Exposure:*\n${formatINR(exc.exposure_paise)}` },
            { type: 'mrkdwn', text: `*Variance:*\n${formatSignedINR(exc.financial_variance_paise)}` },
            { type: 'mrkdwn', text: `*UTR(s):*\n\`${exc.utr_numbers.join(', ') || 'NONE'}\`` },
            { type: 'mrkdwn', text: `*Status / Owner:*\n${exc.workflow_status} · ${exc.triage?.owner_team ?? 'Payment Ops'}` },
          ],
        },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*Deterministic Finding:*\n${exc.deterministic_reason}`,
          },
        },
      ],
    },
    null,
    2,
  );
}

/**
 * Local RFC-5322 Dispute / Escalation Email (.eml) Draft.
 */
export function buildDisputeEmailEml(exc: ExceptionItem): string {
  const deskEmail = `settlement-desk@${exc.gateway}.example.in`;
  const subject = `[${exc.sla_severity}] Settlement Reconciliation Escalation — ${exc.order_id} (${exc.exception_type})`;
  const body =
    exc.triage?.gateway_escalation_email ??
    `Dear ${exc.gateway.toUpperCase()} Settlement Operations Team,

We are escalating a deterministic 3-way reconciliation discrepancy identified in our INR settlement audit:

  Order ID           : ${exc.order_id}
  Exception Category : ${exc.exception_type}
  Payment Rail       : ${exc.payment_rail} (${exc.card_network})
  UTR Number(s)      : ${exc.utr_numbers.join(', ') || 'Not Found'}
  Expected Net (INR) : ${formatINR(exc.expected_net_paise)}
  Gateway Settled    : ${formatINR(exc.actual_net_settled_paise)}
  Bank Credited      : ${formatINR(exc.bank_credited_paise)}
  Exact Variance     : ${formatSignedINR(exc.financial_variance_paise)}

Summary:
${exc.deterministic_reason}

Please confirm settlement credit status / fee adjustment note within our ${exc.sla_hours}h SLA window.

Regards,
Indian Payment Operations — ReconOps Desk`;

  return [
    `From: reconops-desk@merchant.example.in`,
    `To: ${deskEmail}`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=UTF-8`,
    ``,
    body,
  ].join('\r\n');
}

export function buildReconReportExport(
  batchCode: string,
  result: ReconResult,
  format: 'csv' | 'json' | 'md',
): string {
  if (format === 'json') {
    return JSON.stringify({ batchCode, ...result }, null, 2);
  }
  if (format === 'csv') {
    const header =
      'order_id,gateway,rail,card_network,exception_type,sla_severity,workflow_status,utr_numbers,expected_net_inr,gateway_net_inr,bank_credited_inr,variance_inr,exposure_inr,reason';
    const rows = result.exceptions.map((e) =>
      [
        e.order_id,
        e.gateway,
        e.payment_rail,
        e.card_network,
        e.exception_type,
        e.sla_severity,
        e.workflow_status,
        e.utr_numbers.join('|'),
        toRupeesFixed(e.expected_net_paise),
        toRupeesFixed(e.actual_net_settled_paise),
        toRupeesFixed(e.bank_credited_paise),
        toRupeesFixed(e.financial_variance_paise),
        toRupeesFixed(e.exposure_paise),
        e.deterministic_reason,
      ]
        .map(sanitizeCsvCell)
        .join(','),
    );
    return [header, ...rows].join('\n');
  }

  // Markdown executive report
  const s = result.summary;
  return [
    `# ReconOps 3-Way Reconciliation Report — ${batchCode}`,
    ``,
    `- Cutoff: ${result.cutoffIso}`,
    `- Merchant Gross Volume: ${formatINR(s.totalMerchantGrossPaise)} (${s.totalMerchantOrders} orders)`,
    `- Merchant Expected Net: ${formatINR(s.totalMerchantExpectedNetPaise)}`,
    `- Gateway Net Settled (incl. adjustments): ${formatINR(s.totalGatewayNetSettledPaise)}`,
    `- Bank Statement Confirmed Credits: ${formatINR(s.totalBankCreditedPaise)}`,
    `- 3-Way Verified Match Rate: ${s.threeWayRatePct.toFixed(1)}% (${s.threeWayVerifiedCount}/${s.totalMerchantOrders})`,
    `- Gross Exception Exposure: ${formatINR(s.grossExposurePaise)} (${s.totalExceptionsCount} exceptions)`,
    ``,
    `## Exceptions`,
    `| Order ID | Gateway | Type | Severity | Status | Variance | Exposure |`,
    `| --- | --- | --- | --- | --- | ---: | ---: |`,
    ...result.exceptions.map(
      (e) =>
        `| ${e.order_id} | ${e.gateway} | ${e.exception_type} | ${e.sla_severity} | ${e.workflow_status} | ${formatSignedINR(e.financial_variance_paise)} | ${formatINR(e.exposure_paise)} |`,
    ),
  ].join('\n');
}
