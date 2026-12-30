import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RECON_RULES } from '../types/recon';
import {
  calculateExpectedFeesPaise,
  runDeterministicReconciliation,
} from './reconEngine';
import { generateRealisticDemoDataset } from './demoDataset';

test('integer paise MDR and 18% GST calculation has zero floating-point drift', () => {
  // Credit Card 1.80% MDR on ₹75,000.00 -> MDR ₹1,350.00, GST ₹243.00, Net ₹73,407.00
  const cc = calculateExpectedFeesPaise(7_500_000, 0, 'Credit Card', DEFAULT_RECON_RULES);
  assert.equal(cc.expectedMdrPaise, 135_000);
  assert.equal(cc.expectedGstPaise, 24_300);
  assert.equal(cc.expectedNetPaise, 7_340_700);

  // Debit Card 0.90% MDR on ₹48,000.00 -> MDR ₹432.00, GST ₹77.76, Net ₹47,490.24
  const dc = calculateExpectedFeesPaise(4_800_000, 0, 'Debit Card', DEFAULT_RECON_RULES);
  assert.equal(dc.expectedMdrPaise, 43_200);
  assert.equal(dc.expectedGstPaise, 7_776);
  assert.equal(dc.expectedNetPaise, 4_749_024);

  // UPI 0.00% MDR -> zero fee and zero GST
  const upi = calculateExpectedFeesPaise(1_999_00, 0, 'UPI', DEFAULT_RECON_RULES);
  assert.equal(upi.expectedMdrPaise, 0);
  assert.equal(upi.expectedGstPaise, 0);
  assert.equal(upi.expectedNetPaise, 199_900);
});

test('preloaded demo dataset classifies exact counts across all 6 exception types and 33 clean matches', () => {
  const demo = generateRealisticDemoDataset();
  const result = runDeterministicReconciliation(
    demo.merchantRows,
    demo.gatewayRows,
    DEFAULT_RECON_RULES,
    demo.referenceTimestamp
  );

  assert.equal(result.summary.matchedCount, 33);
  assert.equal(result.summary.totalExceptionsCount, 15);

  const countByCat = new Map(
    result.categoryBreakdown.map((c) => [c.category, c.count])
  );
  assert.equal(countByCat.get('MISSING_IN_GATEWAY'), 3);
  assert.equal(countByCat.get('ORPHAN_IN_GATEWAY'), 2);
  assert.equal(countByCat.get('DUPLICATE_DEBIT'), 2);
  assert.equal(countByCat.get('AMOUNT_MISMATCH'), 3);
  assert.equal(countByCat.get('FEE_OR_GST_VARIANCE'), 3);
  assert.equal(countByCat.get('TIMING_CUTOFF_DELAY'), 2);

  // TIMING_CUTOFF_DELAY must have 0 financial exposure (timing monitor only)
  const timingSummary = result.categoryBreakdown.find(
    (c) => c.category === 'TIMING_CUTOFF_DELAY'
  );
  assert.ok(timingSummary);
  assert.equal(timingSummary.exposurePaise, 0);
  assert.ok(timingSummary.pendingPaise > 0);
});

test('updating SLA cutoff rule from 24h to 48h dynamically reclassifies 37.8h aging order', () => {
  const demo = generateRealisticDemoDataset();
  const rules48h = { ...DEFAULT_RECON_RULES, slaCutoffHours: 48 };
  const result = runDeterministicReconciliation(
    demo.merchantRows,
    demo.gatewayRows,
    rules48h,
    demo.referenceTimestamp
  );

  const countByCat = new Map(
    result.categoryBreakdown.map((c) => [c.category, c.count])
  );
  assert.equal(countByCat.get('MISSING_IN_GATEWAY'), 2);
  assert.equal(countByCat.get('TIMING_CUTOFF_DELAY'), 3);
});

test('changing Credit Card MDR rate triggers fee variances deterministically', () => {
  const demo = generateRealisticDemoDataset();
  const alteredRules = {
    ...DEFAULT_RECON_RULES,
    mdrRatesPct: {
      ...DEFAULT_RECON_RULES.mdrRatesPct,
      'Credit Card': 2.0,
    },
  };
  const result = runDeterministicReconciliation(
    demo.merchantRows,
    demo.gatewayRows,
    alteredRules,
    demo.referenceTimestamp
  );

  // Previously clean Credit Card orders (9 rows) now show FEE_OR_GST_VARIANCE
  assert.equal(result.summary.matchedCount, 24);
  const feeCount =
    result.categoryBreakdown.find((c) => c.category === 'FEE_OR_GST_VARIANCE')?.count ?? 0;
  assert.equal(feeCount, 12);
});
