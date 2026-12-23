import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse13F, verifyAgainstFiling } from '../src/core.mjs';

const xml = (rows) => `<informationTable>${rows.map(r =>
  `<infoTable><nameOfIssuer>${r.issuer}</nameOfIssuer><cusip>${r.cusip}</cusip><value>${r.value}</value>` +
  `<shrsOrPrnAmt><sshPrnamt>${r.shares ?? 100}</sshPrnamt></shrsOrPrnAmt>` +
  `${r.putCall ? `<putCall>${r.putCall}</putCall>` : ''}</infoTable>`).join('')}</informationTable>`;

const sample = parse13F(xml([
  { issuer: 'APPLE INC', cusip: '037833100', value: 60000000, shares: 1000 },
  { issuer: 'APPLE INC', cusip: '037833100', value: 15900000, shares: 265 },
  { issuer: 'COCA COLA CO', cusip: '191216100', value: 34430000, shares: 500 },
]));

test('recomputes components and total from filing, aggregating split rows', () => {
  const r = verifyAgainstFiling(
    { headline: 'Apple share', claimedPct: 68.8, components: [{ name: 'Apple', cusip: '037833100' }] },
    sample, 'raw-xml');
  assert.equal(r.verdict, 'pass');
  assert.equal(r.computedPct, 68.7936);
  assert.equal(r.total, 110330000);
  assert.equal(r.components[0].value, 75900000);
  assert.equal(r.components[0].rowsAggregated, 2);
  assert.match(r.provenance.sourceSha256, /^[0-9a-f]{64}$/);
});

test('authored values cannot fudge the verdict', () => {
  const r = verifyAgainstFiling(
    { claimedPct: 99, total: 1, components: [{ cusip: '037833100', value: 999999999 }] }, sample);
  assert.equal(r.verdict, 'fail');
  assert.equal(r.computedPct, 68.7936);
  assert.equal(r.components[0].authoredValueIgnored, 999999999);
});

test('issuer selection is normalised but share-class ambiguity fails loud', () => {
  const r = verifyAgainstFiling(
    { claimedPct: 31.2, components: [{ issuer: 'coca-cola co.' }] }, sample);
  assert.equal(r.verdict, 'pass');
  const classes = parse13F(xml([
    { issuer: 'ALPHABET INC', cusip: '02079K305', value: 500 },
    { issuer: 'ALPHABET INC', cusip: '02079K107', value: 500 },
  ]));
  assert.throws(() => verifyAgainstFiling(
    { claimedPct: 50, components: [{ issuer: 'ALPHABET INC' }] }, classes), /multiple CUSIPs/);
  const byCusip = verifyAgainstFiling(
    { claimedPct: 50, components: [{ cusip: '02079K305' }] }, classes);
  assert.equal(byCusip.verdict, 'pass');
});

test('missing holding, duplicate selector and bad cusip fail loud', () => {
  assert.throws(() => verifyAgainstFiling(
    { claimedPct: 1, components: [{ cusip: '999999999' }] }, sample), /no long holding/);
  assert.throws(() => verifyAgainstFiling(
    { claimedPct: 68.8, components: [{ cusip: '037833100' }, { issuer: 'APPLE INC' }] }, sample),
    /double-count/);
  assert.throws(() => verifyAgainstFiling(
    { claimedPct: 1, components: [{ cusip: '03783310' }] }, sample), /9 alphanumeric/);
  assert.throws(() => verifyAgainstFiling(
    { claimedPct: 1, components: [{ name: 'Apple' }] }, sample), /cusip or an issuer/);
});

test('put/call value is excluded from a long claim and disclosed', () => {
  const rows = parse13F(xml([
    { issuer: 'APPLE INC', cusip: '037833100', value: 800 },
    { issuer: 'APPLE INC', cusip: '037833100', value: 100, putCall: 'Call' },
    { issuer: 'COCA COLA CO', cusip: '191216100', value: 100 },
  ]));
  const r = verifyAgainstFiling(
    { claimedPct: 80, components: [{ cusip: '037833100' }] }, rows);
  assert.equal(r.computedPct, 80); // 800 / 1000 filing total
  assert.equal(r.components[0].excludedPutCallValue, 100);
  assert.equal(r.putCallTotal, 100);
  assert.equal(r.pctOfLongBook, 88.8889); // 800 / 900 long book, disclosed not hidden
  const opt = verifyAgainstFiling(
    { claimedPct: 10, components: [{ cusip: '037833100', putCall: 'Call' }] }, rows);
  assert.equal(opt.verdict, 'pass');
  assert.equal(opt.components[0].value, 100);
});
