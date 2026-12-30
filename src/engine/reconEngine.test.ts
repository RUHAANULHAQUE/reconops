import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateExpectedFeesPaise,
  DEFAULT_MDR_RULES,
  DEFAULT_POLICY_SETTINGS,
  resolveMdrBps,
  runThreeWayReconciliation,
} from './reconEngine.ts';
import { buildDemoThreeWayDataset } from './demoDataset.ts';
import { buildTallyXml, buildZohoBooksCsv, buildNetSuiteCsv, buildJiraPayloadJson } from '../utils/erpExporters.ts';

describe('ReconOps 3-Way Deterministic Integer-Paise Engine', () => {
  it('resolves tiered and network-specific effective-dated MDR accurately', () => {
    // RuPay Debit = 0%
    assert.equal(resolveMdrBps('Debit Card', 'rupay_debit', 1500000, '2026-12-28', DEFAULT_MDR_RULES), 0);
    // Visa/MC Debit <= ₹2,000 = 0.40% (40 bps); > ₹2,000 = 0.90% (90 bps)
    assert.equal(resolveMdrBps('Debit Card', 'visa_mc_domestic', 185000, '2026-12-28', DEFAULT_MDR_RULES), 40);
    assert.equal(resolveMdrBps('Debit Card', 'visa_mc_domestic', 500000, '2026-12-28', DEFAULT_MDR_RULES), 90);
    // Corporate Credit Card = 2.50% (250 bps), International = 3.20% (320 bps)
    assert.equal(resolveMdrBps('Credit Card', 'corporate', 8500000, '2026-12-28', DEFAULT_MDR_RULES), 250);
    assert.equal(resolveMdrBps('Credit Card', 'international', 4200000, '2026-12-28', DEFAULT_MDR_RULES), 320);
    // RuPay Credit <= ₹2,000 = 0%, > ₹2,000 = 1.75%
    assert.equal(resolveMdrBps('Credit Card', 'rupay_credit', 160000, '2026-12-28', DEFAULT_MDR_RULES), 0);
    assert.equal(resolveMdrBps('Credit Card', 'rupay_credit', 1950000, '2026-12-28', DEFAULT_MDR_RULES), 175);

    const fees = calculateExpectedFeesPaise(
      2400000,
      'Credit Card',
      'visa_mc_domestic',
      '2026-12-27T10:42:00+05:30',
      DEFAULT_MDR_RULES,
      1800,
    );
    assert.equal(fees.mdrPaise, 43200);
    assert.equal(fees.gstPaise, 7776);
  });

  it('detects all 2-way, 3-way bank, and adjustment exception types cleanly on demo dataset', () => {
    const demo = buildDemoThreeWayDataset();
    const res = runThreeWayReconciliation(
      demo.merchantRows,
      demo.gatewayRows,
      demo.bankRows,
      DEFAULT_MDR_RULES,
      DEFAULT_POLICY_SETTINGS,
      demo.cutoffIso,
    );

    assert.equal(res.matched.length, 30);
    assert.equal(res.summary.threeWayVerifiedCount, 30);
    assert.equal(res.adjustments.length, 5); // instant refund fee, reserve release, TDS 194O, chargeback debit, excessive reserve hold

    const byType = new Map(res.summary.byCategory.map((c) => [c.type, c.count]));
    assert.equal(byType.get('MISSING_IN_GATEWAY'), 2);
    assert.equal(byType.get('ORPHAN_IN_GATEWAY'), 1);
    assert.equal(byType.get('DUPLICATE_DEBIT'), 1);
    assert.equal(byType.get('AMOUNT_MISMATCH'), 1);
    assert.equal(byType.get('FEE_OR_GST_VARIANCE'), 2);
    assert.equal(byType.get('TIMING_CUTOFF_DELAY'), 1);
    assert.equal(byType.get('BANK_CREDIT_MISSING'), 2);
    assert.equal(byType.get('BANK_AMOUNT_MISMATCH'), 1);
    assert.equal(byType.get('UNMATCHED_BANK_CREDIT'), 1);
    assert.equal(byType.get('CHARGEBACK_DISPUTE'), 1);
    assert.equal(byType.get('RESERVE_OR_TDS_VARIANCE'), 1);
  });

  it('dynamically reclassifies MISSING_IN_GATEWAY to TIMING_CUTOFF_DELAY when SLA window expands to 48h', () => {
    const demo = buildDemoThreeWayDataset();
    const res48 = runThreeWayReconciliation(
      demo.merchantRows,
      demo.gatewayRows,
      demo.bankRows,
      DEFAULT_MDR_RULES,
      { ...DEFAULT_POLICY_SETTINGS, slaCutoffHours: 48 },
      demo.cutoffIso,
    );
    const byType = new Map(res48.summary.byCategory.map((c) => [c.type, c.count]));
    assert.equal(byType.get('MISSING_IN_GATEWAY'), 1);
    assert.equal(byType.get('TIMING_CUTOFF_DELAY'), 2);
  });

  it('generates balanced Tally XML, Zoho Books CSV, NetSuite CSV, and Jira JSON payloads', () => {
    const demo = buildDemoThreeWayDataset();
    const res = runThreeWayReconciliation(
      demo.merchantRows,
      demo.gatewayRows,
      demo.bankRows,
      DEFAULT_MDR_RULES,
      DEFAULT_POLICY_SETTINGS,
      demo.cutoffIso,
    );

    const tally = buildTallyXml(demo.batchCode, res.matched, res.adjustments);
    assert.ok(tally.includes('<ENVELOPE>'));
    assert.ok(tally.includes('Input CGST @ 9%'));
    assert.ok(tally.includes('Input SGST @ 9%'));

    const zoho = buildZohoBooksCsv(demo.batchCode, res.matched, res.adjustments);
    assert.ok(zoho.includes('Journal Date,Reference Number'));
    assert.ok(zoho.includes('TDS Receivable u/s 194O'));

    const ns = buildNetSuiteCsv(demo.batchCode, res.matched, res.adjustments);
    assert.ok(ns.includes('External ID,TranDate,Subsidiary'));

    const jira = JSON.parse(buildJiraPayloadJson(res.exceptions[0]));
    assert.equal(jira.fields.project.key, 'PAYOPS');
    assert.ok(jira.fields.summary.includes(res.exceptions[0].order_id));
  });
});
