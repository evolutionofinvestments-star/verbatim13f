import { test } from 'node:test'; import assert from 'node:assert/strict';
import { normaliseCik, valueUnitForFilingDate, filingsFromSubmissions, select13F, select13FPair, pickInformationTable, fetch13F, fetch13FDiff, normaliseAccession, fetch13FByAccession } from '../src/edgar.mjs';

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

test('select13FPair defaults to latest two periods, pins both to asOf, rejects bad pairs', () => {
  const filings = filingsFromSubmissions(subs([
    ['13F-HR', '0001-22-000001', '2022-11-14', '2022-09-30'],
    ['13F-HR', '0001-23-000002', '2023-02-14', '2022-12-31'],
    // Amendment to the EARLIER period, filed after the later period:
    ['13F-HR/A', '0001-23-000003', '2023-03-01', '2022-09-30'],
    ['13F-NT', '0001-23-000004', '2023-05-15', '2023-03-31'],
    ['13F-HR', '0001-23-000005', '2023-05-15', '2023-03-31'],
  ]));
  const latest = select13FPair(filings);
  assert.equal(latest.curr.reportDate, '2023-03-31');
  assert.equal(latest.prev.reportDate, '2022-12-31');
  // As known on 2023-02-20 the amendment is not public yet: original wins.
  const pinned = select13FPair(filings, { asOf: '2023-02-20', fromPeriod: '2022-09-30', toPeriod: '2022-12-31' });
  assert.equal(pinned.prev.accessionNumber, '0001-22-000001'); assert.equal(pinned.prev.isAmendment, false);
  // As known later, the same pair resolves to the amendment (as-known, not as-first-reported).
  const restated = select13FPair(filings, { asOf: '2023-03-02', fromPeriod: '2022-09-30', toPeriod: '2022-12-31' });
  assert.equal(restated.prev.accessionNumber, '0001-23-000003'); assert.equal(restated.prev.isAmendment, true);
  assert.equal(restated.prev.superseded[0].accessionNumber, '0001-22-000001');
  assert.throws(() => select13FPair(filings, { fromPeriod: '2022-12-31', toPeriod: '2022-12-31' }), /must be before/);
  assert.throws(() => select13FPair(filings, { fromPeriod: '2023-03-31', toPeriod: '2022-12-31' }), /must be before/);
  assert.throws(() => select13FPair(filings, { toPeriod: '2022-09-30' }), /no earlier 13F period/);
  assert.throws(() => select13FPair(filings, { fromPeriod: '2023-03-31' }), /must be before/);
});

test('fetch13FDiff crosses the thousands/dollars boundary with one submissions fetch', async () => {
  const row = (issuer, cusip, value, shares) =>
    `<infoTable><nameOfIssuer>${issuer}</nameOfIssuer><cusip>${cusip}</cusip><value>${value}</value><shrsOrPrnAmt><sshPrnamt>${shares}</sshPrnamt></shrsOrPrnAmt></infoTable>`;
  // Prev filed 2022 (thousands): Apple 60,000k=$60m, Coke 40,000k=$40m.
  const prevXml = `<informationTable>${row('APPLE INC', '037833100', 60000, 1000)}${row('COCA COLA CO', '191216100', 40000, 500)}</informationTable>`;
  // Curr filed 2023 (dollars): Apple $66m/1100 sh, Coke exited, Chevron new $10m.
  const currXml = `<informationTable>${row('APPLE INC', '037833100', 66000000, 1100)}${row('CHEVRON CORP', '166764100', 10000000, 100)}</informationTable>`;
  let submissionsFetches = 0;
  const fetchImpl = async (url) => {
    let body;
    if (url.includes('submissions')) {
      submissionsFetches++;
      body = subs([
        ['13F-HR', '0001067983-22-000001', '2022-11-14', '2022-09-30'],
        ['13F-HR', '0001067983-23-000002', '2023-02-14', '2022-12-31'],
      ]);
    } else if (url.endsWith('index.json')) {
      body = { directory: { item: [{ name: 'primary_doc.xml', size: '1' }, { name: 'infotable.xml', size: '2' }] } };
    } else {
      body = url.includes('000106798322000001') ? prevXml : currXml;
    }
    return { ok: true, status: 200, json: async () => body, text: async () => body };
  };
  const r = await fetch13FDiff(1067983, { userAgent: 'Verbatim13F test contact@example.com', fetchImpl });
  assert.equal(submissionsFetches, 1);
  assert.equal(r.prev.valueUnit, 'thousands'); assert.equal(r.curr.valueUnit, 'dollars');
  assert.equal(r.diff.prevTotal, 100_000_000); assert.equal(r.diff.currTotal, 76_000_000);
  assert.deepEqual(
    [r.diff.counts.new, r.diff.counts.exited, r.diff.counts.increased], [1, 1, 1]);
  const apple = r.diff.positions.find(x => x.issuer === 'APPLE INC');
  // Δvalue $6m = 100 sh x $60k prev price + 1100 x $0 price move.
  assert.equal(apple.quantityEffect, 6_000_000); assert.equal(apple.priceEffect, 0);
  assert.equal(r.periodGapDays, 92); assert.deepEqual(r.warnings, []);
  assert.match(r.provenance.prev.informationTableSha256, /^[0-9a-f]{64}$/);
  assert.notEqual(r.provenance.prev.informationTableSha256, r.provenance.curr.informationTableSha256);
  await assert.rejects(() => fetch13FDiff(1067983, { fetchImpl }), /userAgent required/);
});

test('normaliseAccession accepts dashed/bare, rejects mistyped', () => {
  assert.equal(normaliseAccession('0001067983-22-000001'), '0001067983-22-000001');
  assert.equal(normaliseAccession('000106798322000001'), '0001067983-22-000001');
  assert.throws(() => normaliseAccession('0001067983-22-00001'), /18 digits/);
  assert.throws(() => normaliseAccession('1067983-22-000001'), /18 digits/);
  assert.throws(() => normaliseAccession(''), /18 digits/);
  assert.throws(() => normaliseAccession(null), /18 digits/);
});

test('fetch13FByAccession fetches the cited filing exactly and flags supersession', async () => {
  const row = (issuer, cusip, value, shares) =>
    `<infoTable><nameOfIssuer>${issuer}</nameOfIssuer><cusip>${cusip}</cusip><value>${value}</value><shrsOrPrnAmt><sshPrnamt>${shares}</sshPrnamt></shrsOrPrnAmt></infoTable>`;
  // Original filed 2022 (thousands); amendment for same period filed 2023.
  const origXml = `<informationTable>${row('APPLE INC', '037833100', 60000, 1000)}${row('COCA COLA CO', '191216100', 40000, 500)}</informationTable>`;
  const amendXml = `<informationTable>${row('APPLE INC', '037833100', 99000000, 1000)}</informationTable>`;
  const fetchImpl = async (url) => {
    let body;
    if (url.includes('submissions')) body = subs([
      ['13F-HR', '0001067983-22-000001', '2022-11-14', '2022-09-30'],
      ['13F-HR/A', '0001067983-23-000009', '2023-03-01', '2022-09-30'],
      ['13F-NT', '0001067983-23-000010', '2023-05-15', '2023-03-31'],
      ['8-K', '0001067983-23-000011', '2023-05-16', null],
    ]);
    else if (url.endsWith('index.json')) body = { directory: { item: [{ name: 'primary_doc.xml', size: '1' }, { name: 'infotable.xml', size: '2' }] } };
    else body = url.includes('000106798322000001') ? origXml : amendXml;
    return { ok: true, status: 200, json: async () => body, text: async () => body };
  };
  const ua = { userAgent: 'Verbatim13F test contact@example.com', fetchImpl };
  // Bare accession in, original out — amendment NOT substituted, unit
  // keyed on the original 2022 filing date, supersession disclosed.
  const r = await fetch13FByAccession(1067983, '000106798322000001', ua);
  assert.equal(r.accessionNumber, '0001067983-22-000001');
  assert.equal(r.isAmendment, false); assert.equal(r.valueUnit, 'thousands');
  assert.equal(r.concentration.total, 100_000_000);
  assert.equal(r.supersededBy.accessionNumber, '0001067983-23-000009');
  assert.match(r.provenance.informationTableSha256, /^[0-9a-f]{64}$/);
  // The amendment itself: dollars (filed 2023), nothing supersedes it.
  const a = await fetch13FByAccession(1067983, '0001067983-23-000009', ua);
  assert.equal(a.isAmendment, true); assert.equal(a.valueUnit, 'dollars');
  assert.equal(a.concentration.total, 99_000_000); assert.equal(a.supersededBy, null);
  // Wrong manager / notice / non-13F / malformed all fail loud.
  await assert.rejects(() => fetch13FByAccession(1067983, '0009999999-22-000001', ua), /not found in submissions/);
  await assert.rejects(() => fetch13FByAccession(1067983, '0001067983-23-000010', ua), /not a 13F holdings report/);
  await assert.rejects(() => fetch13FByAccession(1067983, '0001067983-23-000011', ua), /not a 13F holdings report/);
  await assert.rejects(() => fetch13FByAccession(1067983, 'nope', ua), /18 digits/);
  await assert.rejects(() => fetch13FByAccession(1067983, '0001067983-22-000001', { fetchImpl }), /userAgent required/);
});
