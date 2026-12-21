import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crowd13F } from '../src/crowd.mjs';

const row = (issuer, cusip, value, extra = {}) => ({ issuer, cusip, value, shares: value / 10, ...extra });

test('identical books: overlap 100, cosine 1, every name in every book', () => {
  const rows = [row('APPLE', '037833100', 600), row('COKE', '191216100', 400)];
  const r = crowd13F([{ name: 'A', rows }, { name: 'B', rows }]);
  assert.equal(r.pairs[0].overlapPct, 100);
  assert.equal(r.pairs[0].cosine, 1);
  assert.equal(r.pairs[0].jaccard, 1);
  assert.equal(r.herding.namesInEveryBook, 2);
  assert.equal(r.managers[0].crowdedExposurePct, 100);
  assert.equal(r.managers[0].soloExposurePct, 0);
});

test('disjoint books: zero overlap, all solo, uniqueness 100', () => {
  const r = crowd13F([
    { name: 'A', rows: [row('APPLE', '037833100', 100)] },
    { name: 'B', rows: [row('COKE', '191216100', 100)] },
  ]);
  assert.equal(r.pairs[0].overlapPct, 0);
  assert.equal(r.pairs[0].cosine, 0);
  assert.equal(r.herding.soloNames, 2);
  assert.equal(r.managers[0].uniquenessPct, 100);
  assert.equal(r.managers[0].soloExposurePct, 100);
});

test('overlap is Σ min weights, not shared-name counting', () => {
  // A: 90/10, B: 10/90 over same names → overlap = 10+10 = 20%, jaccard 1.
  const r = crowd13F([
    { name: 'A', rows: [row('X', '111111111', 900), row('Y', '222222222', 100)] },
    { name: 'B', rows: [row('X', '111111111', 100), row('Y', '222222222', 900)] },
  ]);
  assert.equal(r.pairs[0].overlapPct, 20);
  assert.equal(r.pairs[0].jaccard, 1);
  assert.ok(r.pairs[0].cosine < 0.25);
});

test('median depth resists one whale; crowdingIndex components exposed', () => {
  const mk = (name, apple) => ({ name, rows: [row('APPLE', '037833100', apple), row(name + ' ONLY', '99999999' + name, 1000 - apple)] });
  const r = crowd13F([mk('A', 400), mk('B', 10), mk('C', 10), mk('D', 10)]);
  const apple = r.crowdedNames.find(c => c.issuer === 'APPLE');
  assert.equal(apple.holderCount, 4);
  assert.equal(apple.medianWeightPct, 1); // median of 40,1,1,1
  assert.ok(apple.meanWeightPct > 10);
  // 50×1.0 breadth + 50×(1/5) depth = 60
  assert.equal(apple.crowdingIndex, 60);
});

test('split subsidiary rows aggregate before crowding; put/call stays separate', () => {
  const r = crowd13F([
    { name: 'A', rows: [row('APPLE', '037833100', 300), row('APPLE', '037833100', 300), row('APPLE', '037833100', 500, { putCall: 'Call' })] },
    { name: 'B', rows: [row('APPLE', '037833100', 500), row('COKE', '191216100', 500)] },
  ]);
  const long = r.crowdedNames.find(c => c.key === '037833100');
  assert.equal(long.holderCount, 2);
  assert.equal(long.aggregateValue, 1100);
  const call = r.crowdedNames.find(c => c.putCall === 'Call');
  assert.equal(call.holderCount, 1);
});

test('consensus portfolio is equal-weight average, holders only in numerator', () => {
  const r = crowd13F([
    { name: 'A', rows: [row('X', '111111111', 500), row('Y', '222222222', 500)] },
    { name: 'B', rows: [row('X', '111111111', 1000)] },
  ]);
  const x = r.consensusPortfolio.find(c => c.issuer === 'X');
  assert.equal(x.consensusWeightPct, 75); // (50 + 100) / 2
  const y = r.consensusPortfolio.find(c => c.issuer === 'Y');
  assert.equal(y.consensusWeightPct, 25); // (50 + 0) / 2
});

test('validation fails loud: <2 filings, duplicate names, zero total, bad topN', () => {
  assert.throws(() => crowd13F([{ name: 'A', rows: [row('X', '1', 1)] }]), /at least two/);
  assert.throws(() => crowd13F([
    { name: 'A', rows: [row('X', '1', 1)] }, { name: 'A', rows: [row('Y', '2', 1)] },
  ]), /duplicate/);
  assert.throws(() => crowd13F([
    { name: 'A', rows: [row('X', '1', 0)] }, { name: 'B', rows: [row('Y', '2', 1)] },
  ]), /non-positive/);
  assert.throws(() => crowd13F([
    { name: 'A', rows: [row('X', '1', 1)] }, { name: 'B', rows: [row('Y', '2', 1)] },
  ], { topN: 0 }), /topN/);
});
