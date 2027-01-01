import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGatewayJournalVoucher,
  COA,
  defaultGlMappingConfig,
  renderTallyPrimeXml,
  renderZohoBooksCsv,
} from './accounting';
import { addBusinessDays, createIndiaRbiCalendar, isBusinessDay, isWithinGraceWindow } from './calendar';
import { computeExpectedFees, defaultIndianFeeRules, selectBestFeeRule } from './fees';
import { bpsHalfUp, formatMoney, splitHalf } from './money';
import { validateReadonlySql } from './olap';
import { ReconOpsWorkspace } from './workspace';

test('BigInt money math handles exact half-up bps, odd GST 50/50 split, and INR formatting', () => {
  assert.equal(bpsHalfUp(1_000_000n, 295), 29_500n);
  const [cgst, sgst] = splitHalf(361n);
  assert.equal(cgst, 180n);
  assert.equal(sgst, 181n);
  assert.equal(cgst + sgst, 361n);
  assert.equal(formatMoney(150_000n, 'INR'), '₹1,500.00');
  assert.equal(formatMoney(12_345_678n, 'INR'), '₹1,23,456.78');
});

test('India RBI calendar skips 2nd & 4th Saturdays, Sundays, and holidays', () => {
  const cal = createIndiaRbiCalendar();
  assert.equal(isBusinessDay(cal, '2026-03-07'), true); // 1st Sat
  assert.equal(isBusinessDay(cal, '2026-03-14'), false); // 2nd Sat
  assert.equal(isBusinessDay(cal, '2026-03-15'), false); // Sun
  assert.equal(isBusinessDay(cal, '2026-03-28'), false); // 4th Sat
  assert.equal(addBusinessDays(cal, '2026-03-13', 1), '2026-03-16');
  assert.equal(isWithinGraceWindow(cal, 'razorpay', 'UPI', '2026-03-13', '2026-03-16'), true);
  assert.equal(isWithinGraceWindow(cal, 'razorpay', 'UPI', '2026-03-13', '2026-03-17'), false);
});

test('Fee rule specificity picks Amex 2.95% over generic Credit Card 2.00%', () => {
  const rules = defaultIndianFeeRules();
  const rule = selectBestFeeRule(rules, 'razorpay', 'CREDIT_CARD', 'AMEX', 'INR', '2026-06-15');
  assert.ok(rule);
  assert.equal(rule.name, 'Amex Credit Card 2.95%');
  const b = computeExpectedFees(rule, 1_000_000n);
  assert.equal(b.baseMdrMinor, 29_500n);
  assert.equal(b.gstTaxMinor, 5_310n);
  assert.equal(b.expectedNetMinor, 965_190n);
});

test('ReconOpsWorkspace matches Rust demo-admin headless checks end-to-end', () => {
  const ws = new ReconOpsWorkspace();

  // 1. Cross-gateway P0 DuplicateDebit + FeeOvercharge + Pass-3 SuggestedMatch
  assert.equal(ws.switchAttempts.length, 2);
  assert.ok(ws.reconOutput.exceptions.some((e) => e.exceptionType === 'DUPLICATE_DEBIT' && e.severity === 'P0_CRITICAL'));
  assert.ok(ws.reconOutput.exceptions.some((e) => e.exceptionType === 'FEE_OVERCHARGE'));
  assert.equal(ws.reconOutput.suggestedMatches.length, 1);

  // 2. All 6 gateway ERP vouchers balance to exact paisa & PayU uses 2190 Negative-Balance Carry-Forward
  assert.equal(ws.erpVouchers.length, 6);
  assert.ok(ws.erpVouchers.every((v) => v.isBalanced));
  const payu = ws.erpVouchers.find((v) => v.gateway === 'payu');
  assert.ok(payu);
  assert.ok(payu.lines.some((l) => l.accountCode === COA.PG_NEGATIVE_CARRY_FORWARD));
  assert.ok(renderTallyPrimeXml(payu).includes('<ENVELOPE>'));
  assert.ok(renderZohoBooksCsv(payu).includes('Journal Date'));

  // 3. Upstream Category Blocker restricts Engineer to Razorpay + PhonePe & masks UTR
  const adminPrev = ws.getBlockerPreview('admin');
  const engPrev = ws.getBlockerPreview('engineer');
  assert.equal(adminPrev.visibleRows.length, 9);
  assert.equal(engPrev.visibleRows.length, 4);
  assert.ok(engPrev.visibleRows.every((r) => r.gateway === 'razorpay' || r.gateway === 'phonepe'));
  assert.ok(engPrev.visibleRows[0].utr_number?.startsWith('****'));

  // 4. SQL guard rejects DDL, multi-statement, read_parquet, and unregistered tables
  assert.equal(validateReadonlySql('DROP TABLE pg_settlements').ok, false);
  assert.equal(validateReadonlySql("SELECT * FROM read_parquet('/etc/passwd')").ok, false);
  assert.equal(validateReadonlySql('SELECT * FROM encrypted_scripts').ok, false);
  assert.equal(validateReadonlySql('SELECT 1 FROM orders; DROP TABLE orders').ok, false);
  assert.equal(validateReadonlySql('SELECT gateway, net_minor FROM pg_settlements').ok, true);

  // 5. Maker-Checker 4-eyes enforcement & live quota refill
  const pendingReq = ws.makerCheckerQueue[0];
  assert.throws(() => ws.decideGovernanceRequest(pendingReq.requestId, true, 'eng_priya_payments', 'self-approve'));
  ws.decideGovernanceRequest(pendingReq.requestId, true, 'admin_checker', 'Approved in test');
  assert.equal(ws.apiKeys[1].requestsLimit, 600);

  // 6. Audit chain & Ed25519 Merkle checkpoint verify valid
  const auditVer = ws.verifyAudit();
  assert.equal(auditVer.chainValid, true);
  assert.equal(auditVer.verifiedCheckpoints, 1);

  // 7. Unbalanced ERP journal fails closed
  assert.throws(() =>
    buildGatewayJournalVoucher(
      ws.orgId,
      'payu',
      '2026-06-15',
      [
        {
          id: 'bad-1',
          orgId: ws.orgId,
          gateway: 'payu',
          orderId: 'ORD-BAD',
          pgPaymentId: null,
          pgSettlementId: null,
          rrn: null,
          utrNumber: 'UTR999999',
          entryKind: 'PAYMENT',
          paymentRail: 'CREDIT_CARD',
          cardNetwork: null,
          currency: 'INR',
          grossMinor: 100_000n,
          feeMinor: 2_000n,
          taxMinor: 360n,
          tdsMinor: 0n,
          netMinor: 92_640n, // ₹50 off!
          settledDate: '2026-06-15',
          isCarryForwardNegative: false,
        },
      ],
      defaultGlMappingConfig(),
    ),
  );
});
