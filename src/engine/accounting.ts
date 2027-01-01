import { absBigInt, formatDecimalString, splitHalf } from './money';
import {
  gatewayDisplayName,
  type CurrencyCode,
  type GatewayId,
  type GatewaySettlement,
} from './types';

export const COA = {
  BANK_ACCOUNT: '1010',
  PG_CLEARING_RECEIVABLE: '1191',
  RESERVE_ASSET_RECEIVABLE: '1195',
  TDS_194O_RECEIVABLE: '1210',
  INPUT_IGST: '1310',
  INPUT_CGST: '1311',
  INPUT_SGST: '1312',
  PG_NEGATIVE_CARRY_FORWARD: '2190',
  CONVENIENCE_FEE_PASSTHROUGH: '4050',
  REALIZED_FX_GAIN: '4810',
  PG_MDR_EXPENSE: '5210',
  REFUND_CHARGEBACK_CONTRA: '5250',
  REALIZED_FX_LOSS: '5810',
  ROUNDING_TOLERANCE: '5990',
} as const;

export interface GlMappingConfig {
  merchantGstin: string | null;
  gatewayGstins: Record<string, string>;
  tolerancePerEntryMinor: bigint;
}

export function defaultGlMappingConfig(): GlMappingConfig {
  return {
    merchantGstin: '29AABCM9999K1Z4',
    gatewayGstins: {
      razorpay: '29AAHCR4375C1Z1',
      cashfree: '29AAFCC1234D1Z5',
      phonepe: '29AAGCP9876E1Z2',
      billdesk: '27AABCI1234F1Z8',
      payu: '06AAECP5678G1Z3',
      paytm: '09AAACO1234H1Z9',
    },
    tolerancePerEntryMinor: 1n,
  };
}

export function isIntraState(mapping: GlMappingConfig, gateway: GatewayId): boolean {
  const m = mapping.merchantGstin;
  const g = mapping.gatewayGstins[gateway];
  if (!m || !g || m.length < 2 || g.length < 2) return false;
  return m.slice(0, 2) === g.slice(0, 2);
}

export interface JournalLine {
  accountCode: string;
  accountName: string;
  debitMinor: bigint;
  creditMinor: bigint;
  narration: string;
}

export interface ErpJournalVoucher {
  voucherId: string;
  orgId: string;
  gateway: GatewayId;
  voucherDate: string;
  currency: CurrencyCode;
  entryCount: number;
  intraStateGst: boolean;
  lines: JournalLine[];
  totalDebitMinor: bigint;
  totalCreditMinor: bigint;
  isBalanced: boolean;
  erpPostedAt: string | null;
}

export interface BatchAccountingContext {
  customerSurchargePassthroughMinor: bigint;
  negativeCycleBankDebitConfirmed: boolean;
}

function pushSignedDebitLine(
  lines: JournalLine[],
  code: string,
  name: string,
  amount: bigint,
  narration: string,
) {
  if (amount > 0n) {
    lines.push({
      accountCode: code,
      accountName: name,
      debitMinor: amount,
      creditMinor: 0n,
      narration,
    });
  } else if (amount < 0n) {
    lines.push({
      accountCode: code,
      accountName: `${name} (Reversal)`,
      debitMinor: 0n,
      creditMinor: absBigInt(amount),
      narration,
    });
  }
}

function pushSignedCreditLine(
  lines: JournalLine[],
  code: string,
  name: string,
  amount: bigint,
  narration: string,
) {
  if (amount > 0n) {
    lines.push({
      accountCode: code,
      accountName: name,
      debitMinor: 0n,
      creditMinor: amount,
      narration,
    });
  } else if (amount < 0n) {
    lines.push({
      accountCode: code,
      accountName: `${name} (Reversal)`,
      debitMinor: absBigInt(amount),
      creditMinor: 0n,
      narration,
    });
  }
}

export function buildGatewayJournalVoucher(
  orgId: string,
  gateway: GatewayId,
  voucherDate: string,
  entries: GatewaySettlement[],
  mapping: GlMappingConfig = defaultGlMappingConfig(),
  ctx: BatchAccountingContext = {
    customerSurchargePassthroughMinor: 0n,
    negativeCycleBankDebitConfirmed: false,
  },
): ErpJournalVoucher {
  const currency: CurrencyCode = entries[0]?.currency ?? 'INR';
  for (const e of entries) {
    if (e.currency !== currency) {
      throw new Error(
        `Mixed currency batch for ${gateway}: expected ${currency}, found ${e.currency}`,
      );
    }
  }

  let totalNetBank = 0n;
  let totalPaymentGross = 0n;
  let totalRefundCbAbs = 0n;
  let totalReserveHoldNet = 0n;
  let totalFee = 0n;
  let totalGst = 0n;
  let totalTds = 0n;

  for (const e of entries) {
    totalNetBank += e.netMinor;
    totalFee += e.feeMinor;
    totalGst += e.taxMinor;
    totalTds += e.tdsMinor;

    switch (e.entryKind) {
      case 'PAYMENT':
      case 'CHARGEBACK_REVERSAL':
        totalPaymentGross += e.grossMinor;
        break;
      case 'REFUND':
      case 'CHARGEBACK_DEBIT':
      case 'ADJUSTMENT':
      case 'FEE_DEBIT':
      case 'PAYOUT':
        if (e.grossMinor < 0n) {
          totalRefundCbAbs += absBigInt(e.grossMinor);
        } else {
          totalPaymentGross += e.grossMinor;
        }
        break;
      case 'RESERVE_HOLD':
        totalReserveHoldNet += absBigInt(e.grossMinor);
        break;
      case 'RESERVE_RELEASE':
        totalReserveHoldNet -= absBigInt(e.grossMinor);
        break;
    }
  }

  const lines: JournalLine[] = [];
  const gwLabel = gatewayDisplayName(gateway);
  const intraState = isIntraState(mapping, gateway);

  // 1. Bank A/c (1010) or Negative-Balance Carry-Forward (2190)
  if (totalNetBank > 0n) {
    lines.push({
      accountCode: COA.BANK_ACCOUNT,
      accountName: 'Bank A/c (Settlement Credit)',
      debitMinor: totalNetBank,
      creditMinor: 0n,
      narration: `${gwLabel} net settlement credit`,
    });
  } else if (totalNetBank < 0n) {
    const absNeg = absBigInt(totalNetBank);
    if (ctx.negativeCycleBankDebitConfirmed) {
      lines.push({
        accountCode: COA.BANK_ACCOUNT,
        accountName: 'Bank A/c (NACH/Clawback Debit)',
        debitMinor: 0n,
        creditMinor: absNeg,
        narration: `${gwLabel} net-negative bank debit clawback`,
      });
    } else {
      lines.push({
        accountCode: COA.PG_NEGATIVE_CARRY_FORWARD,
        accountName: `${gwLabel} Negative-Balance Carry-Forward`,
        debitMinor: 0n,
        creditMinor: absNeg,
        narration: `${gwLabel} net-negative settlement carried forward against future payouts`,
      });
    }
  }

  // 2. PG MDR Expense (5210)
  pushSignedDebitLine(
    lines,
    COA.PG_MDR_EXPENSE,
    `${gwLabel} MDR / Processing Fee`,
    totalFee,
    `${gwLabel} net MDR`,
  );

  // 3. Input GST: Intra-state exact 50/50 CGST + SGST vs Inter-state IGST
  if (totalGst !== 0n) {
    if (intraState) {
      const [cgst, sgst] = splitHalf(totalGst);
      pushSignedDebitLine(
        lines,
        COA.INPUT_CGST,
        'Input CGST on PG Fees',
        cgst,
        `${gwLabel} intra-state CGST (50%)`,
      );
      pushSignedDebitLine(
        lines,
        COA.INPUT_SGST,
        'Input SGST on PG Fees',
        sgst,
        `${gwLabel} intra-state SGST (50%)`,
      );
    } else {
      pushSignedDebitLine(
        lines,
        COA.INPUT_IGST,
        'Input IGST on PG Fees',
        totalGst,
        `${gwLabel} inter-state IGST`,
      );
    }
  }

  // 4. TDS 194-O / TCS Sec 52 Receivable (1210)
  pushSignedDebitLine(
    lines,
    COA.TDS_194O_RECEIVABLE,
    'TDS 194-O / TCS Sec 52 Receivable',
    totalTds,
    `${gwLabel} statutory tax withholding`,
  );

  // 5. Rolling Reserve Asset (1195)
  pushSignedDebitLine(
    lines,
    COA.RESERVE_ASSET_RECEIVABLE,
    `${gwLabel} Rolling Reserve Receivable`,
    totalReserveHoldNet,
    `${gwLabel} net rolling reserve movement`,
  );

  // 6. Refunds & Chargebacks Contra (5250)
  if (totalRefundCbAbs > 0n) {
    lines.push({
      accountCode: COA.REFUND_CHARGEBACK_CONTRA,
      accountName: 'Refunds, Chargebacks & Clawbacks',
      debitMinor: totalRefundCbAbs,
      creditMinor: 0n,
      narration: `${gwLabel} refunds / chargebacks / adjustments`,
    });
  }

  // 7. Credit OMS Receivable Clearing (1191) & Surcharge (4050)
  const surcharge =
    ctx.customerSurchargePassthroughMinor > 0n ? ctx.customerSurchargePassthroughMinor : 0n;
  const clearingCredit = totalPaymentGross - surcharge;
  pushSignedCreditLine(
    lines,
    COA.PG_CLEARING_RECEIVABLE,
    `${gwLabel} Payment Clearing Receivable`,
    clearingCredit,
    `${gwLabel} OMS order receivable cleared`,
  );

  if (surcharge > 0n) {
    lines.push({
      accountCode: COA.CONVENIENCE_FEE_PASSTHROUGH,
      accountName: 'Convenience Fee / Surcharge Pass-Through',
      debitMinor: 0n,
      creditMinor: surcharge,
      narration: `${gwLabel} customer-borne convenience fee collected`,
    });
  }

  // 8. Verify exact residual & hard-capped 5990 rounding tolerance
  let sumDr = lines.reduce((acc, l) => acc + l.debitMinor, 0n);
  let sumCr = lines.reduce((acc, l) => acc + l.creditMinor, 0n);
  const residual = sumDr - sumCr;

  if (residual !== 0n) {
    const maxTol = mapping.tolerancePerEntryMinor * BigInt(Math.max(entries.length, 1));
    if (absBigInt(residual) > maxTol) {
      throw new Error(
        `Unbalanced journal for ${gateway}: residual ${residual.toString()} exceeds cap ${maxTol.toString()} across ${entries.length} entries`,
      );
    }
    if (residual > 0n) {
      lines.push({
        accountCode: COA.ROUNDING_TOLERANCE,
        accountName: 'Rounding Tolerance Adjustment',
        debitMinor: 0n,
        creditMinor: residual,
        narration: `${gwLabel} within-cap rounding adjustment`,
      });
      sumCr += residual;
    } else {
      const absR = absBigInt(residual);
      lines.push({
        accountCode: COA.ROUNDING_TOLERANCE,
        accountName: 'Rounding Tolerance Adjustment',
        debitMinor: absR,
        creditMinor: 0n,
        narration: `${gwLabel} within-cap rounding adjustment`,
      });
      sumDr += absR;
    }
  }

  return {
    voucherId: `vch-${gateway}-${voucherDate.replace(/-/g, '')}`,
    orgId,
    gateway,
    voucherDate,
    currency,
    entryCount: entries.length,
    intraStateGst: intraState,
    lines,
    totalDebitMinor: sumDr,
    totalCreditMinor: sumCr,
    isBalanced: sumDr === sumCr,
    erpPostedAt: null,
  };
}

export function xmlEscape(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function csvEscape(raw: string): string {
  const trimmed = raw.trimStart();
  let safe = raw;
  if (trimmed.length > 0) {
    const first = trimmed[0];
    if (first === '=' || first === '@' || first === '\t' || first === '\r') {
      safe = `'${raw}`;
    } else if (first === '+' || first === '-') {
      const rest = trimmed.slice(1);
      const pureNum = rest.length > 0 && /^[0-9.,]+$/.test(rest);
      if (!pureNum) {
        safe = `'${raw}`;
      }
    }
  }
  if (/[,"\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function renderTallyPrimeXml(
  voucher: ErpJournalVoucher,
  companyName = 'ReconOps India Pvt Ltd',
): string {
  const dateYyyymmdd = voucher.voucherDate.replace(/-/g, '');
  const gw = xmlEscape(gatewayDisplayName(voucher.gateway));
  const company = xmlEscape(companyName);
  const entryXml = voucher.lines
    .map((line) => {
      const ledger = xmlEscape(`${line.accountCode} - ${line.accountName}`);
      const parts: string[] = [];
      if (line.debitMinor > 0n) {
        parts.push(
          `            <ALLLEDGERENTRIES.LIST>\n              <LEDGERNAME>${ledger}</LEDGERNAME>\n              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>\n              <AMOUNT>-${formatDecimalString(line.debitMinor)}</AMOUNT>\n            </ALLLEDGERENTRIES.LIST>`,
        );
      }
      if (line.creditMinor > 0n) {
        parts.push(
          `            <ALLLEDGERENTRIES.LIST>\n              <LEDGERNAME>${ledger}</LEDGERNAME>\n              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>\n              <AMOUNT>${formatDecimalString(line.creditMinor)}</AMOUNT>\n            </ALLLEDGERENTRIES.LIST>`,
        );
      }
      return parts.join('\n');
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
        <STATICVARIABLES><SVCURRENTCOMPANY>${company}</SVCURRENTCOMPANY></STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <VOUCHER VCHTYPE="Journal" ACTION="Create">
            <DATE>${dateYyyymmdd}</DATE>
            <VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>
            <VOUCHERNUMBER>${xmlEscape(voucher.voucherId)}</VOUCHERNUMBER>
            <NARRATION>ReconOps v2.1 ${gw} Settlement Journal (${voucher.entryCount} entries)</NARRATION>
${entryXml}
          </VOUCHER>
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>
`;
}

export function renderZohoBooksCsv(voucher: ErpJournalVoucher): string {
  const header =
    'Journal Date,Reference Number,Journal Number Prefix,Notes,Currency,Account Code,Account Name,Description,Debit,Credit';
  const refNo = csvEscape(
    `RECON-${voucher.gateway.toUpperCase()}-${voucher.voucherDate.replace(/-/g, '')}`,
  );
  const notes = csvEscape(
    `ReconOps v2.1 ${gatewayDisplayName(voucher.gateway)} settlement journal (${voucher.entryCount} entries)`,
  );
  const rows = voucher.lines.map((line) => {
    const dr = line.debitMinor === 0n ? '0.00' : formatDecimalString(line.debitMinor);
    const cr = line.creditMinor === 0n ? '0.00' : formatDecimalString(line.creditMinor);
    return [
      voucher.voucherDate,
      refNo,
      'JRN',
      notes,
      voucher.currency,
      csvEscape(line.accountCode),
      csvEscape(line.accountName),
      csvEscape(line.narration),
      dr,
      cr,
    ].join(',');
  });
  return [header, ...rows].join('\n') + '\n';
}

export function renderNetsuiteCsv(
  voucher: ErpJournalVoucher,
  subsidiary = 'ReconOps India',
): string {
  const header = 'External ID,Subsidiary,Date,Currency,Account,Debit,Credit,Memo,Gateway';
  const extId = csvEscape(voucher.voucherId);
  const sub = csvEscape(subsidiary);
  const gw = csvEscape(gatewayDisplayName(voucher.gateway));
  const rows = voucher.lines.map((line) => {
    const dr = line.debitMinor === 0n ? '0.00' : formatDecimalString(line.debitMinor);
    const cr = line.creditMinor === 0n ? '0.00' : formatDecimalString(line.creditMinor);
    return [
      extId,
      sub,
      voucher.voucherDate,
      voucher.currency,
      csvEscape(`${line.accountCode} ${line.accountName}`),
      dr,
      cr,
      csvEscape(line.narration),
      gw,
    ].join(',');
  });
  return [header, ...rows].join('\n') + '\n';
}
