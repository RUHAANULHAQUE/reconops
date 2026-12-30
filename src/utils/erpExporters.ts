import type {
  AdjustmentLedgerItem,
  AuditLogEntry,
  ErpConfig,
  ExceptionItem,
  MatchedLedgerItem,
  ReconResult,
} from '../types/recon.ts';
import { formatINR, formatSignedINR } from './formatters.ts';

export const DEFAULT_ERP_CONFIG: ErpConfig = {
  legalEntityName: 'ReconOps FinTech India Pvt Ltd',
  merchantGstin: '27AABCR1234F1Z5', // 27 = Maharashtra
  gatewayGstins: {
    razorpay: '29AABCR1234K1Z2', // 29 = Karnataka (Inter-state -> IGST 18%)
    cashfree: '29AAFCC1234L1Z9', // 29 = Karnataka (Inter-state -> IGST 18%)
    payu: '06AAACP1234M1Z1', // 06 = Haryana (Inter-state -> IGST 18%)
    billdesk: '27AAACB1234N1Z8', // 27 = Maharashtra (Intra-state -> CGST 9% + SGST 9%)
    paytm: '09AAACO1234P1Z3', // 09 = Uttar Pradesh (Inter-state -> IGST 18%)
    custom: '27AAACC1234Q1Z4',
  },
  bankLedgerName: 'HDFC Current A/c 50200048192011',
  mdrExpenseLedger: 'Payment Gateway MDR Charges',
  salesClearingLedger: 'Merchant Sales Clearing A/c',
  roundingVarianceLedger: 'Rounding & Recon Variance A/c',
  cgstInputLedger: 'Input CGST @ 9%',
  sgstInputLedger: 'Input SGST @ 9%',
  igstInputLedger: 'Input IGST @ 18%',
  tdsReceivableLedger: 'TDS Receivable u/s 194O',
  rollingReserveLedger: 'Payment Gateway Rolling Reserve',
  chargebackControlLedger: 'Chargeback Disputes Control A/c',
  instantRefundFeeLedger: 'Instant Refund Fee Expense',
};

/**
 * Audit Item #21: Universal CSV spreadsheet formula injection neutralization (=, +, -, @, tab, CR).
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
 * Audit Item #10: Auto-detect IGST (18%) vs CGST (9%) + SGST (9%) from the 2-digit GSTIN State Codes
 * of the Merchant GSTIN vs Payment Gateway GSTIN.
 */
export function detectGstTaxRegime(
  merchantGstin: string,
  gatewayGstin?: string,
): 'INTRA_STATE_CGST_SGST' | 'INTER_STATE_IGST' {
  const mState = (merchantGstin ?? '').trim().slice(0, 2);
  const gState = (gatewayGstin ?? '').trim().slice(0, 2);
  if (/^\d{2}$/.test(mState) && /^\d{2}$/.test(gState) && mState === gState) {
    return 'INTRA_STATE_CGST_SGST';
  }
  return 'INTER_STATE_IGST';
}

export interface BalancedJournalLine {
  accountCode: string;
  ledgerName: string;
  description: string;
  debitPaise: number;
  creditPaise: number;
}

export interface BalancedVoucherSummary {
  lines: BalancedJournalLine[];
  totalDebitPaise: number;
  totalCreditPaise: number;
  isBalanced: boolean;
}

/**
 * Computes exact integer-paise double-entry journal lines for 3-way verified settlements
 * and adjustments with:
 *  - GSTIN state-code auto-detection (IGST 18% vs CGST 9% + SGST 9%) per gateway
 *  - Explicit Rounding & Recon Variance balancing line when tolerance absorbs 1–5p variance
 *  - Adjustment GST ITC separation (`gst_paise` posted to Input IGST / CGST+SGST)
 */
export function buildBalancedJournalLines(
  batchCode: string,
  matched: MatchedLedgerItem[],
  adjustments: AdjustmentLedgerItem[],
  erp: ErpConfig = DEFAULT_ERP_CONFIG,
): BalancedVoucherSummary {
  const lines: BalancedJournalLine[] = [];

  const totalBankDr = matched.reduce((s, m) => s + m.actual_net_settled_paise, 0);
  const totalMdrDr = matched.reduce((s, m) => s + m.actual_mdr_paise, 0);
  const totalSalesCr = matched.reduce(
    (s, m) => s + (m.gross_amount_paise - m.refund_amount_paise),
    0,
  );

  // Split GST by gateway GSTIN state code
  let totalCgstDr = 0;
  let totalSgstDr = 0;
  let totalIgstDr = 0;

  for (const m of matched) {
    if (m.actual_gst_paise <= 0) continue;
    const gwGstin = erp.gatewayGstins[m.gateway];
    const regime = detectGstTaxRegime(erp.merchantGstin, gwGstin);
    if (regime === 'INTRA_STATE_CGST_SGST') {
      const half = Math.floor(m.actual_gst_paise / 2);
      totalCgstDr += half;
      totalSgstDr += m.actual_gst_paise - half;
    } else {
      totalIgstDr += m.actual_gst_paise;
    }
  }

  if (totalBankDr > 0) {
    lines.push({
      accountCode: '1010',
      ledgerName: erp.bankLedgerName,
      description: `3-Way Verified UTR Bank Credits (${matched.length} orders) ${batchCode}`,
      debitPaise: totalBankDr,
      creditPaise: 0,
    });
  }
  if (totalMdrDr > 0) {
    lines.push({
      accountCode: '5120',
      ledgerName: erp.mdrExpenseLedger,
      description: `Contracted Payment Gateway MDR (${batchCode})`,
      debitPaise: totalMdrDr,
      creditPaise: 0,
    });
  }
  if (totalCgstDr > 0) {
    lines.push({
      accountCode: '1411',
      ledgerName: erp.cgstInputLedger,
      description: `Intra-state Input CGST @ 9% (Merchant GSTIN ${erp.merchantGstin})`,
      debitPaise: totalCgstDr,
      creditPaise: 0,
    });
  }
  if (totalSgstDr > 0) {
    lines.push({
      accountCode: '1412',
      ledgerName: erp.sgstInputLedger,
      description: `Intra-state Input SGST @ 9% (Merchant GSTIN ${erp.merchantGstin})`,
      debitPaise: totalSgstDr,
      creditPaise: 0,
    });
  }
  if (totalIgstDr > 0) {
    lines.push({
      accountCode: '1413',
      ledgerName: erp.igstInputLedger,
      description: `Inter-state Input IGST @ 18% (Merchant GSTIN ${erp.merchantGstin})`,
      debitPaise: totalIgstDr,
      creditPaise: 0,
    });
  }
  if (totalSalesCr > 0) {
    lines.push({
      accountCode: '1190',
      ledgerName: erp.salesClearingLedger,
      description: `Cleared settled sales net of refunds (${batchCode})`,
      debitPaise: 0,
      creditPaise: totalSalesCr,
    });
  }

  // Exact zero-sum double-entry balancing line for tolerance-absorbed rounding differences
  const settledDr = totalBankDr + totalMdrDr + totalCgstDr + totalSgstDr + totalIgstDr;
  const roundingDiff = totalSalesCr - settledDr;
  if (roundingDiff !== 0) {
    lines.push({
      accountCode: '5990',
      ledgerName: erp.roundingVarianceLedger,
      description: `Tolerance-absorbed rounding/paise variance (${batchCode})`,
      debitPaise: roundingDiff > 0 ? roundingDiff : 0,
      creditPaise: roundingDiff < 0 ? Math.abs(roundingDiff) : 0,
    });
  }

  // Adjustment lines with GST ITC preservation (Audit #10)
  for (const a of adjustments) {
    const absTotal = Math.abs(a.amount_paise);
    if (absTotal === 0) continue;

    const ledgerName =
      a.adjustment_type === 'TDS_194O'
        ? erp.tdsReceivableLedger
        : a.adjustment_type.includes('RESERVE')
          ? erp.rollingReserveLedger
          : a.adjustment_type.includes('CHARGEBACK')
            ? erp.chargebackControlLedger
            : erp.instantRefundFeeLedger;
    const clearingAcc = `${a.gateway.toUpperCase()} Nodal Clearing A/c`;

    const gstPaise = Math.min(Math.max(0, a.gst_paise || 0), absTotal);
    const basePaise = absTotal - gstPaise;
    const regime = detectGstTaxRegime(erp.merchantGstin, erp.gatewayGstins[a.gateway]);

    if (a.amount_paise < 0) {
      if (basePaise > 0) {
        lines.push({
          accountCode: '2145',
          ledgerName,
          description: `${a.adjustment_type} ${a.order_id} (${a.utr_number || 'NO-UTR'})`,
          debitPaise: basePaise,
          creditPaise: 0,
        });
      }
      if (gstPaise > 0) {
        if (regime === 'INTRA_STATE_CGST_SGST') {
          const c = Math.floor(gstPaise / 2);
          const s = gstPaise - c;
          if (c > 0) {
            lines.push({
              accountCode: '1411',
              ledgerName: erp.cgstInputLedger,
              description: `Input CGST ITC on ${a.adjustment_type} (${a.settlement_id})`,
              debitPaise: c,
              creditPaise: 0,
            });
          }
          if (s > 0) {
            lines.push({
              accountCode: '1412',
              ledgerName: erp.sgstInputLedger,
              description: `Input SGST ITC on ${a.adjustment_type} (${a.settlement_id})`,
              debitPaise: s,
              creditPaise: 0,
            });
          }
        } else {
          lines.push({
            accountCode: '1413',
            ledgerName: erp.igstInputLedger,
            description: `Input IGST ITC on ${a.adjustment_type} (${a.settlement_id})`,
            debitPaise: gstPaise,
            creditPaise: 0,
          });
        }
      }
      lines.push({
        accountCode: '1191',
        ledgerName: clearingAcc,
        description: `Offset ${a.settlement_id}`,
        debitPaise: 0,
        creditPaise: absTotal,
      });
    } else {
      lines.push({
        accountCode: '1191',
        ledgerName: clearingAcc,
        description: `${a.adjustment_type} ${a.order_id} (${a.utr_number || 'NO-UTR'})`,
        debitPaise: absTotal,
        creditPaise: 0,
      });
      if (basePaise > 0) {
        lines.push({
          accountCode: '2145',
          ledgerName,
          description: `Release/Reversal ${a.settlement_id}`,
          debitPaise: 0,
          creditPaise: basePaise,
        });
      }
      if (gstPaise > 0) {
        lines.push({
          accountCode: '1413',
          ledgerName: regime === 'INTRA_STATE_CGST_SGST' ? erp.cgstInputLedger : erp.igstInputLedger,
          description: `GST ITC Reversal on ${a.adjustment_type} (${a.settlement_id})`,
          debitPaise: 0,
          creditPaise: gstPaise,
        });
      }
    }
  }

  const totalDebitPaise = lines.reduce((s, l) => s + l.debitPaise, 0);
  const totalCreditPaise = lines.reduce((s, l) => s + l.creditPaise, 0);
  return {
    lines,
    totalDebitPaise,
    totalCreditPaise,
    isBalanced: totalDebitPaise === totalCreditPaise,
  };
}

/**
 * Audit Item #10: Tally Prime TallyXML Receipt & Journal Voucher Batch with GSTIN auto-detected
 * IGST vs CGST/SGST, balanced zero-sum rounding variance line, adjustment GST ITC, and configurable CoA.
 */
export function buildTallyXml(
  batchCode: string,
  matched: MatchedLedgerItem[],
  adjustments: AdjustmentLedgerItem[],
  erp: ErpConfig = DEFAULT_ERP_CONFIG,
): string {
  const journal = buildBalancedJournalLines(batchCode, matched, adjustments, erp);
  const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  const ledgerEntriesXml = journal.lines
    .map((line) => {
      const isDebit = line.debitPaise > 0;
      const amt = toRupeesFixed(isDebit ? line.debitPaise : line.creditPaise);
      return `            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>${escapeXml(line.ledgerName)}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>${isDebit ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE>
              <AMOUNT>${isDebit ? `-${amt}` : amt}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>`;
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
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>${escapeXml(erp.legalEntityName)}</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <VOUCHER VCHTYPE="Journal" ACTION="Create">
            <DATE>${dateTag}</DATE>
            <VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>
            <NARRATION>${escapeXml(`ReconOps 3-Way Verified Batch ${batchCode} | Entity=${erp.legalEntityName} | GSTIN=${erp.merchantGstin} | Balanced Dr=Cr=${toRupeesFixed(journal.totalDebitPaise)}`)}</NARRATION>
${ledgerEntriesXml}
          </VOUCHER>
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;
}

/**
 * Zoho Books Manual Journal Import CSV (Balanced Double-Entry + GSTIN-Aware Tax + Formula-Safe).
 */
export function buildZohoBooksCsv(
  batchCode: string,
  matched: MatchedLedgerItem[],
  adjustments: AdjustmentLedgerItem[],
  erp: ErpConfig = DEFAULT_ERP_CONFIG,
): string {
  const header =
    'Journal Date,Reference Number,Journal Number Prefix,Notes,Account,Description,Debit,Credit,Currency Code';
  const today = new Date().toISOString().slice(0, 10);
  const journal = buildBalancedJournalLines(batchCode, matched, adjustments, erp);

  const rows = journal.lines.map((line) =>
    [
      today,
      batchCode,
      'RECON-',
      `${erp.legalEntityName} (${erp.merchantGstin}) 3-Way Verified Batch ${batchCode}`,
      line.ledgerName,
      line.description,
      line.debitPaise > 0 ? toRupeesFixed(line.debitPaise) : '0.00',
      line.creditPaise > 0 ? toRupeesFixed(line.creditPaise) : '0.00',
      'INR',
    ]
      .map(sanitizeCsvCell)
      .join(','),
  );

  return [header, ...rows].join('\n');
}

/**
 * NetSuite Journal Entry Import CSV (Balanced Double-Entry + Configurable Subsidiary + Formula-Safe).
 */
export function buildNetSuiteCsv(
  batchCode: string,
  matched: MatchedLedgerItem[],
  adjustments: AdjustmentLedgerItem[],
  erp: ErpConfig = DEFAULT_ERP_CONFIG,
): string {
  const header =
    'External ID,TranDate,Subsidiary,Currency,Account Number,Account Name,Debit,Credit,Memo,Department';
  const today = new Date().toISOString().slice(0, 10);
  const journal = buildBalancedJournalLines(batchCode, matched, adjustments, erp);

  const rows = journal.lines.map((line) =>
    [
      `JE-${batchCode}`,
      today,
      erp.legalEntityName,
      'INR',
      line.accountCode,
      line.ledgerName,
      line.debitPaise > 0 ? toRupeesFixed(line.debitPaise) : '',
      line.creditPaise > 0 ? toRupeesFixed(line.creditPaise) : '',
      line.description,
      'Payment Operations',
    ]
      .map(sanitizeCsvCell)
      .join(','),
  );

  return [header, ...rows].join('\n');
}

/**
 * Formula-safe Audit Log CSV export (Audit Item #21).
 */
export function buildAuditCsv(logs: AuditLogEntry[]): string {
  const header = 'id,created_at,actor_email,actor_role,action,target,details,prev_hash,entry_hash';
  const rows = logs.map((l) =>
    [
      l.id,
      l.created_at,
      l.actor_email,
      l.actor_role,
      l.action,
      l.target,
      l.details,
      l.prev_hash ?? '',
      l.entry_hash ?? '',
    ]
      .map(sanitizeCsvCell)
      .join(','),
  );
  return [header, ...rows].join('\n');
}

export function buildJiraPayloadJson(exc: ExceptionItem): string {
  const title =
    exc.triage?.ops_ticket_title ??
    `[${exc.sla_severity}] ${exc.exception_type} on ${exc.order_id} (${formatSignedINR(exc.financial_variance_paise)})`;
  const description =
    exc.triage?.ops_ticket_body ??
    `Deterministic 3-Way Variance Report\n\n- Order ID: ${exc.order_id}\n- Gateway: ${exc.gateway.toUpperCase()}\n- Rail / Network: ${exc.payment_rail} (${exc.card_network})\n- Exposure Side: ${exc.exposure_side}\n- UTR(s): ${exc.utr_numbers.join(', ') || 'NONE'}\n- Financial Variance: ${formatSignedINR(exc.financial_variance_paise)}\n- Exposure: ${formatINR(exc.exposure_paise)}\n- SLA Deadline: ${exc.sla_deadline_at}\n- Reason: ${exc.deterministic_reason}`;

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
            { type: 'mrkdwn', text: `*Exposure (${exc.exposure_side}):*\n${formatINR(exc.exposure_paise)}` },
            { type: 'mrkdwn', text: `*Variance:*\n${formatSignedINR(exc.financial_variance_paise)}` },
            { type: 'mrkdwn', text: `*UTR(s):*\n\`${exc.utr_numbers.join(', ') || 'NONE'}\`` },
            { type: 'mrkdwn', text: `*Status / Owner:*\n${exc.workflow_status} · ${exc.assigned_to ?? exc.triage?.owner_team ?? 'Payment Ops'}` },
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

export function buildDisputeEmailEml(exc: ExceptionItem): string {
  const deskEmail = `settlement-desk@${exc.gateway}.example.in`;
  const subject = `[${exc.sla_severity}] Settlement Reconciliation Escalation — ${exc.order_id} (${exc.exception_type})`;
  const body =
    exc.triage?.gateway_escalation_email ??
    `Dear ${exc.gateway.toUpperCase()} Settlement Operations Team,

We are escalating a deterministic 3-way reconciliation discrepancy identified in our INR settlement audit:

  Order ID           : ${exc.order_id}
  Exception Category : ${exc.exception_type} (${exc.exposure_side})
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
      'order_id,gateway,rail,card_network,exception_type,exposure_side,sla_severity,workflow_status,assigned_to,utr_numbers,expected_net_inr,gateway_net_inr,bank_credited_inr,variance_inr,exposure_inr,reason';
    const rows = result.exceptions.map((e) =>
      [
        e.order_id,
        e.gateway,
        e.payment_rail,
        e.card_network,
        e.exception_type,
        e.exposure_side,
        e.sla_severity,
        e.workflow_status,
        e.assigned_to ?? '',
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

  const s = result.summary;
  return [
    `# ReconOps 3-Way Reconciliation Report — ${batchCode}`,
    ``,
    `- Cutoff: ${result.cutoffIso}`,
    `- Captured Merchant Gross Volume: ${formatINR(s.totalMerchantGrossPaise)} (${s.capturedMerchantOrders} captured / ${s.nonCapturedExcludedCount} non-captured excluded)`,
    `- Merchant Expected Net: ${formatINR(s.totalMerchantExpectedNetPaise)}`,
    `- Gateway Net Settled (incl. adjustments): ${formatINR(s.totalGatewayNetSettledPaise)}`,
    `- Bank Statement Confirmed Credits: ${formatINR(s.totalBankCreditedPaise)}`,
    `- 3-Way Verified Match Rate: ${s.threeWayRatePct.toFixed(1)}% (${s.threeWayVerifiedCount}/${s.capturedMerchantOrders})`,
    `- Receivable At-Risk (Open): ${formatINR(s.receivableAtRiskPaise)}`,
    `- Unallocated Cash Liability (Open): ${formatINR(s.unallocatedCashLiabilityPaise)}`,
    `- Rolling Pending Bank Credits (NEFT/RTGS Grace): ${formatINR(s.rollingPendingBankPaise)} (${s.rollingPendingBankCount} orders)`,
    ``,
    `## Exceptions`,
    `| Order ID | Gateway | Type | Side | Severity | Status | Variance | Exposure |`,
    `| --- | --- | --- | --- | --- | --- | ---: | ---: |`,
    ...result.exceptions.map(
      (e) =>
        `| ${e.order_id} | ${e.gateway} | ${e.exception_type} | ${e.exposure_side} | ${e.sla_severity} | ${e.workflow_status} | ${formatSignedINR(e.financial_variance_paise)} | ${formatINR(e.exposure_paise)} |`,
    ),
  ].join('\n');
}
