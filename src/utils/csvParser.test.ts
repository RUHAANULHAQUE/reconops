import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import {
  detectCsvSource,
  parseBankStatementCsv,
  parseCamt053BankStatement,
  parseGatewayCsv,
  parseMerchantCsv,
  parseMt940BankStatement,
} from './csvParser.ts';
import { parseBankStatementXlsx } from './xlsxParser.ts';
import { generateGatewayNativeCsv } from '../engine/demoDataset.ts';
import { autocompleteInput, parseCommandLine } from '../terminal/commandParser.ts';

/**
 * Minimal pure-TS ZIP builder (STORE + DEFLATE) to construct genuine in-memory OOXML .xlsx buffers for testing.
 */
function buildSyntheticZip(entries: Array<{ name: string; content: string; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  // Standard IEEE 802.3 CRC32
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const rawBuf = Buffer.from(e.content, 'utf8');
    const compBuf = e.deflate ? deflateRawSync(rawBuf) : rawBuf;
    const method = e.deflate ? 8 : 0;
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

describe('Multi-Gateway CSV, MT940, CAMT.053, XLSX Parsers & POSIX Command Parser', () => {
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

  it('Audit #4: 100 Razorpay/Cashfree rows sharing one batch settlement_id produce 100 unique line IDs', () => {
    const header =
      'entity_id,settlement_id,order_id,settlement_utr,method,card_network,type,amount,fee,tax,credit,settled_at,status';
    const rows = Array.from({ length: 100 }, (_, i) =>
      `pay_LINE${String(i + 1).padStart(4, '0')},setl_BATCH999,ORD-${i + 1},HDFCR5202612290001,upi,standard,payment,1000.00,0.00,0.00,1000.00,2026-12-29,settled`,
    );
    const parsed = parseGatewayCsv([header, ...rows].join('\n'), 'razorpay');
    assert.equal(parsed.rows.length, 100);
    assert.equal(parsed.errors.length, 0);
    const uniqueIds = new Set(parsed.rows.map((r) => r.settlement_id));
    assert.equal(uniqueIds.size, 100, 'Every line item must keep its own unique settlement_id');
    assert.equal(parsed.rows[0].payout_batch_id, 'setl_BATCH999');

    // Even when a custom gateway CSV lacks entity_id and repeats settlement_id across rows, auto-detect batch repetition!
    const batchOnlyCsv = [
      'settlement_id,order_id,utr_number,payment_rail,entry_type,gross_amount_inr,mdr_fee_inr,gst_on_mdr_inr,net_settled_inr,settlement_date',
      'BATCH-77,ORD-A1,HDFCR5202612290002,UPI,SALE,500.00,0,0,500.00,2026-12-29',
      'BATCH-77,ORD-A2,HDFCR5202612290002,UPI,SALE,600.00,0,0,600.00,2026-12-29',
    ].join('\n');
    const parsedRep = parseGatewayCsv(batchOnlyCsv, 'custom');
    assert.equal(parsedRep.rows.length, 2);
    assert.notEqual(parsedRep.rows[0].settlement_id, parsedRep.rows[1].settlement_id);
    assert.equal(parsedRep.rows[0].payout_batch_id, 'BATCH-77');
  });

  it('Audit #5: Accepts blank order_id for batch-level TDS_194O, ROLLING_RESERVE_HOLD & FEE_ADJUSTMENT rows while rejecting blank SALE', () => {
    const csv = [
      'entity_id,settlement_id,order_id,settlement_utr,method,type,amount,fee,tax,tds,reserve,adjustment,credit,settled_at,status',
      'adj_tds_1,setl_B1,,HDFCR5202612290009,upi,TDS_194O,0,0,0,150.00,0,0,-150.00,2026-12-29,settled',
      'adj_res_1,setl_B1,,HDFCR5202612290009,upi,ROLLING_RESERVE_HOLD,0,0,0,0,5000.00,0,-5000.00,2026-12-29,settled',
      'adj_fee_1,setl_B1,,HDFCR5202612290009,upi,FEE_ADJUSTMENT,0,200.00,36.00,0,0,-236.00,-236.00,2026-12-29,settled',
      'pay_bad_1,setl_B1,,HDFCR5202612290009,upi,SALE,1000.00,0,0,0,0,0,1000.00,2026-12-29,settled',
    ].join('\n');
    const parsed = parseGatewayCsv(csv, 'razorpay');
    assert.equal(parsed.rows.length, 3, 'All 3 batch-level adjustments must be accepted without order_id');
    assert.equal(parsed.errors.length, 1, 'Blank order_id on SALE must still be rejected');
    assert.equal(parsed.rows[0].entry_type, 'TDS_194O');
    assert.equal(parsed.rows[0].order_id, '');
    assert.equal(parsed.rows[0].tds_paise, 15000);
    assert.equal(parsed.rows[1].entry_type, 'ROLLING_RESERVE_HOLD');
    assert.equal(parsed.rows[1].reserve_paise, 500000);
    assert.equal(parsed.rows[2].entry_type, 'FEE_ADJUSTMENT');
  });

  it('Audit #6: Overlapping bank CSVs dedup deterministically & multi-bank MT940/CAMT files never collide', () => {
    const csvDay1to2 = [
      'Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.',
      '28/12/2026,NEFT CR-HDFCR52026122810001-RAZORPAY,HDFCR52026122810001,28/12/2026,,12500.00',
      '29/12/2026,NEFT CR-HDFCR52026122910002-RAZORPAY,HDFCR52026122910002,29/12/2026,,18500.00',
    ].join('\n');
    // Overlapping file where row 2 from Day1to2 is now row 1!
    const csvDay2to3 = [
      'Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.',
      '29/12/2026,NEFT CR-HDFCR52026122910002-RAZORPAY,HDFCR52026122910002,29/12/2026,,18500.00',
      '30/12/2026,NEFT CR-HDFCR52026123010003-RAZORPAY,HDFCR52026123010003,30/12/2026,,21000.00',
    ].join('\n');
    const r1 = parseBankStatementCsv(csvDay1to2);
    const r2 = parseBankStatementCsv(csvDay2to3);
    assert.equal(
      r1.rows[1].bank_txn_id,
      r2.rows[0].bank_txn_id,
      'Overlapping bank entry at different row index MUST produce identical deterministic bank_txn_id',
    );

    // Multi-bank MT940 isolation via :25: account identifier
    const mtHdfc = `:20:STMT01\n:25:HDFC502000111\n:61:2612291229C10000,00NTRFHDFCR5202612290001//BANK1\n:86:RAZORPAY PAYOUT\n-`;
    const mtIcici = `:20:STMT01\n:25:ICIC000405999\n:61:2612291229C10000,00NTRFHDFCR5202612290001//BANK1\n:86:RAZORPAY PAYOUT\n-`;
    const pHdfc = parseMt940BankStatement(mtHdfc);
    const pIcici = parseMt940BankStatement(mtIcici);
    assert.equal(pHdfc.rows.length, 1);
    assert.equal(pIcici.rows.length, 1);
    assert.notEqual(
      pHdfc.rows[0].bank_txn_id,
      pIcici.rows[0].bank_txn_id,
      'Different bank accounts (:25:) must never collide on bank_txn_id',
    );
  });

  it('Audit #7: MT940 Subfield 9 + NONREF guard, CAMT.053 multi-TxDtls + NOTPROVIDED + RevslInd + DtTm + Ccy', () => {
    const mt = [
      ':20:STMT99',
      ':25:HDFC502000999',
      ':61:2612291229C5000,00NTRFNONREF//NONREF',
      'UTR/HDFCR52026122977777',
      ':86:NEFT SETTLEMENT CASHFREE',
      '-',
    ].join('\n');
    const mtRes = parseMt940BankStatement(mt);
    assert.equal(mtRes.rows.length, 1);
    assert.equal(mtRes.rows[0].utr_number, 'HDFCR52026122977777', 'Must reject NONREF and extract UTR from Subfield 9');

    const camt = `<?xml version="1.0"?>
      <Document><BkToCstmrStmt><Stmt>
        <Acct><Id><Othr><Id>ICICI-CA-8899</Id></Othr></Id></Acct>
        <Ntry>
          <Amt Ccy="INR">15000.00</Amt>
          <CdtDbtInd>CRDT</CdtDbtInd>
          <ValDt><DtTm>2026-12-29T14:30:00+05:30</DtTm></ValDt>
          <AcctSvcrRef>NOTPROVIDED</AcctSvcrRef>
          <NtryDtls>
            <TxDtls>
              <Refs><EndToEndId>HDFCR52026122911111</EndToEndId></Refs>
              <Amt Ccy="INR">10000.00</Amt>
              <RmtInf><Ustrd>RAZORPAY BATCH 1</Ustrd></RmtInf>
            </TxDtls>
            <TxDtls>
              <Refs><TxId>ICICR52026122922222</TxId></Refs>
              <Amt Ccy="INR">5000.00</Amt>
              <RmtInf><Ustrd>CASHFREE BATCH 2</Ustrd></RmtInf>
            </TxDtls>
          </NtryDtls>
        </Ntry>
        <Ntry>
          <Amt Ccy="USD">250.00</Amt>
          <CdtDbtInd>CRDT</CdtDbtInd>
          <RevslInd>true</RevslInd>
          <ValDt><Dt>2026-12-29</Dt></ValDt>
          <AcctSvcrRef>SBINR52026122933333</AcctSvcrRef>
          <NtryDtls><TxDtls><RmtInf><Ustrd>REVERSED WIRE</Ustrd></RmtInf></TxDtls></NtryDtls>
        </Ntry>
      </Stmt></BkToCstmrStmt></Document>`;
    const camtRes = parseCamt053BankStatement(camt);
    assert.equal(camtRes.rows.length, 3, 'Must split multi-TxDtls into 2 rows + 1 reversed entry');
    assert.equal(camtRes.rows[0].utr_number, 'HDFCR52026122911111');
    assert.equal(camtRes.rows[0].credit_paise, 1000000);
    assert.equal(camtRes.rows[0].value_date, '2026-12-29');
    assert.equal(camtRes.rows[1].utr_number, 'ICICR52026122922222');
    assert.equal(camtRes.rows[1].credit_paise, 500000);
    // RevslInd=true flips CRDT into debit!
    assert.equal(camtRes.rows[2].credit_paise, 0);
    assert.equal(camtRes.rows[2].debit_paise, 25000);
    assert.equal(camtRes.rows[2].currency, 'USD');
    assert.ok(camtRes.warnings.some((w) => w.includes('USD')), 'Must warn on non-INR currency');
  });

  it('Audit #8: Pure-TS zero-CVE OOXML .xlsx multi-sheet bank statement parser extracts rows accurately', () => {
    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
      <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="7" uniqueCount="7">
        <si><t>HDFC Corporate Bank Statement</t></si>
        <si><t>Date</t></si>
        <si><t>Narration</t></si>
        <si><t>Chq./Ref.No.</t></si>
        <si><t>Withdrawal Amt.</t></si>
        <si><t>Deposit Amt.</t></si>
        <si><t>NEFT CR-HDFCR52026122988888-RAZORPAY</t></si>
      </sst>`;
    const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1"><c r="A1" t="s"><v>0</v></c></row>
          <row r="2">
            <c r="A2" t="s"><v>1</v></c>
            <c r="B2" t="s"><v>2</v></c>
            <c r="C2" t="s"><v>3</v></c>
            <c r="D2" t="s"><v>4</v></c>
            <c r="E2" t="s"><v>5</v></c>
          </row>
          <row r="3">
            <c r="A3"><v>46385</v></c>
            <c r="B3" t="s"><v>6</v></c>
            <c r="C3" t="inlineStr"><is><t>HDFCR52026122988888</t></is></c>
            <c r="D3"><v>0</v></c>
            <c r="E3"><v>45250.75</v></c>
          </row>
        </sheetData>
      </worksheet>`;
    const zipBuf = buildSyntheticZip([
      { name: 'xl/sharedStrings.xml', content: sharedStringsXml, deflate: true },
      { name: 'xl/worksheets/sheet1.xml', content: sheet1Xml, deflate: true },
    ]);
    const parsed = parseBankStatementXlsx(zipBuf);
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0].utr_number, 'HDFCR52026122988888');
    assert.equal(parsed.rows[0].credit_paise, 4525075);
    assert.equal(parsed.rows[0].value_date, '2026-12-29'); // Excel serial 46385 -> 2026-12-29
    assert.equal(parsed.rows[0].source_format, 'xlsx');
  });

  it('Audit #12: Merchant CSV missing gateway defaults to unknown (never razorpay) & parses convenience_fee_inr', () => {
    const merchCsv = [
      'order_id,merchant_txn_id,payment_rail,card_network,gross_amount_inr,convenience_fee_inr,refund_amount_inr,expected_net_inr,txn_timestamp,order_status',
      'ORD-NO-GW,MTX-1,Credit Card,corporate,10000.00,295.00,0.00,10000.00,2026-12-28T10:00:00+05:30,CAPTURED',
    ].join('\n');
    const mRes = parseMerchantCsv(merchCsv);
    assert.equal(mRes.rows.length, 1);
    assert.equal(mRes.rows[0].gateway, 'unknown', 'Must never silently default missing gateway to razorpay');
    assert.equal(mRes.rows[0].convenience_fee_paise, 29500);
  });

  it('Audit #26: Tokenizes quoted flags, new boolean flags, and autocompletes commands and order IDs', () => {
    const parsed = parseCommandLine(
      'writeoff request ORD-2612-9301 --note "Bank UTR missing after T+3 follow-up" --break-glass',
    );
    assert.equal(parsed.cmd, 'writeoff');
    assert.deepEqual(parsed.args, ['request', 'ORD-2612-9301']);
    assert.equal(parsed.flags['note'], 'Bank UTR missing after T+3 follow-up');
    assert.equal(parsed.flags['break-glass'], true);

    const exp = parseCommandLine('export --dry-run --repost tally');
    assert.equal(exp.flags['dry-run'], true);
    assert.equal(exp.flags['repost'], true);
    assert.deepEqual(exp.args, ['tally']);

    const ac = autocompleteInput('inspect ORD-2612-930', ['ORD-2612-9301', 'ORD-2612-8801']);
    assert.equal(ac.completed, 'inspect ORD-2612-9301 ');
  });
});
