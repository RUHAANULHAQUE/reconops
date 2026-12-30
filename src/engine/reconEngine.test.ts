import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateExpectedFeesPaise,
  countIndianBusinessDaysBetween,
  DEFAULT_MDR_RULES,
  DEFAULT_POLICY_SETTINGS,
  recomputeSummaryForExceptions,
  runThreeWayReconciliation,
} from './reconEngine.ts';
import {
  buildDemoThreeWayDataset,
  generateRealisticHdfcBankCsv,
  generateSampleMt940,
} from './demoDataset.ts';
import {
  extractUtrFromNarration,
  normalizeEntryType,
  normalizeIndianDate,
  normalizePaymentRail,
  parseAccountingInr,
  parseBankStatementCsv,
  parseCamt053BankStatement,
  parseMt940BankStatement,
} from '../utils/csvParser.ts';
import {
  buildBalancedJournalLines,
  buildTallyXml,
  DEFAULT_ERP_CONFIG,
  detectGstTaxRegime,
  sanitizeCsvCell,
} from '../utils/erpExporters.ts';
import { parseCommandLine } from '../terminal/commandParser.ts';
import { evaluateUserAccessPolicy } from '../middleware/auth.ts';
import {
  chunkArray,
  computeAuditHash,
  evaluateStatusTransitionPolicy,
  verifyAuditHashChain,
} from '../db/repository.ts';
import type {
  BankStatementRecord,
  GatewaySettlementRecord,
  MdrRuleTier,
  MerchantOrderRecord,
} from '../types/recon.ts';

test('Audit #1: Friday -> Monday NEFT settlement falls in rolling T+N grace window, not P0 BANK_CREDIT_MISSING', () => {
  // 2026-12-25 (Fri) -> 2026-12-28 (Mon) = 1 business day (within 2-day grace window)
  assert.equal(countIndianBusinessDaysBetween('2026-12-25', '2026-12-28'), 1);

  const m: MerchantOrderRecord = {
    order_id: 'ORD-FRI-01',
    merchant_txn_id: 'MTX-FRI-01',
    gateway: 'razorpay',
    payment_rail: 'UPI',
    card_network: 'standard',
    gross_amount_paise: 100000,
    refund_amount_paise: 0,
    expected_net_paise: 100000,
    txn_timestamp: '2026-12-25T16:00:00+05:30',
    order_status: 'CAPTURED',
  };
  const g: GatewaySettlementRecord = {
    settlement_id: 'STL-FRI-01',
    order_id: 'ORD-FRI-01',
    utr_number: 'HDFCR52026122599999',
    gateway: 'razorpay',
    payment_rail: 'UPI',
    card_network: 'standard',
    entry_type: 'SALE',
    gross_amount_paise: 100000,
    refund_amount_paise: 0,
    mdr_fee_paise: 0,
    gst_on_mdr_paise: 0,
    tds_paise: 0,
    reserve_paise: 0,
    adjustment_paise: 0,
    net_settled_paise: 100000,
    settlement_date: '2026-12-25',
    gateway_status: 'SETTLED',
  };

  const mondayResult = runThreeWayReconciliation(
    [m],
    [g],
    [],
    DEFAULT_MDR_RULES,
    DEFAULT_POLICY_SETTINGS,
    '2026-12-28T09:00:00+05:30',
  );
  assert.equal(mondayResult.exceptions.length, 1, 'Should record non-exposure TIMING_CUTOFF_DELAY during weekend grace window');
  assert.equal(mondayResult.exceptions[0].exception_type, 'TIMING_CUTOFF_DELAY');
  assert.equal(mondayResult.exceptions[0].exposure_side, 'TIMING_ONLY');
  assert.equal(mondayResult.exceptions[0].exposure_paise, 0);
  assert.equal(mondayResult.summary.rollingPendingBankCount, 1);
  assert.equal(mondayResult.orderClearingUpdates[0]?.clearingStatus, 'GATEWAY_SETTLED_PENDING_BANK');

  // By Wednesday (2026-12-30 = 3 business days > 2-day grace), missing bank credit MUST escalate to P0 BANK_CREDIT_MISSING
  const wednesdayResult = runThreeWayReconciliation(
    [m],
    [g],
    [],
    DEFAULT_MDR_RULES,
    DEFAULT_POLICY_SETTINGS,
    '2026-12-30T14:00:00+05:30',
  );
  assert.equal(wednesdayResult.exceptions.length, 1);
  assert.equal(wednesdayResult.exceptions[0].exception_type, 'BANK_CREDIT_MISSING');
  assert.equal(wednesdayResult.exceptions[0].sla_severity, 'P0');
});

test('Audit #3: chunkArray splits bulk inserts into <= 500-row chunks preventing 65,535 PG bind-parameter crash', () => {
  const big = Array.from({ length: 3501 }, (_, i) => i);
  const chunks = chunkArray(big, 500);
  assert.equal(chunks.length, 8);
  assert.equal(chunks[0].length, 500);
  assert.equal(chunks[7].length, 1);
});

test('Audit #5: Split asynchronous REFUND row reconciles cleanly without false P0 DUPLICATE_DEBIT', () => {
  assert.equal(normalizeEntryType('refund'), 'REFUND');
  assert.equal(normalizeEntryType('CREDIT_NOTE'), 'REFUND');

  const m: MerchantOrderRecord = {
    order_id: 'ORD-REF-01',
    merchant_txn_id: 'MTX-REF-01',
    gateway: 'razorpay',
    payment_rail: 'UPI',
    card_network: 'standard',
    gross_amount_paise: 500000,
    refund_amount_paise: 200000,
    expected_net_paise: 300000,
    txn_timestamp: '2026-12-27T11:00:00+05:30',
    order_status: 'CAPTURED',
  };
  const gSale: GatewaySettlementRecord = {
    settlement_id: 'STL-REF-SALE',
    order_id: 'ORD-REF-01',
    utr_number: 'HDFCR52026122800001',
    gateway: 'razorpay',
    payment_rail: 'UPI',
    card_network: 'standard',
    entry_type: 'SALE',
    gross_amount_paise: 500000,
    refund_amount_paise: 0,
    mdr_fee_paise: 0,
    gst_on_mdr_paise: 0,
    tds_paise: 0,
    reserve_paise: 0,
    adjustment_paise: 0,
    net_settled_paise: 500000,
    settlement_date: '2026-12-28',
    gateway_status: 'SETTLED',
  };
  const gRefund: GatewaySettlementRecord = {
    settlement_id: 'STL-REF-NOTE',
    order_id: 'ORD-REF-01',
    utr_number: 'HDFCR52026122900002',
    gateway: 'razorpay',
    payment_rail: 'UPI',
    card_network: 'standard',
    entry_type: 'REFUND',
    gross_amount_paise: 0,
    refund_amount_paise: 200000,
    mdr_fee_paise: 0,
    gst_on_mdr_paise: 0,
    tds_paise: 0,
    reserve_paise: 0,
    adjustment_paise: 0,
    net_settled_paise: -200000,
    settlement_date: '2026-12-29',
    gateway_status: 'REFUNDED',
  };
  const banks: BankStatementRecord[] = [
    {
      bank_txn_id: 'BNK-1',
      value_date: '2026-12-28',
      utr_number: 'HDFCR52026122800001',
      credit_paise: 500000,
      debit_paise: 0,
      narration: 'NEFT SALE',
      bank_account: 'HDFC',
    },
    {
      bank_txn_id: 'BNK-2',
      value_date: '2026-12-29',
      utr_number: 'HDFCR52026122900002',
      credit_paise: 0,
      debit_paise: 200000,
      narration: 'REFUND DEBIT',
      bank_account: 'HDFC',
    },
  ];

  const res = runThreeWayReconciliation(
    [m],
    [gSale, gRefund],
    banks,
    DEFAULT_MDR_RULES,
    DEFAULT_POLICY_SETTINGS,
    '2026-12-30T09:00:00+05:30',
  );
  assert.equal(res.exceptions.length, 0, 'Async refund must not trigger DUPLICATE_DEBIT');
  assert.equal(res.matched.length, 1);
  assert.equal(res.matched[0].refund_amount_paise, 200000);
});

test('Audit #7: FAILED/CANCELLED orders excluded from revenue, UNCAPTURED_SETTLED & DUPLICATE_MERCHANT_ORDER caught', () => {
  const failedUnsettled: MerchantOrderRecord = {
    order_id: 'ORD-FAIL-1',
    merchant_txn_id: 'MTX-F1',
    gateway: 'razorpay',
    payment_rail: 'UPI',
    card_network: 'standard',
    gross_amount_paise: 99000,
    refund_amount_paise: 0,
    expected_net_paise: 99000,
    txn_timestamp: '2026-12-27T10:00:00+05:30',
    order_status: 'FAILED',
  };
  const failedSettled: MerchantOrderRecord = {
    ...failedUnsettled,
    order_id: 'ORD-FAIL-SETTLED',
    merchant_txn_id: 'MTX-F2',
  };
  const dupOrder: MerchantOrderRecord = {
    ...failedUnsettled,
    order_id: 'ORD-DUP-M',
    merchant_txn_id: 'MTX-D1',
    order_status: 'CAPTURED',
  };
  const gUncaptured: GatewaySettlementRecord = {
    settlement_id: 'STL-UNCAP',
    order_id: 'ORD-FAIL-SETTLED',
    utr_number: 'HDFCR52026122877777',
    gateway: 'razorpay',
    payment_rail: 'UPI',
    card_network: 'standard',
    entry_type: 'SALE',
    gross_amount_paise: 99000,
    refund_amount_paise: 0,
    mdr_fee_paise: 0,
    gst_on_mdr_paise: 0,
    tds_paise: 0,
    reserve_paise: 0,
    adjustment_paise: 0,
    net_settled_paise: 99000,
    settlement_date: '2026-12-28',
    gateway_status: 'SETTLED',
  };

  const res = runThreeWayReconciliation(
    [failedUnsettled, failedSettled, dupOrder, { ...dupOrder, merchant_txn_id: 'MTX-D2' }],
    [gUncaptured],
    [],
    DEFAULT_MDR_RULES,
    DEFAULT_POLICY_SETTINGS,
    '2026-12-30T09:00:00+05:30',
  );

  assert.equal(res.summary.nonCapturedExcludedCount, 2);
  assert.ok(res.exceptions.some((e) => e.order_id === 'ORD-FAIL-SETTLED' && e.exception_type === 'UNCAPTURED_SETTLED'));
  assert.ok(!res.exceptions.some((e) => e.order_id === 'ORD-FAIL-1'), 'Unsettled FAILED order must not be flagged MISSING_IN_GATEWAY');
  assert.ok(res.exceptions.some((e) => e.order_id === 'ORD-DUP-M' && e.exception_type === 'DUPLICATE_MERCHANT_ORDER'));
});

test('Audit #8: Blank UTR never matches blank bank UTR & batched UTR short-credit quarantines ALL orders without double-counting', () => {
  const mkOrder = (id: string): MerchantOrderRecord => ({
    order_id: id,
    merchant_txn_id: `MTX-${id}`,
    gateway: 'razorpay',
    payment_rail: 'UPI',
    card_network: 'standard',
    gross_amount_paise: 100000,
    refund_amount_paise: 0,
    expected_net_paise: 100000,
    txn_timestamp: '2026-12-25T10:00:00+05:30',
    order_status: 'CAPTURED',
  });
  const mkGw = (id: string, utr: string): GatewaySettlementRecord => ({
    settlement_id: `STL-${id}`,
    order_id: id,
    utr_number: utr,
    gateway: 'razorpay',
    payment_rail: 'UPI',
    card_network: 'standard',
    entry_type: 'SALE',
    gross_amount_paise: 100000,
    refund_amount_paise: 0,
    mdr_fee_paise: 0,
    gst_on_mdr_paise: 0,
    tds_paise: 0,
    reserve_paise: 0,
    adjustment_paise: 0,
    net_settled_paise: 100000,
    settlement_date: '2026-12-25',
    gateway_status: 'SETTLED',
  });

  // 3 orders in one short-credited UTR + 1 order with blank UTR
  const res = runThreeWayReconciliation(
    [mkOrder('B1'), mkOrder('B2'), mkOrder('B3'), mkOrder('BLANK-1')],
    [
      mkGw('B1', 'HDFCR520261225SHORT'),
      mkGw('B2', 'HDFCR520261225SHORT'),
      mkGw('B3', 'HDFCR520261225SHORT'),
      mkGw('BLANK-1', ''),
    ],
    [
      {
        bank_txn_id: 'BNK-SHORT',
        value_date: '2026-12-26',
        utr_number: 'HDFCR520261225SHORT',
        credit_paise: 250000, // ₹500 short of ₹3,000!
        debit_paise: 0,
        narration: 'SHORT CREDIT',
        bank_account: 'HDFC',
      },
      {
        bank_txn_id: 'BNK-BLANK',
        value_date: '2026-12-26',
        utr_number: '',
        credit_paise: 100000,
        debit_paise: 0,
        narration: 'BLANK UTR ROW',
        bank_account: 'HDFC',
      },
    ],
    DEFAULT_MDR_RULES,
    DEFAULT_POLICY_SETTINGS,
    '2026-12-30T09:00:00+05:30',
  );

  // Zero orders from the short-credited UTR may leak into matched_ledger!
  assert.equal(res.matched.length, 0);
  const shortExcs = res.exceptions.filter((e) => e.exception_type === 'BANK_AMOUNT_MISMATCH');
  assert.equal(shortExcs.length, 3, 'All 3 orders in short-credited UTR must be quarantined');
  const totalShortExposure = shortExcs.reduce((s, e) => s + e.exposure_paise, 0);
  assert.equal(totalShortExposure, 50000, '₹500 short-credit variance must be counted ONCE, not 3x');
  assert.ok(
    res.exceptions.some((e) => e.order_id === 'BLANK-1' && e.exception_type === 'BANK_CREDIT_MISSING'),
    'Blank UTR must fail closed as BANK_CREDIT_MISSING',
  );
});

test('Audit #9: MDR supports 2024-01-01 dates, gateway overrides, flat/max_flat_bps, and CUSTOMER feeBearer', () => {
  // Historical 2025 order matches default rules seeded from 2024-01-01
  const hist = calculateExpectedFeesPaise(
    1000000,
    'Credit Card',
    'visa_mc_domestic',
    '2025-06-15T10:00:00+05:30',
    DEFAULT_MDR_RULES,
    1800,
    'razorpay',
  );
  assert.equal(hist.mdrBps, 180);

  const customRules: MdrRuleTier[] = [
    ...DEFAULT_MDR_RULES,
    {
      id: 99,
      gateway: 'cashfree',
      rail: 'NetBanking',
      cardNetwork: 'standard',
      minAmountPaise: 0,
      maxAmountPaise: null,
      mdrBps: 150,
      flatFeePaise: 1500, // ₹15 flat floor
      feeMode: 'max_flat_bps',
      feeBearer: 'MERCHANT',
      effectiveFrom: '2024-01-01',
      effectiveTo: null,
      isActive: true,
    },
    {
      id: 100,
      gateway: 'payu',
      rail: 'Credit Card',
      cardNetwork: 'corporate',
      minAmountPaise: 0,
      maxAmountPaise: null,
      mdrBps: 250,
      flatFeePaise: 0,
      feeMode: 'bps',
      feeBearer: 'CUSTOMER',
      effectiveFrom: '2024-01-01',
      effectiveTo: null,
      isActive: true,
    },
  ];

  // Small NetBanking ₹500: 1.5% = ₹7.50, flat floor = ₹15.00 -> max_flat_bps picks ₹15.00 (1500 paise)
  const nbSmall = calculateExpectedFeesPaise(
    50000,
    'NetBanking',
    'standard',
    '2026-12-27',
    customRules,
    1800,
    'cashfree',
  );
  assert.equal(nbSmall.mdrPaise, 1500);

  // Customer-borne surcharge -> merchant MDR = 0
  const surcharge = calculateExpectedFeesPaise(
    500000,
    'Credit Card',
    'corporate',
    '2026-12-27',
    customRules,
    1800,
    'payu',
  );
  assert.equal(surcharge.mdrPaise, 0);
  assert.equal(surcharge.gstPaise, 0);
});

test('Audit #10 & #11: GSTIN IGST vs CGST/SGST auto-detection, balanced zero-sum ERP vouchers, and 0.10% TDS 194-O', () => {
  assert.equal(DEFAULT_POLICY_SETTINGS.tdsRateBps, 10, 'Statutory Section 194-O TDS must be 0.10% (10 bps)');

  // Maharashtra (27) vs Karnataka (29 Razorpay) -> Inter-state IGST 18%
  assert.equal(
    detectGstTaxRegime(DEFAULT_ERP_CONFIG.merchantGstin, DEFAULT_ERP_CONFIG.gatewayGstins.razorpay),
    'INTER_STATE_IGST',
  );
  // Maharashtra (27) vs Maharashtra (27 BillDesk) -> Intra-state CGST 9% + SGST 9%
  assert.equal(
    detectGstTaxRegime(DEFAULT_ERP_CONFIG.merchantGstin, DEFAULT_ERP_CONFIG.gatewayGstins.billdesk),
    'INTRA_STATE_CGST_SGST',
  );

  const demo = buildDemoThreeWayDataset();
  const recon = runThreeWayReconciliation(
    demo.merchantRows,
    demo.gatewayRows,
    demo.bankRows,
    DEFAULT_MDR_RULES,
    DEFAULT_POLICY_SETTINGS,
    demo.cutoffIso,
  );
  const voucher = buildBalancedJournalLines(demo.batchCode, recon.matched, recon.adjustments, DEFAULT_ERP_CONFIG);
  assert.equal(voucher.isBalanced, true, 'Double-entry ERP journal MUST balance to the exact paise');
  assert.equal(voucher.totalDebitPaise, voucher.totalCreditPaise);

  const xml = buildTallyXml(demo.batchCode, recon.matched, recon.adjustments, DEFAULT_ERP_CONFIG);
  assert.ok(xml.includes('Input IGST @ 18%'), 'Tally XML must include IGST for inter-state gateways');
  assert.ok(xml.includes('Input CGST @ 9%'), 'Tally XML must include CGST/SGST for intra-state BillDesk');
});

test('Audit #13: Signed exposure separates Receivable At-Risk vs Unallocated Cash Liability & recomputes live', () => {
  const demo = buildDemoThreeWayDataset();
  const recon = runThreeWayReconciliation(
    demo.merchantRows,
    demo.gatewayRows,
    demo.bankRows,
    DEFAULT_MDR_RULES,
    DEFAULT_POLICY_SETTINGS,
    demo.cutoffIso,
  );
  assert.ok(recon.summary.receivableAtRiskPaise > 0);
  assert.ok(recon.summary.unallocatedCashLiabilityPaise > 0);

  const firstOpen = recon.exceptions.find((e) => e.exposure_side === 'RECEIVABLE_AT_RISK')!;
  const afterResolve = recon.exceptions.map((e) =>
    e.id === firstOpen.id ? { ...e, workflow_status: 'Resolved' as const } : e,
  );
  const updatedSummary = recomputeSummaryForExceptions(recon.summary, afterResolve);
  assert.equal(updatedSummary.openExceptionsCount, recon.summary.openExceptionsCount - 1);
  assert.equal(
    updatedSummary.receivableAtRiskPaise,
    recon.summary.receivableAtRiskPaise - firstOpen.exposure_paise,
  );
});

test('Audit #14: RBAC access policy blocks random Gmail, allows domain & invite allowlist, env-only bootstrap admin', () => {
  assert.equal(
    evaluateUserAccessPolicy({
      email: 'stranger@gmail.com',
      allowedDomains: ['acme-fintech.in'],
      bootstrapAdminEmail: 'cfo@acme-fintech.in',
    }).allowed,
    false,
  );

  const domainUser = evaluateUserAccessPolicy({
    email: 'ops@acme-fintech.in',
    allowedDomains: ['acme-fintech.in'],
    bootstrapAdminEmail: 'cfo@acme-fintech.in',
  });
  assert.equal(domainUser.allowed, true);
  if (domainUser.allowed) assert.equal(domainUser.role, 'analyst');

  const invitedMgr = evaluateUserAccessPolicy({
    email: 'contractor@external.com',
    invitedRole: 'finance_manager',
    allowedDomains: ['acme-fintech.in'],
  });
  assert.equal(invitedMgr.allowed, true);
  if (invitedMgr.allowed) assert.equal(invitedMgr.role, 'finance_manager');
});

test('Audit #15: Maker-Checker closes all 3 status-transition bypasses', () => {
  // 1) Locked while Pending Approval
  const locked = evaluateStatusTransitionPolicy({
    currentStatus: 'Pending Approval',
    targetStatus: 'Investigating',
    slaSeverity: 'P1',
    exposurePaise: 100000,
    writeoffThresholdPaise: 500000,
    hasVerifiedBankUtrProof: false,
  });
  assert.equal(locked.action, 'DENY');

  // 2) Direct P0 resolution without Bank UTR proof requires Checker approval
  const highRiskNoProof = evaluateStatusTransitionPolicy({
    currentStatus: 'Open',
    targetStatus: 'Resolved',
    slaSeverity: 'P0',
    exposurePaise: 250000,
    writeoffThresholdPaise: 500000,
    note: 'Checked manually',
    hasVerifiedBankUtrProof: false,
  });
  assert.equal(highRiskNoProof.action, 'REQUIRE_CHECKER_APPROVAL');

  // 3) High-value resolution WITH verified Bank UTR proof is allowed
  const highRiskWithProof = evaluateStatusTransitionPolicy({
    currentStatus: 'Open',
    targetStatus: 'Resolved',
    slaSeverity: 'P0',
    exposurePaise: 900000,
    writeoffThresholdPaise: 500000,
    note: 'Settled under verified bank UTR',
    hasVerifiedBankUtrProof: true,
  });
  assert.equal(highRiskWithProof.action, 'ALLOW');
});

test('Audit #18: SHA-256 audit hash chain verifies intact chain and detects tampering', () => {
  const e1Payload = {
    prevHash: 'GENESIS',
    batchId: 1,
    actorUid: 'u1',
    actorEmail: 'cfo@co.in',
    actorRole: 'admin',
    action: 'BATCH_RECONCILED',
    target: 'B1',
    details: 'ok',
  };
  const h1 = computeAuditHash(e1Payload);
  const e2Payload = {
    prevHash: h1,
    batchId: 1,
    actorUid: 'u1',
    actorEmail: 'cfo@co.in',
    actorRole: 'admin',
    action: 'WRITEOFF_APPROVED',
    target: 'ORD-1',
    details: 'approved 5000',
  };
  const h2 = computeAuditHash(e2Payload);

  const ok = verifyAuditHashChain([
    { id: 1, ...e1Payload, entryHash: h1 },
    { id: 2, ...e2Payload, entryHash: h2 },
  ]);
  assert.equal(ok.valid, true);

  const tampered = verifyAuditHashChain([
    { id: 1, ...e1Payload, entryHash: h1 },
    { id: 2, ...e2Payload, details: 'approved 5000000', entryHash: h2 },
  ]);
  assert.equal(tampered.valid, false);
  assert.equal(tampered.brokenAtId, 2);
});

test('Audit #21 & #23: Real HDFC Bank CSV preamble + Narration UTR + DD/MM/YYYY + MT940 + CAMT.053 + CSV injection guard', () => {
  assert.equal(normalizeIndianDate('28/12/2026', false), '2026-12-28');
  assert.equal(normalizeIndianDate('28-Dec-2026', false), '2026-12-28');
  assert.equal(parseAccountingInr('(1,250.50)'), -125050);
  assert.equal(extractUtrFromNarration('NEFT CR-HDFCR52026122810001-RAZORPAY'), 'HDFCR52026122810001');
  assert.equal(normalizePaymentRail('CRYPTO_WEIRD'), 'UNKNOWN');
  assert.equal(sanitizeCsvCell('=HYPERLINK("http://evil.com")'), `"'=HYPERLINK(""http://evil.com"")"`);

  const hdfc = parseBankStatementCsv(generateRealisticHdfcBankCsv());
  assert.ok((hdfc.preambleLinesSkipped ?? 0) >= 6, 'Must skip HDFC preamble lines');
  assert.ok(hdfc.rows.length >= 10, 'Must parse all HDFC transactions');
  assert.equal(hdfc.errors.length, 0);

  const mt = parseMt940BankStatement(generateSampleMt940());
  assert.ok(mt.rows.length >= 10);
  assert.equal(mt.rows[0].source_format, 'mt940');

  const camtXml = `<?xml version="1.0"?><Document><BkToCstmrStmt><Stmt><Acct><Id><IBAN>IN50200048192011</IBAN></Id></Acct><Ntry><Amt Ccy="INR">125000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><ValDt><Dt>2026-12-28</Dt></ValDt><AcctSvcrRef>HDFCR52026122810001</AcctSvcrRef><NtryDtls><TxDtls><RmtInf><Ustrd>RAZORPAY SETTLEMENT HDFCR52026122810001</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry></Stmt></BkToCstmrStmt></Document>`;
  const camt = parseCamt053BankStatement(camtXml);
  assert.equal(camt.rows.length, 1);
  assert.equal(camt.rows[0].utr_number, 'HDFCR52026122810001');
  assert.equal(camt.rows[0].credit_paise, 12500000);
});

test('Audit #22: CLI boolean-flag parser never swallows positional arguments', () => {
  const p1 = parseCommandLine('export --stdout tally');
  assert.equal(p1.cmd, 'export');
  assert.equal(p1.flags.stdout, true);
  assert.deepEqual(p1.args, ['tally']);

  const p2 = parseCommandLine('sla --watch --page 2');
  assert.equal(p2.flags.watch, true);
  assert.equal(p2.flags.page, '2');
});
