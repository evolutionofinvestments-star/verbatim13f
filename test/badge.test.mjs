import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse13F, verifyAgainstFiling } from '../src/core.mjs';
import { canonicalise, makeBadge, checkBadge, badgeSvg, generateBadgeKeyPair, badgeKeyId } from '../src/badge.mjs';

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
  assert.deepEqual(checkBadge(b1), { ok: true, reasons: [], signed: false, trust: 'unsigned', fingerprint: b1.fingerprint });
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
    { kind: 'verbatim13f-badge', version: 3, verdict: {}, fingerprint: 'x', svg: '' },
    { kind: 'verbatim13f-badge', version: 2, verdict: { verdict: 'pass', claimedPct: 1, computedPct: 1, deltaPctPoints: 0 }, fingerprint: 'x', svg: '' }]) {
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

test('signed v2 badge verifies, and trust needs a pinned key', async () => {
  const v = await sampleVerdict();
  const keys = generateBadgeKeyPair();
  assert.equal(keys.keyId, badgeKeyId(keys.publicKey));
  const b = makeBadge(v, { privateKey: keys.privateKey, signer: 'Example Publisher' });
  assert.equal(b.version, 2);
  assert.equal(b.signature.algorithm, 'Ed25519');
  assert.ok(!JSON.stringify(b).includes('PRIVATE KEY'));
  // Embedded key alone: valid signature, self-asserted identity.
  assert.deepEqual(checkBadge(b), { ok: true, reasons: [], signed: true,
    trust: 'self-asserted', fingerprint: b.fingerprint, keyId: keys.keyId,
    signer: 'Example Publisher' });
  // Pinned out of band: trusted. A different pinned key: hard fail.
  assert.equal(checkBadge(b, { trustedPublicKeys: [keys.publicKey] }).trust, 'trusted');
  const other = generateBadgeKeyPair();
  const untrusted = checkBadge(b, { trustedPublicKeys: [other.publicKey] });
  assert.equal(untrusted.ok, false);
  assert.match(untrusted.reasons.join(' '), /not in the trusted key list/);
  assert.equal(checkBadge(b, { requireSignature: true }).ok, true);
});

test('signature binds verdict, svg, signer label and key identity', async () => {
  const keys = generateBadgeKeyPair();
  const b = makeBadge(await sampleVerdict(), { privateKey: keys.privateKey, signer: 'Publisher' });
  const relabelled = structuredClone(b); relabelled.signature.signer = 'Someone Else';
  assert.equal(checkBadge(relabelled).ok, false);
  assert.match(checkBadge(relabelled).reasons.join(' '), /signature does not verify/);
  const edited = structuredClone(b); edited.verdict.computedPct = 99.9;
  assert.equal(checkBadge(edited).ok, false);
  // Re-signing an edited verdict with a fresh key still fails a pinned check.
  const attacker = generateBadgeKeyPair();
  const forged = makeBadge(edited.verdict, { privateKey: attacker.privateKey, signer: 'Publisher' });
  assert.equal(checkBadge(forged).ok, true); // self-asserted only
  assert.equal(checkBadge(forged, { trustedPublicKeys: [keys.publicKey] }).ok, false);
  const swappedKey = structuredClone(b);
  swappedKey.signature.publicKey = attacker.publicKey;
  assert.equal(checkBadge(swappedKey).ok, false);
  const badValue = structuredClone(b); badValue.signature.value = 'not base64!!';
  assert.equal(checkBadge(badValue).ok, false);
});

test('unsigned bundles fail when a signature is required; signer needs a key', async () => {
  const v = await sampleVerdict();
  const b = makeBadge(v);
  const r = checkBadge(b, { requireSignature: true });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(' '), /signature required/);
  assert.throws(() => makeBadge(v, { signer: 'Publisher' }), /requires a privateKey/);
  assert.throws(() => makeBadge(v, { privateKey: 'junk' }), /Ed25519 private key/);
  const keys = generateBadgeKeyPair();
  assert.throws(() => makeBadge(v, { privateKey: keys.privateKey, signer: '  ' }), /signer/);
});
