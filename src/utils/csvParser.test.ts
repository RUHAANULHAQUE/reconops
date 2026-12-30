import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectCsvSource,
  parseBankStatementCsv,
  parseGatewayCsv,
  parseMerchantCsv,
} from './csvParser.ts';
import { generateGatewayNativeCsv } from '../engine/demoDataset.ts';
import { autocompleteInput, parseCommandLine } from '../terminal/commandParser.ts';

describe('Multi-Gateway CSV Adapters & POSIX Command Parser', () => {
  it('auto-detects and parses native Razorpay, Cashfree, PayU, and BillDesk CSV schemas', () => {
    for (const gw of ['razorpay', 'cashfree', 'payu', 'billdesk'] as const) {
      const csv = generateGatewayNativeCsv(gw);
      const parsed = parseGatewayCsv(csv, gw);
      assert.ok(parsed.rows.length > 0, `expected rows for ${gw}`);
      assert.equal(parsed.errors.length, 0);
      const detected = detectCsvSource(parsed.headers);
      assert.equal(detected.sourceKind, 'gateway');
      assert.equal(detected.gateway, gw);
    }
  });

  it('parses bank statement CSV and merchant CSV into exact integer paise', () => {
    const bankCsv =
      'bank_txn_id,value_date,utr_number,credit_inr,debit_inr,narration,bank_account\nBNK-1,2026-12-29,HDFCR5202612290001,12345.67,0.00,"NEFT RAZORPAY",HDFC-CA-1';
    const bRes = parseBankStatementCsv(bankCsv);
    assert.equal(bRes.rows.length, 1);
    assert.equal(bRes.rows[0].credit_paise, 1234567);
    assert.equal(detectCsvSource(bRes.headers).sourceKind, 'bank');

    const merchCsv =
      'order_id,merchant_txn_id,gateway,payment_rail,card_network,gross_amount_inr,refund_amount_inr,expected_net_inr,txn_timestamp,order_status\nORD-1,MTX-1,razorpay,Credit Card,corporate,10000.00,0.00,9705.00,2026-12-28T10:00:00+05:30,CAPTURED';
    const mRes = parseMerchantCsv(merchCsv);
    assert.equal(mRes.rows.length, 1);
    assert.equal(mRes.rows[0].gross_amount_paise, 1000000);
    assert.equal(mRes.rows[0].card_network, 'corporate');
  });

  it('tokenizes quoted flags and autocompletes commands and order IDs', () => {
    const parsed = parseCommandLine(
      'writeoff request ORD-2612-9301 --note "Bank UTR missing after T+3 follow-up" --break-glass',
    );
    assert.equal(parsed.cmd, 'writeoff');
    assert.deepEqual(parsed.args, ['request', 'ORD-2612-9301']);
    assert.equal(parsed.flags['note'], 'Bank UTR missing after T+3 follow-up');
    assert.equal(parsed.flags['break-glass'], true);

    const ac = autocompleteInput('inspect ORD-2612-930', ['ORD-2612-9301', 'ORD-2612-8801']);
    assert.equal(ac.completed, 'inspect ORD-2612-9301 ');
  });
});
