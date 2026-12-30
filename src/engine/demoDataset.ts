import type {
  BankStatementRecord,
  CardNetwork,
  GatewayProvider,
  GatewaySettlementRecord,
  MerchantOrderRecord,
  PaymentRail,
} from '../types/recon.ts';
import { calculateExpectedFeesPaise, DEFAULT_MDR_RULES, DEFAULT_POLICY_SETTINGS } from './reconEngine.ts';
import { rupeesToPaise } from '../utils/formatters.ts';

export interface DemoThreeWayDataset {
  batchCode: string;
  label: string;
  cutoffIso: string;
  merchantRows: MerchantOrderRecord[];
  gatewayRows: GatewaySettlementRecord[];
  bankRows: BankStatementRecord[];
}

interface CleanSeedSpec {
  orderId: string;
  txnId: string;
  gateway: GatewayProvider;
  rail: PaymentRail;
  network: CardNetwork;
  grossInr: number;
  refundInr?: number;
  asyncRefundUtr?: string;
  ts: string;
  settleDate: string;
  utr: string;
}

const CLEAN_SPECS: CleanSeedSpec[] = [
  // Razorpay Batch UTR 1 (Multiple orders settled in a single bank UTR credit)
  { orderId: 'ORD-2612-1001', txnId: 'MTX-90001', gateway: 'razorpay', rail: 'UPI', network: 'standard', grossInr: 4500, ts: '2026-12-27T10:15:00+05:30', settleDate: '2026-12-28', utr: 'HDFCR52026122810001' },
  { orderId: 'ORD-2612-1002', txnId: 'MTX-90002', gateway: 'razorpay', rail: 'Credit Card', network: 'visa_mc_domestic', grossInr: 24000, ts: '2026-12-27T10:42:00+05:30', settleDate: '2026-12-28', utr: 'HDFCR52026122810001' },
  { orderId: 'ORD-2612-1003', txnId: 'MTX-90003', gateway: 'razorpay', rail: 'Credit Card', network: 'corporate', grossInr: 85000, ts: '2026-12-27T11:20:00+05:30', settleDate: '2026-12-28', utr: 'HDFCR52026122810001' },
  { orderId: 'ORD-2612-1004', txnId: 'MTX-90004', gateway: 'razorpay', rail: 'Debit Card', network: 'rupay_debit', grossInr: 12500, ts: '2026-12-27T12:05:00+05:30', settleDate: '2026-12-28', utr: 'HDFCR52026122810001' },
  { orderId: 'ORD-2612-1005', txnId: 'MTX-90005', gateway: 'razorpay', rail: 'Debit Card', network: 'visa_mc_domestic', grossInr: 1850, ts: '2026-12-27T12:48:00+05:30', settleDate: '2026-12-28', utr: 'HDFCR52026122810001' },
  { orderId: 'ORD-2612-1006', txnId: 'MTX-90006', gateway: 'razorpay', rail: 'Credit Card', network: 'international', grossInr: 42000, ts: '2026-12-27T14:12:00+05:30', settleDate: '2026-12-28', utr: 'HDFCR52026122810002' },
  { orderId: 'ORD-2612-1007', txnId: 'MTX-90007', gateway: 'razorpay', rail: 'Credit Card', network: 'emi', grossInr: 68000, ts: '2026-12-27T15:30:00+05:30', settleDate: '2026-12-28', utr: 'HDFCR52026122810002' },
  { orderId: 'ORD-2612-1008', txnId: 'MTX-90008', gateway: 'razorpay', rail: 'Credit Card', network: 'rupay_credit', grossInr: 1600, ts: '2026-12-27T16:10:00+05:30', settleDate: '2026-12-28', utr: 'HDFCR52026122810002' },
  { orderId: 'ORD-2612-1009', txnId: 'MTX-90009', gateway: 'razorpay', rail: 'Credit Card', network: 'rupay_credit', grossInr: 19500, ts: '2026-12-27T16:40:00+05:30', settleDate: '2026-12-28', utr: 'HDFCR52026122810002' },

  // Cashfree Batch UTRs (including ORD-2612-1013 with Asynchronous Split Refund under separate UTR!)
  { orderId: 'ORD-2612-1010', txnId: 'MTX-90010', gateway: 'cashfree', rail: 'UPI', network: 'standard', grossInr: 9200, ts: '2026-12-27T17:15:00+05:30', settleDate: '2026-12-28', utr: 'ICICR52026122820001' },
  { orderId: 'ORD-2612-1011', txnId: 'MTX-90011', gateway: 'cashfree', rail: 'NetBanking', network: 'standard', grossInr: 115000, ts: '2026-12-27T18:02:00+05:30', settleDate: '2026-12-28', utr: 'ICICR52026122820001' },
  { orderId: 'ORD-2612-1012', txnId: 'MTX-90012', gateway: 'cashfree', rail: 'Debit Card', network: 'visa_mc_domestic', grossInr: 16400, ts: '2026-12-28T09:14:00+05:30', settleDate: '2026-12-29', utr: 'ICICR52026122920002' },
  { orderId: 'ORD-2612-1013', txnId: 'MTX-90013', gateway: 'cashfree', rail: 'Credit Card', network: 'visa_mc_domestic', grossInr: 34500, refundInr: 4500, asyncRefundUtr: 'ICICR52026122920002', ts: '2026-12-28T10:25:00+05:30', settleDate: '2026-12-29', utr: 'ICICR52026122920002' },
  { orderId: 'ORD-2612-1014', txnId: 'MTX-90014', gateway: 'cashfree', rail: 'UPI', network: 'standard', grossInr: 6750, ts: '2026-12-28T11:30:00+05:30', settleDate: '2026-12-29', utr: 'ICICR52026122920002' },
  { orderId: 'ORD-2612-1015', txnId: 'MTX-90015', gateway: 'cashfree', rail: 'NetBanking', network: 'standard', grossInr: 78000, ts: '2026-12-28T12:20:00+05:30', settleDate: '2026-12-29', utr: 'ICICR52026122920002' },

  // PayU Batch UTRs
  { orderId: 'ORD-2612-1016', txnId: 'MTX-90016', gateway: 'payu', rail: 'Credit Card', network: 'visa_mc_domestic', grossInr: 28900, ts: '2026-12-28T13:15:00+05:30', settleDate: '2026-12-29', utr: 'AXISR52026122930001' },
  { orderId: 'ORD-2612-1017', txnId: 'MTX-90017', gateway: 'payu', rail: 'Debit Card', network: 'rupay_debit', grossInr: 8400, ts: '2026-12-28T14:00:00+05:30', settleDate: '2026-12-29', utr: 'AXISR52026122930001' },
  { orderId: 'ORD-2612-1018', txnId: 'MTX-90018', gateway: 'payu', rail: 'UPI', network: 'standard', grossInr: 14999, ts: '2026-12-28T14:45:00+05:30', settleDate: '2026-12-29', utr: 'AXISR52026122930001' },
  { orderId: 'ORD-2612-1019', txnId: 'MTX-90019', gateway: 'payu', rail: 'Credit Card', network: 'corporate', grossInr: 120000, ts: '2026-12-28T15:30:00+05:30', settleDate: '2026-12-29', utr: 'AXISR52026122930002' },
  { orderId: 'ORD-2612-1020', txnId: 'MTX-90020', gateway: 'payu', rail: 'NetBanking', network: 'standard', grossInr: 52000, ts: '2026-12-28T16:12:00+05:30', settleDate: '2026-12-29', utr: 'AXISR52026122930002' },

  // BillDesk Batch UTRs (Intra-State Maharashtra GSTIN 27 -> CGST 9% + SGST 9%)
  { orderId: 'ORD-2612-1021', txnId: 'MTX-90021', gateway: 'billdesk', rail: 'NetBanking', network: 'standard', grossInr: 195000, ts: '2026-12-28T16:50:00+05:30', settleDate: '2026-12-29', utr: 'SBINR52026122940001' },
  { orderId: 'ORD-2612-1022', txnId: 'MTX-90022', gateway: 'billdesk', rail: 'Debit Card', network: 'visa_mc_domestic', grossInr: 22500, ts: '2026-12-28T17:35:00+05:30', settleDate: '2026-12-29', utr: 'SBINR52026122940001' },
  { orderId: 'ORD-2612-1023', txnId: 'MTX-90023', gateway: 'billdesk', rail: 'Credit Card', network: 'emi', grossInr: 48000, ts: '2026-12-28T18:10:00+05:30', settleDate: '2026-12-29', utr: 'SBINR52026122940001' },
  { orderId: 'ORD-2612-1024', txnId: 'MTX-90024', gateway: 'billdesk', rail: 'UPI', network: 'standard', grossInr: 11200, ts: '2026-12-28T19:05:00+05:30', settleDate: '2026-12-29', utr: 'SBINR52026122940001' },

  // Paytm Batch UTRs
  { orderId: 'ORD-2612-1025', txnId: 'MTX-90025', gateway: 'paytm', rail: 'UPI', network: 'standard', grossInr: 3250, ts: '2026-12-29T08:15:00+05:30', settleDate: '2026-12-30', utr: 'KOTKR52026123050001' },
  { orderId: 'ORD-2612-1026', txnId: 'MTX-90026', gateway: 'paytm', rail: 'UPI', network: 'standard', grossInr: 7850, ts: '2026-12-29T09:10:00+05:30', settleDate: '2026-12-30', utr: 'KOTKR52026123050001' },
  { orderId: 'ORD-2612-1027', txnId: 'MTX-90027', gateway: 'paytm', rail: 'Debit Card', network: 'rupay_debit', grossInr: 5600, ts: '2026-12-29T10:05:00+05:30', settleDate: '2026-12-30', utr: 'KOTKR52026123050001' },
  { orderId: 'ORD-2612-1028', txnId: 'MTX-90028', gateway: 'paytm', rail: 'Credit Card', network: 'visa_mc_domestic', grossInr: 18400, ts: '2026-12-29T11:18:00+05:30', settleDate: '2026-12-30', utr: 'KOTKR52026123050001' },
  { orderId: 'ORD-2612-1029', txnId: 'MTX-90029', gateway: 'paytm', rail: 'NetBanking', network: 'standard', grossInr: 64000, ts: '2026-12-29T12:40:00+05:30', settleDate: '2026-12-30', utr: 'KOTKR52026123050001' },
  { orderId: 'ORD-2612-1030', txnId: 'MTX-90030', gateway: 'razorpay', rail: 'UPI', network: 'standard', grossInr: 15800, ts: '2026-12-29T13:20:00+05:30', settleDate: '2026-12-30', utr: 'HDFCR52026123010003' },
];

export function buildDemoThreeWayDataset(): DemoThreeWayDataset {
  const cutoffIso = '2026-12-30T09:00:00+05:30';
  const merchantRows: MerchantOrderRecord[] = [];
  const gatewayRows: GatewaySettlementRecord[] = [];
  const bankRows: BankStatementRecord[] = [];

  const utrTotals = new Map<string, { paise: number; date: string; gateway: GatewayProvider }>();

  const addUtrTotal = (utr: string, deltaPaise: number, date: string, gateway: GatewayProvider) => {
    const prev = utrTotals.get(utr) ?? { paise: 0, date, gateway };
    prev.paise += deltaPaise;
    utrTotals.set(utr, prev);
  };

  // 1) Clean 3-way verified transactions (including split asynchronous REFUND row for ORD-2612-1013!)
  let stlIdx = 1001;
  for (const s of CLEAN_SPECS) {
    const gross = rupeesToPaise(s.grossInr);
    const refund = rupeesToPaise(s.refundInr ?? 0);
    const { mdrPaise, gstPaise } = calculateExpectedFeesPaise(
      gross,
      s.rail,
      s.network,
      s.ts,
      DEFAULT_MDR_RULES,
      DEFAULT_POLICY_SETTINGS.gstRateBps,
      s.gateway,
    );
    const expectedNet = gross - refund - mdrPaise - gstPaise;

    merchantRows.push({
      order_id: s.orderId,
      merchant_txn_id: s.txnId,
      gateway: s.gateway,
      payment_rail: s.rail,
      card_network: s.network,
      gross_amount_paise: gross,
      refund_amount_paise: refund,
      expected_net_paise: expectedNet,
      txn_timestamp: s.ts,
      order_status: refund > 0 ? 'PARTIAL_REFUND' : 'CAPTURED',
    });

    if (s.asyncRefundUtr && refund > 0) {
      // Split asynchronous SALE + separate REFUND row (Audit #5!)
      const saleNet = gross - mdrPaise - gstPaise;
      gatewayRows.push({
        settlement_id: `STL-${stlIdx++}`,
        order_id: s.orderId,
        utr_number: s.utr,
        gateway: s.gateway,
        payment_rail: s.rail,
        card_network: s.network,
        entry_type: 'SALE',
        gross_amount_paise: gross,
        refund_amount_paise: 0,
        mdr_fee_paise: mdrPaise,
        gst_on_mdr_paise: gstPaise,
        tds_paise: 0,
        reserve_paise: 0,
        adjustment_paise: 0,
        net_settled_paise: saleNet,
        settlement_date: s.settleDate,
        gateway_status: 'SETTLED',
      });
      addUtrTotal(s.utr, saleNet, s.settleDate, s.gateway);

      gatewayRows.push({
        settlement_id: `STL-REF-${stlIdx++}`,
        order_id: s.orderId,
        utr_number: s.asyncRefundUtr,
        gateway: s.gateway,
        payment_rail: s.rail,
        card_network: s.network,
        entry_type: 'REFUND',
        gross_amount_paise: 0,
        refund_amount_paise: refund,
        mdr_fee_paise: 0,
        gst_on_mdr_paise: 0,
        tds_paise: 0,
        reserve_paise: 0,
        adjustment_paise: 0,
        net_settled_paise: -refund,
        settlement_date: s.settleDate,
        gateway_status: 'REFUNDED',
        notes: 'Asynchronous partial refund settled separately',
      });
      addUtrTotal(s.asyncRefundUtr, -refund, s.settleDate, s.gateway);
    } else {
      gatewayRows.push({
        settlement_id: `STL-${stlIdx++}`,
        order_id: s.orderId,
        utr_number: s.utr,
        gateway: s.gateway,
        payment_rail: s.rail,
        card_network: s.network,
        entry_type: 'SALE',
        gross_amount_paise: gross,
        refund_amount_paise: refund,
        mdr_fee_paise: mdrPaise,
        gst_on_mdr_paise: gstPaise,
        tds_paise: 0,
        reserve_paise: 0,
        adjustment_paise: 0,
        net_settled_paise: expectedNet,
        settlement_date: s.settleDate,
        gateway_status: 'SETTLED',
      });
      addUtrTotal(s.utr, expectedNet, s.settleDate, s.gateway);
    }
  }

  // 1b) Non-captured FAILED merchant order (Audit #7: excluded cleanly from receivable exposure!)
  merchantRows.push({
    order_id: 'ORD-2612-0099',
    merchant_txn_id: 'MTX-90099',
    gateway: 'razorpay',
    payment_rail: 'UPI',
    card_network: 'standard',
    gross_amount_paise: rupeesToPaise(8900),
    refund_amount_paise: 0,
    expected_net_paise: 0,
    txn_timestamp: '2026-12-28T11:10:00+05:30',
    order_status: 'FAILED',
  });

  // 2) Clean Contractual Adjustments (reconciled cleanly inside existing UTRs!)
  // a) Instant Refund Fee (-₹15 + 18% GST = -₹17.70) on ORD-2612-1013 (Audit #10: preserves 270p GST ITC!)
  gatewayRows.push({
    settlement_id: `STL-ADJ-01`,
    order_id: 'ORD-2612-1013',
    utr_number: 'ICICR52026122920002',
    gateway: 'cashfree',
    payment_rail: 'Credit Card',
    card_network: 'visa_mc_domestic',
    entry_type: 'INSTANT_REFUND_FEE',
    gross_amount_paise: 0,
    refund_amount_paise: 0,
    mdr_fee_paise: 1500,
    gst_on_mdr_paise: 270,
    tds_paise: 0,
    reserve_paise: 0,
    adjustment_paise: -1770,
    net_settled_paise: -1770,
    settlement_date: '2026-12-29',
    gateway_status: 'ADJUSTED',
    notes: 'Instant refund convenience fee + 18% GST',
  });
  addUtrTotal('ICICR52026122920002', -1770, '2026-12-29', 'cashfree');

  // b) Rolling Reserve Release (+₹25,000.00 released from prior 90-day hold)
  gatewayRows.push({
    settlement_id: `STL-ADJ-02`,
    order_id: 'RES-2609-RELEASE',
    utr_number: 'HDFCR52026122810002',
    gateway: 'razorpay',
    payment_rail: 'Credit Card',
    card_network: 'standard',
    entry_type: 'ROLLING_RESERVE_RELEASE',
    gross_amount_paise: 0,
    refund_amount_paise: 0,
    mdr_fee_paise: 0,
    gst_on_mdr_paise: 0,
    tds_paise: 0,
    reserve_paise: 2500000,
    adjustment_paise: 2500000,
    net_settled_paise: 2500000,
    settlement_date: '2026-12-28',
    gateway_status: 'SETTLED',
    notes: 'Scheduled 90-day rolling reserve tranche release',
  });
  addUtrTotal('HDFCR52026122810002', 2500000, '2026-12-28', 'razorpay');

  // c) Statutory TDS u/s 194-O (Audit #11: 0.10% effective Oct 1, 2024 on ORD-2612-1019 ₹1,20,000 -> -₹120.00)
  gatewayRows.push({
    settlement_id: `STL-ADJ-03`,
    order_id: 'ORD-2612-1019',
    utr_number: 'AXISR52026122930002',
    gateway: 'payu',
    payment_rail: 'Credit Card',
    card_network: 'corporate',
    entry_type: 'TDS_194O',
    gross_amount_paise: 0,
    refund_amount_paise: 0,
    mdr_fee_paise: 0,
    gst_on_mdr_paise: 0,
    tds_paise: 12000,
    reserve_paise: 0,
    adjustment_paise: -12000,
    net_settled_paise: -12000,
    settlement_date: '2026-12-29',
    gateway_status: 'ADJUSTED',
    notes: 'Statutory 0.10% Section 194-O TDS deduction (effective Oct 1, 2024)',
  });
  addUtrTotal('AXISR52026122930002', -12000, '2026-12-29', 'payu');

  // 3) Planted Exception #1 & #2: MISSING_IN_GATEWAY
  merchantRows.push({
    order_id: 'ORD-2612-8801',
    merchant_txn_id: 'MTX-98801',
    gateway: 'billdesk',
    payment_rail: 'NetBanking',
    card_network: 'standard',
    gross_amount_paise: rupeesToPaise(65000),
    refund_amount_paise: 0,
    expected_net_paise: rupeesToPaise(63849.5),
    txn_timestamp: '2026-12-27T11:30:00+05:30',
    order_status: 'CAPTURED',
  });
  merchantRows.push({
    order_id: 'ORD-2612-8802',
    merchant_txn_id: 'MTX-98802',
    gateway: 'razorpay',
    payment_rail: 'UPI',
    card_network: 'standard',
    gross_amount_paise: rupeesToPaise(18500),
    refund_amount_paise: 0,
    expected_net_paise: rupeesToPaise(18500),
    txn_timestamp: '2026-12-28T09:10:00+05:30',
    order_status: 'CAPTURED',
  });

  // 4) Planted Exception #3: ORPHAN_IN_GATEWAY (dropped webhook)
  gatewayRows.push({
    settlement_id: 'STL-9101',
    order_id: 'ORD-2612-9101',
    utr_number: 'HDFCR52026122991001',
    gateway: 'razorpay',
    payment_rail: 'Credit Card',
    card_network: 'visa_mc_domestic',
    entry_type: 'SALE',
    gross_amount_paise: rupeesToPaise(28900),
    refund_amount_paise: 0,
    mdr_fee_paise: 52020,
    gst_on_mdr_paise: 9364,
    tds_paise: 0,
    reserve_paise: 0,
    adjustment_paise: 0,
    net_settled_paise: 2828616,
    settlement_date: '2026-12-29',
    gateway_status: 'SETTLED',
  });
  addUtrTotal('HDFCR52026122991001', 2828616, '2026-12-29', 'razorpay');

  // 5) Planted Exception #4: DUPLICATE_DEBIT (same order settled twice as SALE on two UTRs)
  {
    const gross = rupeesToPaise(19500);
    const { mdrPaise, gstPaise } = calculateExpectedFeesPaise(
      gross,
      'Credit Card',
      'visa_mc_domestic',
      '2026-12-28T13:05:00+05:30',
      DEFAULT_MDR_RULES,
      1800,
      'cashfree',
    );
    const net = gross - mdrPaise - gstPaise;
    merchantRows.push({
      order_id: 'ORD-2612-8901',
      merchant_txn_id: 'MTX-98901',
      gateway: 'cashfree',
      payment_rail: 'Credit Card',
      card_network: 'visa_mc_domestic',
      gross_amount_paise: gross,
      refund_amount_paise: 0,
      expected_net_paise: net,
      txn_timestamp: '2026-12-28T13:05:00+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push(
      {
        settlement_id: 'STL-8901A',
        order_id: 'ORD-2612-8901',
        utr_number: 'ICICR52026122989001',
        gateway: 'cashfree',
        payment_rail: 'Credit Card',
        card_network: 'visa_mc_domestic',
        entry_type: 'SALE',
        gross_amount_paise: gross,
        refund_amount_paise: 0,
        mdr_fee_paise: mdrPaise,
        gst_on_mdr_paise: gstPaise,
        tds_paise: 0,
        reserve_paise: 0,
        adjustment_paise: 0,
        net_settled_paise: net,
        settlement_date: '2026-12-29',
        gateway_status: 'SETTLED',
      },
      {
        settlement_id: 'STL-8901B',
        order_id: 'ORD-2612-8901',
        utr_number: 'ICICR52026122989002',
        gateway: 'cashfree',
        payment_rail: 'Credit Card',
        card_network: 'visa_mc_domestic',
        entry_type: 'SALE',
        gross_amount_paise: gross,
        refund_amount_paise: 0,
        mdr_fee_paise: mdrPaise,
        gst_on_mdr_paise: gstPaise,
        tds_paise: 0,
        reserve_paise: 0,
        adjustment_paise: 0,
        net_settled_paise: net,
        settlement_date: '2026-12-29',
        gateway_status: 'SETTLED',
      },
    );
    addUtrTotal('ICICR52026122989001', net, '2026-12-29', 'cashfree');
    addUtrTotal('ICICR52026122989002', net, '2026-12-29', 'cashfree');
  }

  // 6) Planted Exception #5: AMOUNT_MISMATCH
  {
    const gross = rupeesToPaise(32000);
    const { mdrPaise, gstPaise } = calculateExpectedFeesPaise(
      gross,
      'Credit Card',
      'visa_mc_domestic',
      '2026-12-28T15:00:00+05:30',
      DEFAULT_MDR_RULES,
      1800,
      'payu',
    );
    const mNet = gross - mdrPaise - gstPaise;
    const gwRefund = rupeesToPaise(8500);
    const gwNet = gross - gwRefund - mdrPaise - gstPaise;
    merchantRows.push({
      order_id: 'ORD-2612-8701',
      merchant_txn_id: 'MTX-98701',
      gateway: 'payu',
      payment_rail: 'Credit Card',
      card_network: 'visa_mc_domestic',
      gross_amount_paise: gross,
      refund_amount_paise: 0,
      expected_net_paise: mNet,
      txn_timestamp: '2026-12-28T15:00:00+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push({
      settlement_id: 'STL-8701',
      order_id: 'ORD-2612-8701',
      utr_number: 'AXISR52026122987001',
      gateway: 'payu',
      payment_rail: 'Credit Card',
      card_network: 'visa_mc_domestic',
      entry_type: 'SALE',
      gross_amount_paise: gross,
      refund_amount_paise: gwRefund,
      mdr_fee_paise: mdrPaise,
      gst_on_mdr_paise: gstPaise,
      tds_paise: 0,
      reserve_paise: 0,
      adjustment_paise: 0,
      net_settled_paise: gwNet,
      settlement_date: '2026-12-29',
      gateway_status: 'PARTIAL_REFUND',
    });
    addUtrTotal('AXISR52026122987001', gwNet, '2026-12-29', 'payu');
  }

  // 7) Planted Exception #6 & #7: FEE_OR_GST_VARIANCE
  {
    const gross = rupeesToPaise(24000);
    const wrongMdr = Math.round((gross * 90) / 10000);
    const wrongGst = Math.round((wrongMdr * 1800) / 10000);
    merchantRows.push({
      order_id: 'ORD-2612-8601',
      merchant_txn_id: 'MTX-98601',
      gateway: 'paytm',
      payment_rail: 'Debit Card',
      card_network: 'rupay_debit',
      gross_amount_paise: gross,
      refund_amount_paise: 0,
      expected_net_paise: gross,
      txn_timestamp: '2026-12-28T16:20:00+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push({
      settlement_id: 'STL-8601',
      order_id: 'ORD-2612-8601',
      utr_number: 'KOTKR52026122986001',
      gateway: 'paytm',
      payment_rail: 'Debit Card',
      card_network: 'rupay_debit',
      entry_type: 'SALE',
      gross_amount_paise: gross,
      refund_amount_paise: 0,
      mdr_fee_paise: wrongMdr,
      gst_on_mdr_paise: wrongGst,
      tds_paise: 0,
      reserve_paise: 0,
      adjustment_paise: 0,
      net_settled_paise: gross - wrongMdr - wrongGst,
      settlement_date: '2026-12-29',
      gateway_status: 'SETTLED',
    });
    addUtrTotal('KOTKR52026122986001', gross - wrongMdr - wrongGst, '2026-12-29', 'paytm');
  }
  {
    const gross = rupeesToPaise(75000);
    const { mdrPaise: expMdr, gstPaise: expGst } = calculateExpectedFeesPaise(
      gross,
      'Credit Card',
      'corporate',
      '2026-12-29T10:15:00+05:30',
      DEFAULT_MDR_RULES,
      1800,
      'razorpay',
    );
    const wrongMdr = Math.round((gross * 310) / 10000);
    const wrongGst = Math.round((wrongMdr * 1800) / 10000);
    merchantRows.push({
      order_id: 'ORD-2612-8602',
      merchant_txn_id: 'MTX-98602',
      gateway: 'razorpay',
      payment_rail: 'Credit Card',
      card_network: 'corporate',
      gross_amount_paise: gross,
      refund_amount_paise: 0,
      expected_net_paise: gross - expMdr - expGst,
      txn_timestamp: '2026-12-29T10:15:00+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push({
      settlement_id: 'STL-8602',
      order_id: 'ORD-2612-8602',
      utr_number: 'HDFCR52026123086002',
      gateway: 'razorpay',
      payment_rail: 'Credit Card',
      card_network: 'corporate',
      entry_type: 'SALE',
      gross_amount_paise: gross,
      refund_amount_paise: 0,
      mdr_fee_paise: wrongMdr,
      gst_on_mdr_paise: wrongGst,
      tds_paise: 0,
      reserve_paise: 0,
      adjustment_paise: 0,
      net_settled_paise: gross - wrongMdr - wrongGst,
      settlement_date: '2026-12-30',
      gateway_status: 'SETTLED',
    });
    addUtrTotal('HDFCR52026123086002', gross - wrongMdr - wrongGst, '2026-12-30', 'razorpay');
  }

  // 8) Planted Exception #8: TIMING_CUTOFF_DELAY (Late night 23:45 IST inside 24h T+1 SLA)
  merchantRows.push({
    order_id: 'ORD-2612-8501',
    merchant_txn_id: 'MTX-98501',
    gateway: 'paytm',
    payment_rail: 'UPI',
    card_network: 'standard',
    gross_amount_paise: rupeesToPaise(14200),
    refund_amount_paise: 0,
    expected_net_paise: rupeesToPaise(14200),
    txn_timestamp: '2026-12-29T23:45:00+05:30',
    order_status: 'CAPTURED',
  });

  // 9) Planted Exception #9 & #10: BANK_CREDIT_MISSING (settled 2026-12-26 > 2 business days ago, no bank credit!)
  {
    const gross = rupeesToPaise(54000);
    const { mdrPaise, gstPaise } = calculateExpectedFeesPaise(
      gross,
      'Credit Card',
      'visa_mc_domestic',
      '2026-12-25T11:10:00+05:30',
      DEFAULT_MDR_RULES,
      1800,
      'payu',
    );
    const net = gross - mdrPaise - gstPaise;
    merchantRows.push({
      order_id: 'ORD-2612-9301',
      merchant_txn_id: 'MTX-99301',
      gateway: 'payu',
      payment_rail: 'Credit Card',
      card_network: 'visa_mc_domestic',
      gross_amount_paise: gross,
      refund_amount_paise: 0,
      expected_net_paise: net,
      txn_timestamp: '2026-12-25T11:10:00+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push({
      settlement_id: 'STL-9301',
      order_id: 'ORD-2612-9301',
      utr_number: 'AXISR52026122693001',
      gateway: 'payu',
      payment_rail: 'Credit Card',
      card_network: 'visa_mc_domestic',
      entry_type: 'SALE',
      gross_amount_paise: gross,
      refund_amount_paise: 0,
      mdr_fee_paise: mdrPaise,
      gst_on_mdr_paise: gstPaise,
      tds_paise: 0,
      reserve_paise: 0,
      adjustment_paise: 0,
      net_settled_paise: net,
      settlement_date: '2026-12-26',
      gateway_status: 'SETTLED',
    });
  }
  {
    // Leg-2 Rolling NEFT Grace Window Demo (settled 2026-12-29 evening -> 1 business day elapsed < 2-day grace)
    const gross = rupeesToPaise(21500);
    merchantRows.push({
      order_id: 'ORD-2612-9302',
      merchant_txn_id: 'MTX-99302',
      gateway: 'cashfree',
      payment_rail: 'UPI',
      card_network: 'standard',
      gross_amount_paise: gross,
      refund_amount_paise: 0,
      expected_net_paise: gross,
      txn_timestamp: '2026-12-28T14:22:00+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push({
      settlement_id: 'STL-9302',
      order_id: 'ORD-2612-9302',
      utr_number: 'ICICR52026122993002',
      gateway: 'cashfree',
      payment_rail: 'UPI',
      card_network: 'standard',
      entry_type: 'SALE',
      gross_amount_paise: gross,
      refund_amount_paise: 0,
      mdr_fee_paise: 0,
      gst_on_mdr_paise: 0,
      tds_paise: 0,
      reserve_paise: 0,
      adjustment_paise: 0,
      net_settled_paise: gross,
      settlement_date: '2026-12-29',
      gateway_status: 'SETTLED',
    });
  }

  // 10) Planted Exception #11: BANK_AMOUNT_MISMATCH (Short-credited bulk UTR quarantines ALL orders under it!)
  {
    const gross1 = rupeesToPaise(45000);
    const { mdrPaise: m1, gstPaise: g1 } = calculateExpectedFeesPaise(
      gross1,
      'NetBanking',
      'standard',
      '2026-12-28T12:15:00+05:30',
      DEFAULT_MDR_RULES,
      1800,
      'billdesk',
    );
    const net1 = gross1 - m1 - g1;
    merchantRows.push({
      order_id: 'ORD-2612-9401',
      merchant_txn_id: 'MTX-99401',
      gateway: 'billdesk',
      payment_rail: 'NetBanking',
      card_network: 'standard',
      gross_amount_paise: gross1,
      refund_amount_paise: 0,
      expected_net_paise: net1,
      txn_timestamp: '2026-12-28T12:15:00+05:30',
      order_status: 'CAPTURED',
    });
    gatewayRows.push({
      settlement_id: 'STL-9401',
      order_id: 'ORD-2612-9401',
      utr_number: 'SBINR52026122994001',
      gateway: 'billdesk',
      payment_rail: 'NetBanking',
      card_network: 'standard',
      entry_type: 'SALE',
      gross_amount_paise: gross1,
      refund_amount_paise: 0,
      mdr_fee_paise: m1,
      gst_on_mdr_paise: g1,
      tds_paise: 0,
      reserve_paise: 0,
      adjustment_paise: 0,
      net_settled_paise: net1,
      settlement_date: '2026-12-29',
      gateway_status: 'SETTLED',
    });
    bankRows.push({
      bank_txn_id: 'BNK-9401',
      value_date: '2026-12-29',
      utr_number: 'SBINR52026122994001',
      credit_paise: net1 - rupeesToPaise(1250),
      debit_paise: 0,
      narration: 'NEFT/BILLDESK NODAL SETTLEMENT SBINR52026122994001',
      bank_account: 'HDFC-CA-50200048192011',
    });
  }

  // 11) Planted Exception #12: CHARGEBACK_DISPUTE (unreversed debit on ORD-2612-1002)
  gatewayRows.push({
    settlement_id: 'STL-CB-7701',
    order_id: 'ORD-2612-1002',
    utr_number: 'HDFCR52026123010003',
    gateway: 'razorpay',
    payment_rail: 'Credit Card',
    card_network: 'visa_mc_domestic',
    entry_type: 'CHARGEBACK_DEBIT',
    gross_amount_paise: 0,
    refund_amount_paise: 0,
    mdr_fee_paise: 0,
    gst_on_mdr_paise: 0,
    tds_paise: 0,
    reserve_paise: 0,
    adjustment_paise: -rupeesToPaise(12000),
    net_settled_paise: -rupeesToPaise(12000),
    settlement_date: '2026-12-30',
    gateway_status: 'DISPUTED',
    notes: 'Issuer reason code 10.4 — Fraudulent Card-Absent Transaction',
  });
  addUtrTotal('HDFCR52026123010003', -rupeesToPaise(12000), '2026-12-30', 'razorpay');

  // 12) Planted Exception #13: RESERVE_OR_TDS_VARIANCE (excessive 5% rolling reserve hold on ORD-2612-1021)
  gatewayRows.push({
    settlement_id: 'STL-RES-7801',
    order_id: 'ORD-2612-1021',
    utr_number: 'SBINR52026122940001',
    gateway: 'billdesk',
    payment_rail: 'NetBanking',
    card_network: 'standard',
    entry_type: 'ROLLING_RESERVE_HOLD',
    gross_amount_paise: 0,
    refund_amount_paise: 0,
    mdr_fee_paise: 0,
    gst_on_mdr_paise: 0,
    tds_paise: 0,
    reserve_paise: rupeesToPaise(9750),
    adjustment_paise: -rupeesToPaise(9750),
    net_settled_paise: -rupeesToPaise(9750),
    settlement_date: '2026-12-29',
    gateway_status: 'HELD',
    notes: 'Unscheduled 5% high-ticket rolling reserve hold',
  });
  addUtrTotal('SBINR52026122940001', -rupeesToPaise(9750), '2026-12-29', 'billdesk');

  // Materialize matching Bank Statement credits for all clean UTRs
  let bnkIdx = 5001;
  for (const [utr, info] of utrTotals.entries()) {
    if (info.paise <= 0) continue;
    bankRows.push({
      bank_txn_id: `BNK-${bnkIdx++}`,
      value_date: info.date,
      utr_number: utr,
      credit_paise: info.paise,
      debit_paise: 0,
      narration: `NEFT/${info.gateway.toUpperCase()} SETTLEMENT ${utr}`,
      bank_account: 'HDFC-CA-50200048192011',
    });
  }

  // 13) Planted Exception #14: UNMATCHED_BANK_CREDIT
  bankRows.push({
    bank_txn_id: 'BNK-9501',
    value_date: '2026-12-29',
    utr_number: 'YESBR52026122995001',
    credit_paise: rupeesToPaise(18750),
    debit_paise: 0,
    narration: 'IMPS/UNIDENTIFIED NODAL PAYOUT YESBR52026122995001',
    bank_account: 'HDFC-CA-50200048192011',
  });

  return {
    batchCode: 'BATCH-2612-3WAY',
    label: 'India FinTech Rolling T+N 3-Way Multi-Gateway Batch (27–30 Dec 2026)',
    cutoffIso,
    merchantRows,
    gatewayRows,
    bankRows,
  };
}

function csvCell(val: unknown): string {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function generateGatewayNativeCsv(gateway: GatewayProvider): string {
  const demo = buildDemoThreeWayDataset();
  const rows = demo.gatewayRows.filter((r) => r.gateway === gateway);

  if (gateway === 'razorpay') {
    const header =
      'settlement_id,entity_id,order_id,utr,method,card_network,type,amount,refund_amount,fee,tax,debit,credit,settled_at,status,notes';
    return [
      header,
      ...rows.map((r) =>
        [
          r.payout_batch_id ?? `setl_${r.utr_number || r.settlement_id}`,
          r.settlement_id,
          r.order_id,
          r.utr_number,
          r.payment_rail,
          r.card_network,
          r.entry_type,
          (r.gross_amount_paise / 100).toFixed(2),
          (r.refund_amount_paise / 100).toFixed(2),
          (r.mdr_fee_paise / 100).toFixed(2),
          (r.gst_on_mdr_paise / 100).toFixed(2),
          r.net_settled_paise < 0 ? (Math.abs(r.net_settled_paise) / 100).toFixed(2) : '0.00',
          r.net_settled_paise >= 0 ? (r.net_settled_paise / 100).toFixed(2) : '0.00',
          r.settlement_date,
          r.gateway_status,
          r.notes ?? '',
        ]
          .map(csvCell)
          .join(','),
      ),
    ].join('\n');
  }

  if (gateway === 'cashfree') {
    const header =
      'CF_PAYMENT_ID,CF_SETTLEMENT_ID,ORDER_ID,UTR_NO,PAYMENT_MODE,CARD_TYPE,EVENT_TYPE,ORDER_AMOUNT,REFUND_AMT,SERVICE_CHARGE,SERVICE_TAX,SETTLEMENT_AMT,SETTLEMENT_DATE,STATUS';
    return [
      header,
      ...rows.map((r) =>
        [
          r.settlement_id,
          r.payout_batch_id ?? `CFSETL_${r.utr_number || r.settlement_id}`,
          r.order_id,
          r.utr_number,
          r.payment_rail,
          r.card_network,
          r.entry_type,
          (r.gross_amount_paise / 100).toFixed(2),
          (r.refund_amount_paise / 100).toFixed(2),
          (r.mdr_fee_paise / 100).toFixed(2),
          (r.gst_on_mdr_paise / 100).toFixed(2),
          (r.net_settled_paise / 100).toFixed(2),
          r.settlement_date,
          r.gateway_status,
        ]
          .map(csvCell)
          .join(','),
      ),
    ].join('\n');
  }

  if (gateway === 'payu') {
    const header =
      'mihpayid,payu_settlement_id,txnid,bank_ref_num,mode,network,action_type,amount,refund_amt,merchant_service_fee,gst_amt,net_amount_debit_credit,settlement_date,status';
    return [
      header,
      ...rows.map((r) =>
        [
          r.settlement_id,
          r.payout_batch_id ?? `PAYUSETL_${r.utr_number || r.settlement_id}`,
          r.order_id,
          r.utr_number,
          r.payment_rail,
          r.card_network,
          r.entry_type,
          (r.gross_amount_paise / 100).toFixed(2),
          (r.refund_amount_paise / 100).toFixed(2),
          (r.mdr_fee_paise / 100).toFixed(2),
          (r.gst_on_mdr_paise / 100).toFixed(2),
          (r.net_settled_paise / 100).toFixed(2),
          r.settlement_date,
          r.gateway_status,
        ]
          .map(csvCell)
          .join(','),
      ),
    ].join('\n');
  }

  if (gateway === 'billdesk') {
    const header =
      'BD_TXN_ID,BD_BATCH_ID,CUSTOMER_REF_NO,UTR_NUMBER,INSTRUMENT,NETWORK,TXN_TYPE,GROSS_AMT,REFUND_AMT,TDR_AMT,GST_AMT,NET_PAYOUT,PAYOUT_DATE,STATUS';
    return [
      header,
      ...rows.map((r) =>
        [
          r.settlement_id,
          r.payout_batch_id ?? `BDBATCH_${r.utr_number || r.settlement_id}`,
          r.order_id,
          r.utr_number,
          r.payment_rail,
          r.card_network,
          r.entry_type,
          (r.gross_amount_paise / 100).toFixed(2),
          (r.refund_amount_paise / 100).toFixed(2),
          (r.mdr_fee_paise / 100).toFixed(2),
          (r.gst_on_mdr_paise / 100).toFixed(2),
          (r.net_settled_paise / 100).toFixed(2),
          r.settlement_date,
          r.gateway_status,
        ]
          .map(csvCell)
          .join(','),
      ),
    ].join('\n');
  }

  const header =
    'settlement_id,order_id,utr_number,gateway,payment_rail,card_network,entry_type,gross_amount_inr,refund_amount_inr,mdr_fee_inr,gst_on_mdr_inr,net_settled_inr,settlement_date,gateway_status';
  return [
    header,
    ...rows.map((r) =>
      [
        r.settlement_id,
        r.order_id,
        r.utr_number,
        r.gateway,
        r.payment_rail,
        r.card_network,
        r.entry_type,
        (r.gross_amount_paise / 100).toFixed(2),
        (r.refund_amount_paise / 100).toFixed(2),
        (r.mdr_fee_paise / 100).toFixed(2),
        (r.gst_on_mdr_paise / 100).toFixed(2),
        (r.net_settled_paise / 100).toFixed(2),
        r.settlement_date,
        r.gateway_status,
      ]
        .map(csvCell)
        .join(','),
    ),
  ].join('\n');
}

/**
 * Generates a realistic HDFC Bank Corporate CSV export WITH 7 preamble summary lines,
 * DD/MM/YYYY dates, and UTRs embedded inside Narration.
 */
export function generateRealisticHdfcBankCsv(): string {
  const demo = buildDemoThreeWayDataset();
  const preamble = [
    'HDFC BANK LIMITED - CORPORATE CURRENT ACCOUNT STATEMENT',
    'Account Holder : RECONOPS FINTECH INDIA PVT LTD',
    'Account Number : 50200048192011',
    'IFSC Code      : HDFC0000240',
    'Statement From : 27/12/2026 To 30/12/2026',
    'Currency       : INR',
    '------------------------------------------------------------',
    'Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance',
  ];
  let running = 50000000; // ₹5,00,000.00 opening
  const rows = demo.bankRows.map((b) => {
    running += b.credit_paise - b.debit_paise;
    const [yyyy, mm, dd] = b.value_date.split('-');
    const ddmmyyyy = `${dd}/${mm}/${yyyy}`;
    return [
      ddmmyyyy,
      b.narration,
      '0000000000000000',
      ddmmyyyy,
      b.debit_paise > 0 ? (b.debit_paise / 100).toFixed(2) : '',
      b.credit_paise > 0 ? (b.credit_paise / 100).toFixed(2) : '',
      (running / 100).toFixed(2),
    ]
      .map(csvCell)
      .join(',');
  });
  return [...preamble, ...rows, 'End of Statement'].join('\n');
}

/**
 * Generates a realistic SWIFT MT940 bank statement sample (Audit Item #23).
 */
export function generateSampleMt940(): string {
  const demo = buildDemoThreeWayDataset();
  const lines = [
    ':20:RECONOPS20261230',
    ':25:HDFC-CA-50200048192011',
    ':28C:00124/001',
    ':60F:C261227INR500000,00',
  ];
  for (const b of demo.bankRows) {
    const yymmdd = b.value_date.replace(/-/g, '').slice(2);
    const dc = b.credit_paise >= b.debit_paise ? 'C' : 'D';
    const amt = ((b.credit_paise || b.debit_paise) / 100).toFixed(2).replace('.', ',');
    lines.push(`:61:${yymmdd}${yymmdd.slice(2)}${dc}${amt}NTRF${b.utr_number}`);
    lines.push(`:86:${b.narration}`);
  }
  lines.push(':62F:C261230INR1200000,00');
  return lines.join('\n');
}
