import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractClaims, verifyExtracted } from '../src/extract.mjs';

const CAPTION = "80.8% of Nvidia's reported book sits in two names: SpaceX ($19.68 billion) " +
  'and Intel ($19.37 billion), out of a $48.3 billion portfolio.';

test('extracts a verifiable claim with names, total, subject and auditable spans', () => {
  const { claims, rejected, provenance } = extractClaims(CAPTION);
  assert.equal(rejected.length, 0);
  assert.equal(claims.length, 1);
  const c = claims[0];
  assert.equal(c.completeness, 'verifiable');
  assert.equal(c.subject, 'Nvidia');
  assert.deepEqual(c.components.map(x => [x.name, x.value]),
    [['SpaceX', 19680000000], ['Intel', 19370000000]]);
  assert.equal(c.total, 48300000000);
  assert.equal(CAPTION.slice(...c.spans.pct), '80.8%');
  assert.equal(CAPTION.slice(...c.spans.total), '$48.3 billion');
  for (const comp of c.components) assert.equal(CAPTION.slice(...comp.span), comp.raw);
  assert.match(provenance.sourceSha256, /^[0-9a-f]{64}$/);
  const v = verifyExtracted(c);
  assert.equal(v.verdict, 'pass');
  assert.equal(v.computedPct, 80.8489);
});

test('tolerance is derived from printed rounding, not a magic constant', () => {
  const c = extractClaims(CAPTION).claims[0];
  // 0.05pp for "80.8" plus propagated ±$5m/±$5m/±$50m money rounding.
  assert.ok(c.suggestedTolerancePctPoints > 0.1 && c.suggestedTolerancePctPoints < 0.2);
  const coarse = extractClaims('Acme is 40% of a portfolio worth $20 billion: $8 billion in Acme shares.').claims[0];
  assert.ok(coarse.suggestedTolerancePctPoints > 2);
  assert.ok(coarse.warnings.some(w => w.includes('too coarse')));
});

test('growth and percentage-point figures are rejected, never dressed as shares', () => {
  const { claims, rejected } = extractClaims(
    'Berkshire shares rose 12% last year. The stake grew 2 percentage points to 30% of the portfolio. ' +
    'Returns were 150% of the book value.');
  assert.deepEqual(claims.map(c => c.claimedPct), [30]);
  assert.deepEqual(rejected.map(r => r.claimedPct), [12, 2, 150]);
  assert.match(rejected[0].reason, /growth/);
  assert.match(rejected[1].reason, /percentage points/);
  assert.match(rejected[2].reason, /exceeds 100/);
});

test('percentage plus components without a total is partial: implied total is circular', () => {
  const c = extractClaims('SpaceX ($19.68 billion) and Intel ($19.37 billion) are 80.8% of the book.').claims[0];
  assert.equal(c.completeness, 'partial');
  assert.deepEqual(c.missing, ['total']);
  assert.ok(Math.abs(c.impliedTotal - 39050000000 / 0.808) < 1);
  assert.equal(verifyExtracted(c), null);
});

test('bound qualifiers verify as bounds, in rupees and crore', () => {
  const ok = extractClaims('Nearly 90% of the holdings are in Beta (₹1,400 crore) out of ₹1,600 crore in total.').claims[0];
  assert.equal(ok.qualifier, 'at-most');
  assert.equal(ok.currency, 'INR');
  assert.equal(ok.components[0].value, 14000000000);
  assert.equal(verifyExtracted(ok).verdict, 'pass'); // 87.5% <= 90%
  const bad = extractClaims('Over 95% of the holdings are in Beta (₹1,400 crore) out of ₹1,600 crore in total.').claims[0];
  assert.equal(bad.qualifier, 'at-least');
  assert.equal(verifyExtracted(bad).verdict, 'fail');
});

test('fractions and ranges extract without inventing precision', () => {
  const frac = extractClaims('Four-fifths of the fund is in Acme ($8.0 billion) of a $10.0 billion book.').claims[0];
  assert.equal(frac.claimedPct, 80);
  assert.equal(frac.qualifier, 'approx');
  const range = extractClaims('Acme ($7.2 billion) is 70-75% of a $10.0 billion book.').claims[0];
  assert.deepEqual(range.claimedPctRange, [70, 75]);
  assert.equal(range.claimSpec, undefined);
  assert.equal(verifyExtracted(range).verdict, 'pass');
});

test('mixed currencies and malformed grouping fail loud, not silently', () => {
  const mixed = extractClaims('Beta ($8 billion) is 80% of a ₹10 billion book.').claims[0];
  assert.equal(mixed.completeness, 'partial');
  assert.ok(mixed.missing.includes('single currency'));
  const malformed = extractClaims('Beta ($1,2,3 billion) is 80% of a $10 billion book.').claims[0];
  assert.ok(malformed.warnings.some(w => w.includes('malformed digit grouping')));
  assert.equal(malformed.components.length, 0);
  const indian = extractClaims('Beta (₹12,34,567 lakh) is 80% of the book.').claims[0];
  assert.equal(indian.components[0].value, 1234567 * 1e5);
});

test('multiple percentages in one sentence do not get money assigned by guesswork', () => {
  const { claims } = extractClaims('Acme ($8 billion) is 40% of the book and Beta is 30% of the book, out of $20 billion in total.');
  assert.equal(claims.length, 2);
  for (const c of claims) {
    assert.equal(c.completeness, 'partial');
    assert.ok(c.warnings.some(w => w.includes('ambiguous')));
  }
});

test('bare numbers are not money and non-strings throw', () => {
  const c = extractClaims('In Q3 2026 the top 10 names were 62% of the portfolio.').claims[0];
  assert.equal(c.period, 'Q3 2026');
  assert.equal(c.components.length, 0);
  assert.deepEqual(c.missing, ['components', 'total']);
  assert.throws(() => extractClaims(42), TypeError);
  assert.throws(() => extractClaims('x'.repeat(1024 * 1024 + 1)), RangeError);
});
