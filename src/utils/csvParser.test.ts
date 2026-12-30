import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCSVText,
  parseGatewaySettlementCSV,
  parseMerchantLedgerCSV,
  serializeGatewaySettlementCSV,
  serializeMerchantLedgerCSV,
} from './csvParser';
import { generateRealisticDemoDataset } from '../engine/demoDataset';

test('parseCSVText handles quoted fields, embedded commas, and escaped quotes', () => {
  const csv = [
    'col_a,col_b,col_c',
    '"ORD-1","Credit Card, Domestic","Note ""verified"""',
    'ORD-2,UPI,Plain',
  ].join('\r\n');

  const rows = parseCSVText(csv);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[1], ['ORD-1', 'Credit Card, Domestic', 'Note "verified"']);
  assert.deepEqual(rows[2], ['ORD-2', 'UPI', 'Plain']);
});

test('merchant and gateway CSV round-trip serialization preserves exact paise values', () => {
  const demo = generateRealisticDemoDataset();
  const merchantCsv = serializeMerchantLedgerCSV(demo.merchantRows);
  const parsedMerchant = parseMerchantLedgerCSV(merchantCsv);

  assert.equal(parsedMerchant.length, demo.merchantRows.length);
  for (let i = 0; i < demo.merchantRows.length; i++) {
    assert.equal(parsedMerchant[i].order_id, demo.merchantRows[i].order_id);
    assert.equal(parsedMerchant[i].gross_amount_paise, demo.merchantRows[i].gross_amount_paise);
    assert.equal(parsedMerchant[i].expected_net_paise, demo.merchantRows[i].expected_net_paise);
  }

  const gatewayCsv = serializeGatewaySettlementCSV(demo.gatewayRows);
  const parsedGateway = parseGatewaySettlementCSV(gatewayCsv);

  assert.equal(parsedGateway.length, demo.gatewayRows.length);
  for (let i = 0; i < demo.gatewayRows.length; i++) {
    assert.equal(parsedGateway[i].settlement_id, demo.gatewayRows[i].settlement_id);
    assert.equal(parsedGateway[i].gst_on_mdr_paise, demo.gatewayRows[i].gst_on_mdr_paise);
    assert.equal(parsedGateway[i].net_settled_paise, demo.gatewayRows[i].net_settled_paise);
  }
});

test('parseMerchantLedgerCSV rejects missing required headers cleanly', () => {
  assert.throws(
    () => parseMerchantLedgerCSV('order_id,payment_rail\nORD-1,UPI'),
    /missing required columns/i
  );
});
