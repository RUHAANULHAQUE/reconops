import {
  DEFAULT_RECON_RULES,
  GatewaySettlementRow,
  MerchantLedgerRow,
  PaymentRail,
} from '../types/recon';
import { rupeesToPaise } from '../utils/formatters';
import { calculateExpectedFeesPaise } from './reconEngine';

export interface DemoDataset {
  name: string;
  referenceTimestamp: string;
  merchantRows: MerchantLedgerRow[];
  gatewayRows: GatewaySettlementRow[];
}

interface CleanSeed {
  idx: number;
  rail: PaymentRail;
  grossInr: number;
  refundInr?: number;
  txnTimestamp: string;
  settlementDate: string;
  utrPrefix: string;
}

const CLEAN_MATCH_SEEDS: CleanSeed[] = [
  // Day 1: 2026-12-27 (11 clean orders)
  { idx: 1001, rail: 'UPI', grossInr: 4850, txnTimestamp: '2026-12-27T09:14:22+05:30', settlementDate: '2026-12-28', utrPrefix: 'UTR4361001' },
  { idx: 1002, rail: 'Credit Card', grossInr: 32500, txnTimestamp: '2026-12-27T10:05:11+05:30', settlementDate: '2026-12-28', utrPrefix: 'HDFCR52612' },
  { idx: 1003, rail: 'Debit Card', grossInr: 12800, txnTimestamp: '2026-12-27T10:42:39+05:30', settlementDate: '2026-12-28', utrPrefix: 'SBINR52612' },
  { idx: 1004, rail: 'NetBanking', grossInr: 84000, txnTimestamp: '2026-12-27T11:30:04+05:30', settlementDate: '2026-12-28', utrPrefix: 'ICICR52612' },
  { idx: 1005, rail: 'UPI', grossInr: 1999, txnTimestamp: '2026-12-27T12:18:55+05:30', settlementDate: '2026-12-28', utrPrefix: 'UTR4361005' },
  { idx: 1006, rail: 'Credit Card', grossInr: 58400, refundInr: 4400, txnTimestamp: '2026-12-27T13:22:19+05:30', settlementDate: '2026-12-28', utrPrefix: 'HDFCR52612' },
  { idx: 1007, rail: 'UPI', grossInr: 11250, txnTimestamp: '2026-12-27T14:09:47+05:30', settlementDate: '2026-12-28', utrPrefix: 'UTR4361007' },
  { idx: 1008, rail: 'Debit Card', grossInr: 22400, txnTimestamp: '2026-12-27T15:33:12+05:30', settlementDate: '2026-12-28', utrPrefix: 'SBINR52612' },
  { idx: 1009, rail: 'NetBanking', grossInr: 125000, txnTimestamp: '2026-12-27T16:50:28+05:30', settlementDate: '2026-12-28', utrPrefix: 'AXISR52612' },
  { idx: 1010, rail: 'UPI', grossInr: 7600, txnTimestamp: '2026-12-27T18:11:03+05:30', settlementDate: '2026-12-28', utrPrefix: 'UTR4361010' },
  { idx: 1011, rail: 'Credit Card', grossInr: 41200, txnTimestamp: '2026-12-27T19:44:51+05:30', settlementDate: '2026-12-28', utrPrefix: 'ICICR52612' },

  // Day 2: 2026-12-28 (11 clean orders)
  { idx: 1012, rail: 'UPI', grossInr: 3420, txnTimestamp: '2026-12-28T08:52:16+05:30', settlementDate: '2026-12-29', utrPrefix: 'UTR4362012' },
  { idx: 1013, rail: 'Credit Card', grossInr: 67500, txnTimestamp: '2026-12-28T09:38:44+05:30', settlementDate: '2026-12-29', utrPrefix: 'HDFCR52612' },
  { idx: 1014, rail: 'NetBanking', grossInr: 148000, txnTimestamp: '2026-12-28T10:15:30+05:30', settlementDate: '2026-12-29', utrPrefix: 'KOTKR52612' },
  { idx: 1015, rail: 'Debit Card', grossInr: 9650, txnTimestamp: '2026-12-28T11:27:08+05:30', settlementDate: '2026-12-29', utrPrefix: 'SBINR52612' },
  { idx: 1016, rail: 'UPI', grossInr: 16400, txnTimestamp: '2026-12-28T12:41:59+05:30', settlementDate: '2026-12-29', utrPrefix: 'UTR4362016' },
  { idx: 1017, rail: 'Credit Card', grossInr: 29800, txnTimestamp: '2026-12-28T13:55:21+05:30', settlementDate: '2026-12-29', utrPrefix: 'AXISR52612' },
  { idx: 1018, rail: 'UPI', grossInr: 890, txnTimestamp: '2026-12-28T14:32:10+05:30', settlementDate: '2026-12-29', utrPrefix: 'UTR4362018' },
  { idx: 1019, rail: 'Debit Card', grossInr: 18900, refundInr: 2900, txnTimestamp: '2026-12-28T15:19:45+05:30', settlementDate: '2026-12-29', utrPrefix: 'SBINR52612' },
  { idx: 1020, rail: 'NetBanking', grossInr: 56000, txnTimestamp: '2026-12-28T16:40:02+05:30', settlementDate: '2026-12-29', utrPrefix: 'ICICR52612' },
  { idx: 1021, rail: 'UPI', grossInr: 21500, txnTimestamp: '2026-12-28T17:58:37+05:30', settlementDate: '2026-12-29', utrPrefix: 'UTR4362021' },
  { idx: 1022, rail: 'Credit Card', grossInr: 94000, txnTimestamp: '2026-12-28T19:10:15+05:30', settlementDate: '2026-12-29', utrPrefix: 'HDFCR52612' },

  // Day 3: 2026-12-29 (11 clean orders)
  { idx: 1023, rail: 'UPI', grossInr: 6250, txnTimestamp: '2026-12-29T09:12:08+05:30', settlementDate: '2026-12-30', utrPrefix: 'UTR4363023' },
  { idx: 1024, rail: 'Credit Card', grossInr: 44600, txnTimestamp: '2026-12-29T10:25:33+05:30', settlementDate: '2026-12-30', utrPrefix: 'ICICR52612' },
  { idx: 1025, rail: 'Debit Card', grossInr: 15750, txnTimestamp: '2026-12-29T11:48:19+05:30', settlementDate: '2026-12-30', utrPrefix: 'SBINR52612' },
  { idx: 1026, rail: 'NetBanking', grossInr: 185000, txnTimestamp: '2026-12-29T12:34:50+05:30', settlementDate: '2026-12-30', utrPrefix: 'HDFCR52612' },
  { idx: 1027, rail: 'UPI', grossInr: 13800, txnTimestamp: '2026-12-29T13:17:26+05:30', settlementDate: '2026-12-30', utrPrefix: 'UTR4363027' },
  { idx: 1028, rail: 'Credit Card', grossInr: 26300, txnTimestamp: '2026-12-29T14:42:05+05:30', settlementDate: '2026-12-30', utrPrefix: 'AXISR52612' },
  { idx: 1029, rail: 'UPI', grossInr: 4150, txnTimestamp: '2026-12-29T15:51:49+05:30', settlementDate: '2026-12-30', utrPrefix: 'UTR4363029' },
  { idx: 1030, rail: 'Debit Card', grossInr: 31200, txnTimestamp: '2026-12-29T16:28:14+05:30', settlementDate: '2026-12-30', utrPrefix: 'SBINR52612' },
  { idx: 1031, rail: 'NetBanking', grossInr: 72500, txnTimestamp: '2026-12-29T17:14:38+05:30', settlementDate: '2026-12-30', utrPrefix: 'KOTKR52612' },
  { idx: 1032, rail: 'UPI', grossInr: 9450, txnTimestamp: '2026-12-29T18:22:09+05:30', settlementDate: '2026-12-30', utrPrefix: 'UTR4363032' },
  { idx: 1033, rail: 'Credit Card', grossInr: 53800, txnTimestamp: '2026-12-29T19:05:41+05:30', settlementDate: '2026-12-30', utrPrefix: 'HDFCR52612' },
];

export function generateRealisticDemoDataset(): DemoDataset {
  const merchantRows: MerchantLedgerRow[] = [];
  const gatewayRows: GatewaySettlementRow[] = [];
  const referenceTimestamp = '2026-12-30T09:00:00+05:30';

  // 1. 33 Clean Exact Matches across UPI, Credit Card, Debit Card, NetBanking
  for (const seed of CLEAN_MATCH_SEEDS) {
    const orderId = `ORD-2612-${seed.idx}`;
    const grossPaise = rupeesToPaise(seed.grossInr);
    const refundPaise = rupeesToPaise(seed.refundInr ?? 0);
    const calc = calculateExpectedFeesPaise(
      grossPaise,
      refundPaise,
      seed.rail,
      DEFAULT_RECON_RULES
    );

    merchantRows.push({
      order_id: orderId,
      merchant_txn_id: `MTX-${seed.idx}-IN`,
      payment_rail: seed.rail,
      gross_amount_paise: grossPaise,
      refund_amount_paise: refundPaise,
      expected_net_paise: calc.expectedNetPaise,
      txn_timestamp: seed.txnTimestamp,
      order_status: refundPaise > 0 ? 'PARTIALLY_REFUNDED' : 'CAPTURED',
    });

    gatewayRows.push({
      settlement_id: `SET-PG-${seed.idx}`,
      order_id: orderId,
      utr_number: `${seed.utrPrefix}${String(seed.idx).padStart(6, '0')}`,
      payment_rail: seed.rail,
      gross_amount_paise: grossPaise,
      refund_amount_paise: refundPaise,
      mdr_fee_paise: calc.expectedMdrPaise,
      gst_on_mdr_paise: calc.expectedGstPaise,
      net_settled_paise: calc.expectedNetPaise,
      settlement_date: seed.settlementDate,
      gateway_status: 'SETTLED',
    });
  }

  // 2. MISSING_IN_GATEWAY (3 rows: captured past T+1 settlement window, absent in gateway file)
  const missingSeeds: Array<{
    orderId: string;
    mtxId: string;
    rail: PaymentRail;
    grossInr: number;
    ts: string;
  }> = [
    {
      orderId: 'ORD-2612-8801',
      mtxId: 'MTX-8801-IN',
      rail: 'UPI',
      grossInr: 18500,
      ts: '2026-12-27T11:20:00+05:30', // ~69.7h old
    },
    {
      orderId: 'ORD-2612-8802',
      mtxId: 'MTX-8802-IN',
      rail: 'Credit Card',
      grossInr: 42000,
      ts: '2026-12-27T16:45:00+05:30', // ~64.3h old
    },
    {
      orderId: 'ORD-2612-8803',
      mtxId: 'MTX-8803-IN',
      rail: 'NetBanking',
      grossInr: 65000,
      ts: '2026-12-28T19:15:00+05:30', // ~37.8h old (shifts to TIMING_CUTOFF_DELAY if SLA=48h!)
    },
  ];
  for (const s of missingSeeds) {
    const grossPaise = rupeesToPaise(s.grossInr);
    const calc = calculateExpectedFeesPaise(grossPaise, 0, s.rail, DEFAULT_RECON_RULES);
    merchantRows.push({
      order_id: s.orderId,
      merchant_txn_id: s.mtxId,
      payment_rail: s.rail,
      gross_amount_paise: grossPaise,
      refund_amount_paise: 0,
      expected_net_paise: calc.expectedNetPaise,
      txn_timestamp: s.ts,
      order_status: 'CAPTURED',
    });
  }

  // 3. ORPHAN_IN_GATEWAY (2 rows: settled by gateway with valid UTR, missing from merchant ledger)
  {
    const upiGross = rupeesToPaise(12400);
    gatewayRows.push({
      settlement_id: 'SET-PG-9101',
      order_id: 'ORD-2612-9101',
      utr_number: 'UTR436291004821',
      payment_rail: 'UPI',
      gross_amount_paise: upiGross,
      refund_amount_paise: 0,
      mdr_fee_paise: 0,
      gst_on_mdr_paise: 0,
      net_settled_paise: upiGross,
      settlement_date: '2026-12-28',
      gateway_status: 'SETTLED',
    });

    const ccGross = rupeesToPaise(28900);
    const ccCalc = calculateExpectedFeesPaise(ccGross, 0, 'Credit Card', DEFAULT_RECON_RULES);
    gatewayRows.push({
      settlement_id: 'SET-PG-9102',
      order_id: 'ORD-2612-9102',
      utr_number: 'HDFCR52026122900412',
      payment_rail: 'Credit Card',
      gross_amount_paise: ccGross,
      refund_amount_paise: 0,
      mdr_fee_paise: ccCalc.expectedMdrPaise,
      gst_on_mdr_paise: ccCalc.expectedGstPaise,
      net_settled_paise: ccCalc.expectedNetPaise,
      settlement_date: '2026-12-29',
      gateway_status: 'SETTLED',
    });
  }

  // 4. DUPLICATE_DEBIT (2 orders settled twice in gateway report with distinct UTRs)
  {
    const dup1Gross = rupeesToPaise(19500);
    const dup1Calc = calculateExpectedFeesPaise(dup1Gross, 0, 'Credit Card', DEFAULT_RECON_RULES);
    merchantRows.push({
      order_id: 'ORD-2612-8901',
      merchant_txn_id: 'MTX-8901-IN',
      payment_rail: 'Credit Card',
      gross_amount_paise: dup1Gross,
      refund_amount_paise: 0,
      expected_net_paise: dup1Calc.expectedNetPaise,
      txn_timestamp: '2026-12-28T11:04:12+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push(
      {
        settlement_id: 'SET-PG-8901A',
        order_id: 'ORD-2612-8901',
        utr_number: 'ICICR52026122901944',
        payment_rail: 'Credit Card',
        gross_amount_paise: dup1Gross,
        refund_amount_paise: 0,
        mdr_fee_paise: dup1Calc.expectedMdrPaise,
        gst_on_mdr_paise: dup1Calc.expectedGstPaise,
        net_settled_paise: dup1Calc.expectedNetPaise,
        settlement_date: '2026-12-29',
        gateway_status: 'SETTLED',
      },
      {
        settlement_id: 'SET-PG-8901B',
        order_id: 'ORD-2612-8901',
        utr_number: 'ICICR52026122901945',
        payment_rail: 'Credit Card',
        gross_amount_paise: dup1Gross,
        refund_amount_paise: 0,
        mdr_fee_paise: dup1Calc.expectedMdrPaise,
        gst_on_mdr_paise: dup1Calc.expectedGstPaise,
        net_settled_paise: dup1Calc.expectedNetPaise,
        settlement_date: '2026-12-29',
        gateway_status: 'SETTLED',
      }
    );

    const dup2Gross = rupeesToPaise(14800);
    const dup2Calc = calculateExpectedFeesPaise(dup2Gross, 0, 'Debit Card', DEFAULT_RECON_RULES);
    merchantRows.push({
      order_id: 'ORD-2612-8902',
      merchant_txn_id: 'MTX-8902-IN',
      payment_rail: 'Debit Card',
      gross_amount_paise: dup2Gross,
      refund_amount_paise: 0,
      expected_net_paise: dup2Calc.expectedNetPaise,
      txn_timestamp: '2026-12-29T10:19:40+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push(
      {
        settlement_id: 'SET-PG-8902A',
        order_id: 'ORD-2612-8902',
        utr_number: 'SBINR52026123004410',
        payment_rail: 'Debit Card',
        gross_amount_paise: dup2Gross,
        refund_amount_paise: 0,
        mdr_fee_paise: dup2Calc.expectedMdrPaise,
        gst_on_mdr_paise: dup2Calc.expectedGstPaise,
        net_settled_paise: dup2Calc.expectedNetPaise,
        settlement_date: '2026-12-30',
        gateway_status: 'SETTLED',
      },
      {
        settlement_id: 'SET-PG-8902B',
        order_id: 'ORD-2612-8902',
        utr_number: 'SBINR52026123004411',
        payment_rail: 'Debit Card',
        gross_amount_paise: dup2Gross,
        refund_amount_paise: 0,
        mdr_fee_paise: dup2Calc.expectedMdrPaise,
        gst_on_mdr_paise: dup2Calc.expectedGstPaise,
        net_settled_paise: dup2Calc.expectedNetPaise,
        settlement_date: '2026-12-30',
        gateway_status: 'SETTLED',
      }
    );
  }

  // 5. AMOUNT_MISMATCH (3 rows: partial refund / gross capture discrepancies)
  {
    // 5a. Unsynced gateway partial refund of ₹8,500 on Credit Card
    const gross1 = rupeesToPaise(34500);
    const calc1 = calculateExpectedFeesPaise(gross1, 0, 'Credit Card', DEFAULT_RECON_RULES);
    const gwRefund1 = rupeesToPaise(8500);
    merchantRows.push({
      order_id: 'ORD-2612-8701',
      merchant_txn_id: 'MTX-8701-IN',
      payment_rail: 'Credit Card',
      gross_amount_paise: gross1,
      refund_amount_paise: 0,
      expected_net_paise: calc1.expectedNetPaise,
      txn_timestamp: '2026-12-28T13:11:05+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push({
      settlement_id: 'SET-PG-8701',
      order_id: 'ORD-2612-8701',
      utr_number: 'HDFCR52026122908701',
      payment_rail: 'Credit Card',
      gross_amount_paise: gross1,
      refund_amount_paise: gwRefund1,
      mdr_fee_paise: calc1.expectedMdrPaise,
      gst_on_mdr_paise: calc1.expectedGstPaise,
      net_settled_paise: gross1 - gwRefund1 - calc1.expectedMdrPaise - calc1.expectedGstPaise,
      settlement_date: '2026-12-29',
      gateway_status: 'SETTLED_WITH_REFUND',
    });

    // 5b. UPI Gross capture mismatch: Merchant ₹15,200 vs Gateway ₹14,200 (₹1,000 short)
    const gross2 = rupeesToPaise(15200);
    const gwGross2 = rupeesToPaise(14200);
    merchantRows.push({
      order_id: 'ORD-2612-8702',
      merchant_txn_id: 'MTX-8702-IN',
      payment_rail: 'UPI',
      gross_amount_paise: gross2,
      refund_amount_paise: 0,
      expected_net_paise: gross2,
      txn_timestamp: '2026-12-28T17:24:30+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push({
      settlement_id: 'SET-PG-8702',
      order_id: 'ORD-2612-8702',
      utr_number: 'UTR436287021190',
      payment_rail: 'UPI',
      gross_amount_paise: gwGross2,
      refund_amount_paise: 0,
      mdr_fee_paise: 0,
      gst_on_mdr_paise: 0,
      net_settled_paise: gwGross2,
      settlement_date: '2026-12-29',
      gateway_status: 'SETTLED',
    });

    // 5c. NetBanking refund recorded in merchant ledger (₹12,000) not yet deducted by gateway
    const gross3 = rupeesToPaise(92000);
    const mRefund3 = rupeesToPaise(12000);
    const calc3 = calculateExpectedFeesPaise(gross3, mRefund3, 'NetBanking', DEFAULT_RECON_RULES);
    merchantRows.push({
      order_id: 'ORD-2612-8703',
      merchant_txn_id: 'MTX-8703-IN',
      payment_rail: 'NetBanking',
      gross_amount_paise: gross3,
      refund_amount_paise: mRefund3,
      expected_net_paise: calc3.expectedNetPaise,
      txn_timestamp: '2026-12-29T12:08:15+05:30',
      order_status: 'PARTIALLY_REFUNDED',
    });
    gatewayRows.push({
      settlement_id: 'SET-PG-8703',
      order_id: 'ORD-2612-8703',
      utr_number: 'KOTKR52026123008703',
      payment_rail: 'NetBanking',
      gross_amount_paise: gross3,
      refund_amount_paise: 0,
      mdr_fee_paise: calc3.expectedMdrPaise,
      gst_on_mdr_paise: calc3.expectedGstPaise,
      net_settled_paise: gross3 - calc3.expectedMdrPaise - calc3.expectedGstPaise,
      settlement_date: '2026-12-30',
      gateway_status: 'SETTLED',
    });
  }

  // 6. FEE_OR_GST_VARIANCE (3 rows: wrong MDR on UPI, 2.4% on CC, wrong GST on DC)
  {
    // 6a. Gateway erroneously charged 0.50% MDR + 18% GST on UPI (contracted 0.00%)
    const upiGross = rupeesToPaise(24000);
    const wrongUpiMdr = rupeesToPaise(120); // 0.50%
    const wrongUpiGst = rupeesToPaise(21.6); // 18% of ₹120
    merchantRows.push({
      order_id: 'ORD-2612-8601',
      merchant_txn_id: 'MTX-8601-IN',
      payment_rail: 'UPI',
      gross_amount_paise: upiGross,
      refund_amount_paise: 0,
      expected_net_paise: upiGross,
      txn_timestamp: '2026-12-28T14:15:20+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push({
      settlement_id: 'SET-PG-8601',
      order_id: 'ORD-2612-8601',
      utr_number: 'UTR436286010552',
      payment_rail: 'UPI',
      gross_amount_paise: upiGross,
      refund_amount_paise: 0,
      mdr_fee_paise: wrongUpiMdr,
      gst_on_mdr_paise: wrongUpiGst,
      net_settled_paise: upiGross - wrongUpiMdr - wrongUpiGst,
      settlement_date: '2026-12-29',
      gateway_status: 'SETTLED',
    });

    // 6b. Credit Card charged 2.40% MDR instead of contracted 1.80% on ₹75,000
    const ccGross = rupeesToPaise(75000);
    const ccExpected = calculateExpectedFeesPaise(ccGross, 0, 'Credit Card', DEFAULT_RECON_RULES);
    const wrongCcMdr = rupeesToPaise(1800); // 2.40%
    const wrongCcGst = rupeesToPaise(324); // 18% of ₹1,800
    merchantRows.push({
      order_id: 'ORD-2612-8602',
      merchant_txn_id: 'MTX-8602-IN',
      payment_rail: 'Credit Card',
      gross_amount_paise: ccGross,
      refund_amount_paise: 0,
      expected_net_paise: ccExpected.expectedNetPaise,
      txn_timestamp: '2026-12-29T11:30:45+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push({
      settlement_id: 'SET-PG-8602',
      order_id: 'ORD-2612-8602',
      utr_number: 'AXISR52026123008602',
      payment_rail: 'Credit Card',
      gross_amount_paise: ccGross,
      refund_amount_paise: 0,
      mdr_fee_paise: wrongCcMdr,
      gst_on_mdr_paise: wrongCcGst,
      net_settled_paise: ccGross - wrongCcMdr - wrongCcGst,
      settlement_date: '2026-12-30',
      gateway_status: 'SETTLED',
    });

    // 6c. Debit Card correct 0.90% MDR (₹432.00) but wrong 28% GST (₹120.96 vs ₹77.76)
    const dcGross = rupeesToPaise(48000);
    const dcExpected = calculateExpectedFeesPaise(dcGross, 0, 'Debit Card', DEFAULT_RECON_RULES);
    const wrongDcGst = rupeesToPaise(120.96); // 28% instead of 18%
    merchantRows.push({
      order_id: 'ORD-2612-8603',
      merchant_txn_id: 'MTX-8603-IN',
      payment_rail: 'Debit Card',
      gross_amount_paise: dcGross,
      refund_amount_paise: 0,
      expected_net_paise: dcExpected.expectedNetPaise,
      txn_timestamp: '2026-12-29T15:05:10+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push({
      settlement_id: 'SET-PG-8603',
      order_id: 'ORD-2612-8603',
      utr_number: 'SBINR52026123008603',
      payment_rail: 'Debit Card',
      gross_amount_paise: dcGross,
      refund_amount_paise: 0,
      mdr_fee_paise: dcExpected.expectedMdrPaise,
      gst_on_mdr_paise: wrongDcGst,
      net_settled_paise: dcGross - dcExpected.expectedMdrPaise - wrongDcGst,
      settlement_date: '2026-12-30',
      gateway_status: 'SETTLED',
    });
  }

  // 7. TIMING_CUTOFF_DELAY (2 late-night rows within T+1 24h SLA window — timing monitor only)
  {
    const late1Gross = rupeesToPaise(9800);
    const late1Calc = calculateExpectedFeesPaise(late1Gross, 0, 'UPI', DEFAULT_RECON_RULES);
    merchantRows.push({
      order_id: 'ORD-2612-8501',
      merchant_txn_id: 'MTX-8501-IN',
      payment_rail: 'UPI',
      gross_amount_paise: late1Gross,
      refund_amount_paise: 0,
      expected_net_paise: late1Calc.expectedNetPaise,
      txn_timestamp: '2026-12-29T23:42:15+05:30',
      order_status: 'CAPTURED',
    });

    const late2Gross = rupeesToPaise(31400);
    const late2Calc = calculateExpectedFeesPaise(late2Gross, 0, 'Credit Card', DEFAULT_RECON_RULES);
    merchantRows.push({
      order_id: 'ORD-2612-8502',
      merchant_txn_id: 'MTX-8502-IN',
      payment_rail: 'Credit Card',
      gross_amount_paise: late2Gross,
      refund_amount_paise: 0,
      expected_net_paise: late2Calc.expectedNetPaise,
      txn_timestamp: '2026-12-29T23:51:40+05:30',
      order_status: 'CAPTURED',
    });
  }

  return {
    name: 'India FinTech 3-Day Settlement Batch (27–29 Dec 2026)',
    referenceTimestamp,
    merchantRows,
    gatewayRows,
  };
}
