import type {
  AdjustmentLedgerItem,
  AuditLogEntry,
  ErpConfig,
  ExceptionItem,
  GatewayProvider,
  MatchedLedgerItem,
  ReconResult,
} from '../types/recon.ts';
import { formatINR, formatSignedINR } from './formatters.ts';

export const DEFAULT_ERP_CONFIG: ErpConfig = {
  legalEntityName: 'ReconOps FinTech India Pvt Ltd',
  merchantGstin: '27AABCR1234F1Z5', // 27 = Maharashtra
  postingMode: 'CLEARING_RECEIVABLE', // Default accrual accounting: settle Gateway Clearing A/c (never double-book OMS revenue)
  gatewayGstins: {
    razorpay: '29AABCR1234K1Z2', // 29 = Karnataka (Inter-state -> IGST 18%)
    cashfree: '29AAFCC1234L1Z9', // 29 = Karnataka (Inter-state -> IGST 18%)
    payu: '06AAACP1234M1Z1', // 06 = Haryana (Inter-state -> IGST 18%)
    billdesk: '27AAACB1234N1Z8', // 27 = Maharashtra (Intra-state -> CGST 9% + SGST 9%)
    paytm: '09AAACO1234P1Z3', // 09 = Uttar Pradesh (Inter-state -> IGST 18%)
    custom: '27AAACC1234Q1Z4',
    unknown: '27AAACC1234Q1Z4',
  },
  gatewayClearingLedgers: {
    razorpay: 'Razorpay Clearing A/c',
    cashfree: 'Cashfree Clearing A/c',
    payu: 'PayU Clearing A/c',
    billdesk: 'BillDesk Clearing A/c',
    paytm: 'Paytm Clearing A/c',
    custom: 'Payment Gateway Clearing A/c',
    unknown: 'Unclassified Gateway Clearing A/c',
  },
  bankLedgers: {
    'HDFC-CA-50200048192011': 'HDFC Current A/c 50200048192011',
    'ICICI-CA-000905012345': 'ICICI Current A/c 000905012345',
    'AXIS-CA-91802001234567': 'Axis Current A/c 91802001234567',
    'SBI-CA-38901234567': 'SBI Current A/c 38901234567',
  },
  bankLedgerName: 'HDFC Current A/c 50200048192011',
  mdrExpenseLedger: 'Payment Gateway MDR Charges',
  salesClearingLedger: 'Merchant Sales Clearing A/c',
  directRevenueLedger: 'Online Sales Revenue A/c',
  roundingVarianceLedger: 'Rounding & Recon Variance A/c',
  cgstInputLedger: 'Input CGST @ 9%',
  sgstInputLedger: 'Input SGST @ 9%',
  igstInputLedger: 'Input IGST @ 18%',
  tdsReceivableLedger: 'TDS Receivable u/s 194O',
  rollingReserveLedger: 'Payment Gateway Rolling Reserve',
  chargebackControlLedger: 'Chargeback Disputes Receivable A/c',
  chargebackLossLedger: 'Chargeback Write-off Loss A/c',
  instantRefundFeeLedger: 'Instant Refund Fee Expense',
};

/**
 * Universal CSV spreadsheet formula injection neutralization (=, +, -, @, tab, CR).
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
 * Auto-detect IGST (18%) vs CGST (9%) + SGST (9%) from the 2-digit GSTIN State Codes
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

/**
 * Resolves the exact corporate bank GL ledger from `erp.bankLedgers` (Audit #19).
 */
export function resolveBankLedgerName(
  bankAccount: string | undefined | null,
  erp: ErpConfig = DEFAULT_ERP_CONFIG,
): string {
  const raw = (bankAccount ?? '').trim();
  if (!raw) return erp.bankLedgerName;
  const map = erp.bankLedgers ?? DEFAULT_ERP_CONFIG.bankLedgers ?? {};
  if (map[raw]) return map[raw];
  const upper = raw.toUpperCase();
  for (const [k, v] of Object.entries(map)) {
    const ku = k.toUpperCase();
    if (ku === upper || upper.includes(ku) || ku.includes(upper)) {
      return v;
    }
  }
  return `Bank A/c ${raw}`;
}

/**
 * Resolves the per-gateway receivable/clearing GL ledger (Audit #16).
 */
export function resolveGatewayClearingLedger(
  gateway: string,
  erp: ErpConfig = DEFAULT_ERP_CONFIG,
): string {
  const key = gateway.toLowerCase();
  const customMap = erp.gatewayClearingLedgers ?? DEFAULT_ERP_CONFIG.gatewayClearingLedgers ?? {};
  if (customMap[key]) return customMap[key];
  return `${key.toUpperCase()} Clearing A/c`;
}

export interface BalancedJournalLine {
  gateway: GatewayProvider;
  vendorGstin: string;
  accountCode: string;
  ledgerName: string;
  description: string;
  debitPaise: number;
  creditPaise: number;
}

export interface GatewayVoucherBlock {
  gateway: GatewayProvider;
  vendorGstin: string;
  taxRegime: 'INTRA_STATE_CGST_SGST' | 'INTER_STATE_IGST';
  lines: BalancedJournalLine[];
  totalDebitPaise: number;
  totalCreditPaise: number;
  isBalanced: boolean;
}

export interface BalancedVoucherSummary {
  vouchers: GatewayVoucherBlock[];
  lines: BalancedJournalLine[];
  totalDebitPaise: number;
  totalCreditPaise: number;
  isBalanced: boolean;
}

/**
 * Computes exact integer-paise double-entry journal vouchers grouped PER GATEWAY
 * (Audit #14, #16, #17, #18, #19):
 *  - Per-gateway vendor GSTIN tagging & separate vouchers for GSTR-2B ITC reconciliation
 *  - Per-bank-account cash debits using `m.bank_account` -> `erp.bankLedgers`
 *  - Configurable `erp.postingMode`:
 *      * `CLEARING_RECEIVABLE` (default accrual): credits per-gateway Clearing/Receivable A/c
 *      * `DIRECT_REVENUE` (cash-book mode): credits `erp.directRevenueLedger`
 *  - Exact 50/50 CGST + SGST split on BOTH negative deductions AND positive intra-state GST reversals
 *  - Chargeback debit asset (`chargebackControlLedger`) vs confirmed loss (`chargebackLossLedger`)
 *  - Exact zero-sum double-entry balancing line per gateway for tolerance-absorbed rounding differences
 */
export function buildBalancedJournalLines(
  batchCode: string,
  matched: MatchedLedgerItem[],
  adjustments: AdjustmentLedgerItem[],
  erp: ErpConfig = DEFAULT_ERP_CONFIG,
): BalancedVoucherSummary {
  const postingMode = erp.postingMode ?? 'CLEARING_RECEIVABLE';
  const directRevLedger = erp.directRevenueLedger ?? DEFAULT_ERP_CONFIG.directRevenueLedger!;
  const cbLossLedger = erp.chargebackLossLedger ?? DEFAULT_ERP_CONFIG.chargebackLossLedger!;

  // Collect all gateways present across matched settlements and adjustments
  const gwSet = new Set<GatewayProvider>();
  for (const m of matched) gwSet.add(m.gateway);
  for (const a of adjustments) gwSet.add(a.gateway);
  const gateways = Array.from(gwSet).sort();

  const vouchers: GatewayVoucherBlock[] = [];
  const allLines: BalancedJournalLine[] = [];

  for (const gw of gateways) {
    const gwMatched = matched.filter((m) => m.gateway === gw);
    const gwAdj = adjustments.filter((a) => a.gateway === gw);
    const vendorGstin = erp.gatewayGstins[gw] ?? erp.gatewayGstins.custom ?? erp.merchantGstin;
    const taxRegime = detectGstTaxRegime(erp.merchantGstin, vendorGstin);
    const clearingLedger = resolveGatewayClearingLedger(gw, erp);
    const lines: BalancedJournalLine[] = [];

    if (gwMatched.length > 0) {
      // Group net bank movement per bank account (Audit #19)
      const bankNetByLedger = new Map<string, { paise: number; count: number }>();
      for (const m of gwMatched) {
        const bLedger = resolveBankLedgerName(m.bank_account, erp);
        const prev = bankNetByLedger.get(bLedger) ?? { paise: 0, count: 0 };
        prev.paise += m.actual_net_settled_paise;
        prev.count += 1;
        bankNetByLedger.set(bLedger, prev);
      }

      let totalBankNetSigned = 0;
      for (const [bLedger, info] of bankNetByLedger.entries()) {
        if (info.paise === 0) continue;
        totalBankNetSigned += info.paise;
        if (info.paise > 0) {
          lines.push({
            gateway: gw,
            vendorGstin,
            accountCode: '1010',
            ledgerName: bLedger,
            description: `${gw.toUpperCase()} 3-Way Verified Bank Credits (${info.count} entries) ${batchCode}`,
            debitPaise: info.paise,
            creditPaise: 0,
          });
        } else {
          lines.push({
            gateway: gw,
            vendorGstin,
            accountCode: '1010',
            ledgerName: bLedger,
            description: `${gw.toUpperCase()} Verified Net Refund Bank Debits (${info.count} entries) ${batchCode}`,
            debitPaise: 0,
            creditPaise: Math.abs(info.paise),
          });
        }
      }

      const totalMdrDr = gwMatched.reduce((s, m) => s + m.actual_mdr_paise, 0);
      const totalGstDr = gwMatched.reduce((s, m) => s + m.actual_gst_paise, 0);
      const totalGrossMinusRefund = gwMatched.reduce(
        (s, m) => s + (m.gross_amount_paise - m.refund_amount_paise),
        0,
      );

      if (totalMdrDr > 0) {
        lines.push({
          gateway: gw,
          vendorGstin,
          accountCode: '5120',
          ledgerName: erp.mdrExpenseLedger,
          description: `${gw.toUpperCase()} Contracted MDR [GSTIN ${vendorGstin}] (${batchCode})`,
          debitPaise: totalMdrDr,
          creditPaise: 0,
        });
      } else if (totalMdrDr < 0) {
        lines.push({
          gateway: gw,
          vendorGstin,
          accountCode: '5120',
          ledgerName: erp.mdrExpenseLedger,
          description: `${gw.toUpperCase()} MDR Reversal on Refunds [GSTIN ${vendorGstin}] (${batchCode})`,
          debitPaise: 0,
          creditPaise: Math.abs(totalMdrDr),
        });
      }

      if (totalGstDr > 0) {
        if (taxRegime === 'INTRA_STATE_CGST_SGST') {
          const cgstDr = Math.floor(totalGstDr / 2);
          const sgstDr = totalGstDr - cgstDr;
          if (cgstDr > 0) {
            lines.push({
              gateway: gw,
              vendorGstin,
              accountCode: '1411',
              ledgerName: erp.cgstInputLedger,
              description: `${gw.toUpperCase()} Intra-state Input CGST @ 9% [Vendor GSTIN ${vendorGstin}]`,
              debitPaise: cgstDr,
              creditPaise: 0,
            });
          }
          if (sgstDr > 0) {
            lines.push({
              gateway: gw,
              vendorGstin,
              accountCode: '1412',
              ledgerName: erp.sgstInputLedger,
              description: `${gw.toUpperCase()} Intra-state Input SGST @ 9% [Vendor GSTIN ${vendorGstin}]`,
              debitPaise: sgstDr,
              creditPaise: 0,
            });
          }
        } else {
          lines.push({
            gateway: gw,
            vendorGstin,
            accountCode: '1413',
            ledgerName: erp.igstInputLedger,
            description: `${gw.toUpperCase()} Inter-state Input IGST @ 18% [Vendor GSTIN ${vendorGstin}]`,
            debitPaise: totalGstDr,
            creditPaise: 0,
          });
        }
      } else if (totalGstDr < 0) {
        const absGst = Math.abs(totalGstDr);
        if (taxRegime === 'INTRA_STATE_CGST_SGST') {
          const cgstCr = Math.floor(absGst / 2);
          const sgstCr = absGst - cgstCr;
          if (cgstCr > 0) {
            lines.push({
              gateway: gw,
              vendorGstin,
              accountCode: '1411',
              ledgerName: erp.cgstInputLedger,
              description: `${gw.toUpperCase()} Intra-state Input CGST Reversal @ 9% [Vendor GSTIN ${vendorGstin}]`,
              debitPaise: 0,
              creditPaise: cgstCr,
            });
          }
          if (sgstCr > 0) {
            lines.push({
              gateway: gw,
              vendorGstin,
              accountCode: '1412',
              ledgerName: erp.sgstInputLedger,
              description: `${gw.toUpperCase()} Intra-state Input SGST Reversal @ 9% [Vendor GSTIN ${vendorGstin}]`,
              debitPaise: 0,
              creditPaise: sgstCr,
            });
          }
        } else {
          lines.push({
            gateway: gw,
            vendorGstin,
            accountCode: '1413',
            ledgerName: erp.igstInputLedger,
            description: `${gw.toUpperCase()} Inter-state Input IGST Reversal @ 18% [Vendor GSTIN ${vendorGstin}]`,
            debitPaise: 0,
            creditPaise: absGst,
          });
        }
      }

      // Credit side governed by Audit #16 (CLEARING_RECEIVABLE default vs DIRECT_REVENUE)
      const creditLedger = postingMode === 'DIRECT_REVENUE' ? directRevLedger : clearingLedger;
      const creditAcctCode = postingMode === 'DIRECT_REVENUE' ? '4010' : '1190';
      const creditLabel =
        postingMode === 'DIRECT_REVENUE'
          ? `${gw.toUpperCase()} Direct Net Sales Revenue (${batchCode})`
          : `${gw.toUpperCase()} Clearing Receivable Settled net of refunds (${batchCode})`;

      if (totalGrossMinusRefund > 0) {
        lines.push({
          gateway: gw,
          vendorGstin,
          accountCode: creditAcctCode,
          ledgerName: creditLedger,
          description: creditLabel,
          debitPaise: 0,
          creditPaise: totalGrossMinusRefund,
        });
      } else if (totalGrossMinusRefund < 0) {
        lines.push({
          gateway: gw,
          vendorGstin,
          accountCode: creditAcctCode,
          ledgerName: creditLedger,
          description: `${gw.toUpperCase()} Net Refund Reversal (${batchCode})`,
          debitPaise: Math.abs(totalGrossMinusRefund),
          creditPaise: 0,
        });
      }

      // Exact zero-sum double-entry balancing line for tolerance-absorbed rounding differences
      const signedDrMinusCr = totalBankNetSigned + totalMdrDr + totalGstDr - totalGrossMinusRefund;
      if (signedDrMinusCr !== 0) {
        lines.push({
          gateway: gw,
          vendorGstin,
          accountCode: '5990',
          ledgerName: erp.roundingVarianceLedger,
          description: `${gw.toUpperCase()} Tolerance-absorbed paise variance (${batchCode})`,
          debitPaise: signedDrMinusCr < 0 ? Math.abs(signedDrMinusCr) : 0,
          creditPaise: signedDrMinusCr > 0 ? signedDrMinusCr : 0,
        });
      }
    }

    // Adjustment lines with GST ITC preservation & exact intra-state CGST/SGST reversal split (Audit #14 & #18)
    for (const a of gwAdj) {
      const absTotal = Math.abs(a.amount_paise);
      if (absTotal === 0) continue;

      const isConfirmedChargebackLoss =
        a.adjustment_type === 'CHARGEBACK_DEBIT' &&
        (a.case_status === 'LOST' || a.case_status === 'ACCEPTED');

      const ledgerName =
        a.adjustment_type === 'TDS_194O'
          ? erp.tdsReceivableLedger
          : a.adjustment_type.includes('RESERVE')
            ? erp.rollingReserveLedger
            : a.adjustment_type.includes('CHARGEBACK')
              ? isConfirmedChargebackLoss
                ? cbLossLedger
                : erp.chargebackControlLedger
              : erp.instantRefundFeeLedger;
      const acctCode =
        a.adjustment_type === 'TDS_194O'
          ? '1450'
          : a.adjustment_type.includes('RESERVE')
            ? '1460'
            : a.adjustment_type.includes('CHARGEBACK')
              ? isConfirmedChargebackLoss
                ? '5850'
                : '1470'
              : '5125';

      const gstPaise = Math.min(Math.max(0, a.gst_paise || 0), absTotal);
      const basePaise = absTotal - gstPaise;

      if (a.amount_paise < 0) {
        if (basePaise > 0) {
          lines.push({
            gateway: gw,
            vendorGstin,
            accountCode: acctCode,
            ledgerName,
            description: `${a.adjustment_type} ${a.order_id || a.settlement_id} (${a.utr_number || 'NO-UTR'}) [GSTIN ${vendorGstin}]`,
            debitPaise: basePaise,
            creditPaise: 0,
          });
        }
        if (gstPaise > 0) {
          if (taxRegime === 'INTRA_STATE_CGST_SGST') {
            const c = Math.floor(gstPaise / 2);
            const s = gstPaise - c;
            if (c > 0) {
              lines.push({
                gateway: gw,
                vendorGstin,
                accountCode: '1411',
                ledgerName: erp.cgstInputLedger,
                description: `Input CGST ITC on ${a.adjustment_type} (${a.settlement_id}) [GSTIN ${vendorGstin}]`,
                debitPaise: c,
                creditPaise: 0,
              });
            }
            if (s > 0) {
              lines.push({
                gateway: gw,
                vendorGstin,
                accountCode: '1412',
                ledgerName: erp.sgstInputLedger,
                description: `Input SGST ITC on ${a.adjustment_type} (${a.settlement_id}) [GSTIN ${vendorGstin}]`,
                debitPaise: s,
                creditPaise: 0,
              });
            }
          } else {
            lines.push({
              gateway: gw,
              vendorGstin,
              accountCode: '1413',
              ledgerName: erp.igstInputLedger,
              description: `Input IGST ITC on ${a.adjustment_type} (${a.settlement_id}) [GSTIN ${vendorGstin}]`,
              debitPaise: gstPaise,
              creditPaise: 0,
            });
          }
        }
        lines.push({
          gateway: gw,
          vendorGstin,
          accountCode: '1191',
          ledgerName: clearingLedger,
          description: `Offset ${a.adjustment_type} ${a.settlement_id}`,
          debitPaise: 0,
          creditPaise: absTotal,
        });
      } else {
        // Positive adjustment (e.g. Rolling Reserve Release, Chargeback Reversal, Fee Credit Note)
        const bankOrClearingLedger = a.bank_account
          ? resolveBankLedgerName(a.bank_account, erp)
          : clearingLedger;
        lines.push({
          gateway: gw,
          vendorGstin,
          accountCode: a.bank_account ? '1010' : '1191',
          ledgerName: bankOrClearingLedger,
          description: `${a.adjustment_type} ${a.order_id || a.settlement_id} (${a.utr_number || 'NO-UTR'})`,
          debitPaise: absTotal,
          creditPaise: 0,
        });
        if (basePaise > 0) {
          lines.push({
            gateway: gw,
            vendorGstin,
            accountCode: acctCode,
            ledgerName,
            description: `Release/Reversal ${a.settlement_id} [GSTIN ${vendorGstin}]`,
            debitPaise: 0,
            creditPaise: basePaise,
          });
        }
        // Audit #18: Intra-state positive adjustment GST reversal MUST split 50/50 CGST (1411) + SGST (1412)!
        if (gstPaise > 0) {
          if (taxRegime === 'INTRA_STATE_CGST_SGST') {
            const c = Math.floor(gstPaise / 2);
            const s = gstPaise - c;
            if (c > 0) {
              lines.push({
                gateway: gw,
                vendorGstin,
                accountCode: '1411',
                ledgerName: erp.cgstInputLedger,
                description: `Intra-state CGST ITC Reversal on ${a.adjustment_type} (${a.settlement_id}) [GSTIN ${vendorGstin}]`,
                debitPaise: 0,
                creditPaise: c,
              });
            }
            if (s > 0) {
              lines.push({
                gateway: gw,
                vendorGstin,
                accountCode: '1412',
                ledgerName: erp.sgstInputLedger,
                description: `Intra-state SGST ITC Reversal on ${a.adjustment_type} (${a.settlement_id}) [GSTIN ${vendorGstin}]`,
                debitPaise: 0,
                creditPaise: s,
              });
            }
          } else {
            lines.push({
              gateway: gw,
              vendorGstin,
              accountCode: '1413',
              ledgerName: erp.igstInputLedger,
              description: `Inter-state IGST ITC Reversal on ${a.adjustment_type} (${a.settlement_id}) [GSTIN ${vendorGstin}]`,
              debitPaise: 0,
              creditPaise: gstPaise,
            });
          }
        }
      }
    }

    if (lines.length > 0) {
      const gwDebit = lines.reduce((s, l) => s + l.debitPaise, 0);
      const gwCredit = lines.reduce((s, l) => s + l.creditPaise, 0);
      vouchers.push({
        gateway: gw,
        vendorGstin,
        taxRegime,
        lines,
        totalDebitPaise: gwDebit,
        totalCreditPaise: gwCredit,
        isBalanced: gwDebit === gwCredit,
      });
      allLines.push(...lines);
    }
  }

  const totalDebitPaise = allLines.reduce((s, l) => s + l.debitPaise, 0);
  const totalCreditPaise = allLines.reduce((s, l) => s + l.creditPaise, 0);
  return {
    vouchers,
    lines: allLines,
    totalDebitPaise,
    totalCreditPaise,
    isBalanced: totalDebitPaise === totalCreditPaise && vouchers.every((v) => v.isBalanced),
  };
}

/**
 * Tally Prime TallyXML Journal Batch emitting ONE balanced <VOUCHER> per Payment Gateway
 * with per-gateway Vendor GSTIN for GSTR-2B ITC compliance & per-bank-account debits.
 */
export function buildTallyXml(
  batchCode: string,
  matched: MatchedLedgerItem[],
  adjustments: AdjustmentLedgerItem[],
  erp: ErpConfig = DEFAULT_ERP_CONFIG,
): string {
  const journal = buildBalancedJournalLines(batchCode, matched, adjustments, erp);
  const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const mode = erp.postingMode ?? 'CLEARING_RECEIVABLE';

  const voucherBlocksXml = journal.vouchers
    .map((voucher) => {
      const ledgerEntriesXml = voucher.lines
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

      return `        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <VOUCHER VCHTYPE="Journal" ACTION="Create">
            <DATE>${dateTag}</DATE>
            <VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>
            <REFERENCE>${escapeXml(`${batchCode}-${voucher.gateway.toUpperCase()}`)}</REFERENCE>
            <PARTYLEDGERNAME>${escapeXml(resolveGatewayClearingLedger(voucher.gateway, erp))}</PARTYLEDGERNAME>
            <PARTYGSTIN>${escapeXml(voucher.vendorGstin)}</PARTYGSTIN>
            <NARRATION>${escapeXml(`ReconOps 3-Way Verified Batch ${batchCode} | Gateway=${voucher.gateway.toUpperCase()} | VendorGSTIN=${voucher.vendorGstin} | Regime=${voucher.taxRegime} | Mode=${mode} | MerchantGSTIN=${erp.merchantGstin} | Balanced Dr=Cr=${toRupeesFixed(voucher.totalDebitPaise)}`)}</NARRATION>
${ledgerEntriesXml}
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
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>${escapeXml(erp.legalEntityName)}</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
${voucherBlocksXml}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;
}

/**
 * Zoho Books Manual Journal Import CSV (Per-Gateway Balanced Vouchers + GSTR-2B Vendor GSTIN + Formula-Safe).
 */
export function buildZohoBooksCsv(
  batchCode: string,
  matched: MatchedLedgerItem[],
  adjustments: AdjustmentLedgerItem[],
  erp: ErpConfig = DEFAULT_ERP_CONFIG,
): string {
  const header =
    'Journal Date,Reference Number,Journal Number Prefix,Notes,Account,Description,Debit,Credit,Currency Code,Vendor GSTIN';
  const today = new Date().toISOString().slice(0, 10);
  const journal = buildBalancedJournalLines(batchCode, matched, adjustments, erp);

  const rows = journal.lines.map((line) =>
    [
      today,
      `${batchCode}-${line.gateway.toUpperCase()}`,
      'RECON-',
      `${erp.legalEntityName} (${erp.merchantGstin}) | ${line.gateway.toUpperCase()} (${line.vendorGstin}) | ${batchCode}`,
      line.ledgerName,
      line.description,
      line.debitPaise > 0 ? toRupeesFixed(line.debitPaise) : '0.00',
      line.creditPaise > 0 ? toRupeesFixed(line.creditPaise) : '0.00',
      'INR',
      line.vendorGstin,
    ]
      .map(sanitizeCsvCell)
      .join(','),
  );

  return [header, ...rows].join('\n');
}

/**
 * NetSuite Journal Entry Import CSV (Per-Gateway External IDs + Per-Bank Ledgers + Formula-Safe).
 */
export function buildNetSuiteCsv(
  batchCode: string,
  matched: MatchedLedgerItem[],
  adjustments: AdjustmentLedgerItem[],
  erp: ErpConfig = DEFAULT_ERP_CONFIG,
): string {
  const header =
    'External ID,TranDate,Subsidiary,Currency,Account Number,Account Name,Debit,Credit,Memo,Department,Vendor GSTIN';
  const today = new Date().toISOString().slice(0, 10);
  const journal = buildBalancedJournalLines(batchCode, matched, adjustments, erp);

  const rows = journal.lines.map((line) =>
    [
      `JE-${batchCode}-${line.gateway.toUpperCase()}`,
      today,
      erp.legalEntityName,
      'INR',
      line.accountCode,
      line.ledgerName,
      line.debitPaise > 0 ? toRupeesFixed(line.debitPaise) : '',
      line.creditPaise > 0 ? toRupeesFixed(line.creditPaise) : '',
      line.description,
      'Payment Operations',
      line.vendorGstin,
    ]
      .map(sanitizeCsvCell)
      .join(','),
  );

  return [header, ...rows].join('\n');
}

/**
 * Formula-safe Audit Log CSV export with forensic fields (Audit #22).
 */
export function buildAuditCsv(logs: AuditLogEntry[]): string {
  const header =
    'id,created_at,actor_email,actor_role,action,target,details,ip_address,user_agent,hash_version,before_json,after_json,prev_hash,entry_hash';
  const rows = logs.map((l) =>
    [
      l.id,
      l.created_at,
      l.actor_email,
      l.actor_role,
      l.action,
      l.target,
      l.details,
      l.ip_address ?? '',
      l.user_agent ?? '',
      l.hash_version ?? 1,
      l.before_json ? JSON.stringify(l.before_json) : '',
      l.after_json ? JSON.stringify(l.after_json) : '',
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
