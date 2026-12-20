import { test } from 'node:test'; import assert from 'node:assert/strict';
import { normaliseCik, valueUnitForFilingDate, filingsFromSubmissions, select13F, pickInformationTable, fetch13F } from '../src/edgar.mjs';

const subs = (rows) => ({ name: 'EXAMPLE CAPITAL', filings: { recent: {
  form: rows.map(r => r[0]), accessionNumber: rows.map(r => r[1]),
  filingDate: rows.map(r => r[2]), reportDate: rows.map(r => r[3]),
  primaryDocument: rows.map(r => r[4] ?? 'primary_doc.xml') } } });

test('CIK normalisation and filing-date unit boundary', () => {
  assert.equal(normaliseCik(1067983), '0001067983');
  assert.equal(normaliseCik('0001067983'), '0001067983');
  assert.throws(() => normaliseCik('BRK')); assert.throws(() => normaliseCik('12345678901'));
  assert.equal(valueUnitForFilingDate('2023-01-02'), 'thousands');
  assert.equal(valueUnitForFilingDate('2023-01-03'), 'dollars');
  // Late amendment for a 2022 period, filed 2023: dollars, not thousands.
  assert.equal(valueUnitForFilingDate('2023-06-01'), 'dollars');
});

test('select13F pins to asOf and lets amendments supersede within a period', () => {
  const filings = filingsFromSubmissions(subs([
    ['13F-HR', '0001-24-000001', '2024-02-14', '2023-12-31'],
    ['13F-HR/A', '0001-24-000009', '2024-03-01', '2023-12-31'],
    ['13F-HR', '0001-24-000020', '2024-05-15', '2024-03-31'],
    ['13F-NT', '0001-24-000021', '2024-05-15', '2024-03-31'],
  ]));
  const latest = select13F(filings);
  assert.equal(latest.reportDate, '2024-03-31'); assert.equal(latest.form, '13F-HR');
  // As of the claim date (before the amendment and before Q1 filing),
  // the original Q4 filing is authoritative.
  const pinned = select13F(filings, { asOf: '2024-02-20' });
  assert.equal(pinned.accessionNumber, '0001-24-000001'); assert.equal(pinned.isAmendment, false);
  const amended = select13F(filings, { asOf: '2024-03-02' });
  assert.equal(amended.isAmendment, true);
  assert.equal(amended.superseded[0].accessionNumber, '0001-24-000001');
  assert.throws(() => select13F(filings, { asOf: '2024-01-01' }), /no 13F-HR/);
  assert.throws(() => select13F(filings, { asOf: 'Feb 2024' }));
});

test('pickInformationTable skips the cover document and fails loud', () => {
  const index = { directory: { item: [
    { name: 'primary_doc.xml', size: '4000' },
    { name: 'infotable.xml', size: '900000' },
    { name: 'Financial_Report.xlsx', size: '10' } ] } };
  assert.equal(pickInformationTable(index, 'primary_doc.xml'), 'infotable.xml');
  assert.throws(() => pickInformationTable({ directory: { item: [{ name: 'primary_doc.xml' }] } }, 'primary_doc.xml'));
  assert.throws(() => pickInformationTable({}, null));
});

test('fetch13F end-to-end with injected fetch (offline)', async () => {
  const xml = `<informationTable><infoTable><nameOfIssuer>APPLE INC</nameOfIssuer><cusip>037833100</cusip><value>60000</value><shrsOrPrnAmt><sshPrnamt>1000</sshPrnamt></shrsOrPrnAmt></infoTable>
  <infoTable><nameOfIssuer>COCA COLA CO</nameOfIssuer><cusip>191216100</cusip><value>40000</value><shrsOrPrnAmt><sshPrnamt>500</sshPrnamt></shrsOrPrnAmt></infoTable></informationTable>`;
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push([url, opts.headers['user-agent']]);
    const body = url.includes('submissions') ? subs([['13F-HR', '0001067983-22-000001', '2022-11-14', '2022-09-30']])
      : url.endsWith('index.json') ? { directory: { item: [{ name: 'primary_doc.xml', size: '1' }, { name: 'infotable.xml', size: '2' }] } }
      : xml;
    return { ok: true, status: 200, json: async () => body, text: async () => body };
  };
  const r = await fetch13F(1067983, { userAgent: 'Verbatim13F test contact@example.com', fetchImpl });
  assert.equal(r.valueUnit, 'thousands'); // filed 2022
  assert.equal(r.concentration.total, 100_000_000); // (60k+40k) thousands
  assert.equal(r.concentration.top1Pct, 60);
  assert.match(r.provenance.informationTableSha256, /^[0-9a-f]{64}$/);
  assert.ok(seen.every(([, ua]) => ua.includes('Verbatim13F')));
  await assert.rejects(() => fetch13F(1067983, { fetchImpl }), /userAgent required/);
  const notFound = async () => ({ ok: false, status: 404 });
  await assert.rejects(() => fetch13F(1067983, { userAgent: 'x y@z', fetchImpl: notFound }), /EDGAR 404/);
});
