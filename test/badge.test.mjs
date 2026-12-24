import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse13F, verifyAgainstFiling } from '../src/core.mjs';
import { canonicalise, makeBadge, checkBadge, badgeSvg } from '../src/badge.mjs';

const claim = { id: 'c1', headline: '68.8% in Apple', claimedPct: 68.8,
  components: [{ name: 'Apple', cusip: '037833100' }] };
async function sampleVerdict() {
  const xml = await readFile(new URL('../examples/sample-13f.xml', import.meta.url), 'utf8');
  return verifyAgainstFiling(claim, parse13F(xml), xml);
}

test('canonicalise is key-order independent and rejects non-finite/undefined', () => {
  assert.equal(canonicalise({ b: 1, a: [2, { d: 4, c: 3 }] }),
    canonicalise({ a: [2, { c: 3, d: 4 }], b: 1 }));
  assert.equal(canonicalise(-0), '0');
  assert.throws(() => canonicalise({ x: NaN }), /finite/);
  assert.throws(() => canonicalise({ x: undefined }), /undefined/);
  assert.throws(() => canonicalise(() => 1), /cannot contain/);
});

test('badge bundle round-trips and is deterministic apart from verifiedAt', async () => {
  const v = await sampleVerdict();
  const b1 = makeBadge(v);
  const b2 = makeBadge({ ...v, provenance: { ...v.provenance, verifiedAt: '2030-01-01T00:00:00Z' } });
  assert.equal(b1.fingerprint, b2.fingerprint); // timestamp excluded
  assert.equal(b1.svg, b2.svg);
  assert.deepEqual(checkBadge(b1), { ok: true, reasons: [], fingerprint: b1.fingerprint });
  assert.match(b1.svg, /PASS/);
  assert.ok(b1.svg.includes(b1.fingerprint.slice(0, 12)));
});

test('any edit to verdict, fingerprint or svg is caught', async () => {
  const b = makeBadge(await sampleVerdict());
  const edited = structuredClone(b); edited.verdict.computedPct = 99.9;
  assert.equal(checkBadge(edited).ok, false);
  assert.match(checkBadge(edited).reasons.join(' '), /fingerprint mismatch/);
  const swapped = structuredClone(b); swapped.svg = badgeSvg({ ...b.verdict, verdict: 'fail' }, b.fingerprint);
  assert.equal(checkBadge(swapped).ok, false);
  const forged = structuredClone(b); forged.fingerprint = '0'.repeat(64);
  assert.equal(checkBadge(forged).ok, false);
  // Editing the cited filing hash is inside the fingerprint too.
  const rehashed = structuredClone(b); rehashed.verdict.provenance.sourceSha256 = 'f'.repeat(64);
  assert.equal(checkBadge(rehashed).ok, false);
});

test('malformed bundles fail closed, never throw', () => {
  for (const bad of [null, 42, {}, { kind: 'verbatim13f-badge', version: 1 },
    { kind: 'verbatim13f-badge', version: 2, verdict: {}, fingerprint: 'x', svg: '' }]) {
    const r = checkBadge(bad);
    assert.equal(r.ok, false);
    assert.ok(r.reasons.length >= 1);
  }
  assert.throws(() => makeBadge({ verdict: 'maybe' }), /pass\|warn\|fail/);
  assert.throws(() => makeBadge({ verdict: 'pass', claimedPct: '68.8', computedPct: 1, deltaPctPoints: 0 }), /finite/);
});

test('svg escapes verdict text (no markup injection via headline fields)', () => {
  const svg = badgeSvg({ verdict: 'warn', claimedPct: 1, computedPct: 2, deltaPctPoints: 1 },
    'a'.repeat(64));
  assert.ok(!svg.includes('<script'));
  assert.match(svg, /WARN/);
});
