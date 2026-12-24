import { sha256 } from './core.mjs';

/** Tamper-evident verdict badges.
 *
 * A verdict printed in a post is only as trustworthy as the numbers behind
 * it: anyone can edit "computedPct" in a screenshot or JSON blob. A badge
 * bundle therefore carries a fingerprint — SHA-256 over a canonical
 * serialisation of the verdict — so a reader can re-check that the verdict
 * they were shown is the verdict that was computed, and that it still
 * matches the filing hash it cites.
 *
 * Canonicalisation is the hard part: JSON.stringify key order depends on
 * insertion order, and floats print differently across producers. So keys
 * are sorted recursively, numbers must be finite, and -0 is normalised.
 * `provenance.verifiedAt` is excluded from the fingerprint (it changes on
 * every honest re-run and proves nothing); everything else, including the
 * source filing hash and method, is inside it. This is tamper-evidence,
 * not a signature: it proves the bundle was not edited after fingerprinting,
 * not who produced it. Re-running verify-filing on the cited filing and
 * comparing fingerprints is the full check. */

export function canonicalise(value) {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical form requires finite numbers');
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalise).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map(k => {
      if (value[k] === undefined) throw new TypeError(`canonical form cannot contain undefined (${k})`);
      return `${JSON.stringify(k)}:${canonicalise(value[k])}`;
    }).join(',')}}`;
  }
  throw new TypeError(`canonical form cannot contain ${typeof value}`);
}

const fingerprintOf = (verdict) => {
  const { provenance, ...rest } = verdict;
  const { verifiedAt, ...prov } = provenance ?? {};
  return sha256(canonicalise({ ...rest, provenance: prov }));
};

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const COLOURS = { pass: '#1a7f37', warn: '#bf8700', fail: '#cf222e' };

/** Deterministic SVG badge: same verdict + fingerprint, same bytes. */
export function badgeSvg(verdict, fingerprint) {
  if (!COLOURS[verdict?.verdict]) throw new TypeError('verdict must be pass|warn|fail');
  if (!/^[0-9a-f]{64}$/.test(fingerprint ?? '')) throw new TypeError('fingerprint must be a sha256 hex digest');
  const label = `verbatim13f ${verdict.verdict.toUpperCase()}`;
  const detail = `claimed ${verdict.claimedPct}% · computed ${verdict.computedPct}% · Δ ${verdict.deltaPctPoints}pp`;
  const short = fingerprint.slice(0, 12);
  const w = 420, h = 64;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}: ${esc(detail)}, fingerprint ${short}">`
    + `<rect width="${w}" height="${h}" rx="8" fill="#0d1117"/>`
    + `<rect width="10" height="${h}" rx="5" fill="${COLOURS[verdict.verdict]}"/>`
    + `<text x="24" y="26" font-family="ui-monospace,monospace" font-size="15" font-weight="700" fill="#f0f6fc">${esc(label)}</text>`
    + `<text x="24" y="47" font-family="ui-monospace,monospace" font-size="12" fill="#8b949e">${esc(detail)} · #${short}</text>`
    + `</svg>`;
}

/** Bundle a verdict (from verifyClaim / verifyAgainstFiling) with its
 * fingerprint and badge. The verdict is deep-copied so later mutation of
 * the caller's object cannot silently invalidate the bundle. */
export function makeBadge(verdict) {
  if (!verdict || typeof verdict !== 'object' || !COLOURS[verdict.verdict])
    throw new TypeError('makeBadge needs a verdict object with verdict pass|warn|fail');
  for (const f of ['claimedPct', 'computedPct', 'deltaPctPoints'])
    if (typeof verdict[f] !== 'number' || !Number.isFinite(verdict[f]))
      throw new TypeError(`verdict.${f} must be a finite number`);
  const copy = JSON.parse(JSON.stringify(verdict));
  const fingerprint = fingerprintOf(copy);
  return { kind: 'verbatim13f-badge', version: 1, fingerprint,
    verdict: copy, svg: badgeSvg(copy, fingerprint) };
}

/** Re-check a bundle: fingerprint must match the enclosed verdict, and the
 * SVG must be exactly the badge that verdict produces (no swapped image).
 * Returns {ok, reasons} rather than throwing, so a pipeline can report
 * every problem at once; malformed bundles are not ok, never exceptions. */
export function checkBadge(bundle) {
  const reasons = [];
  if (!bundle || typeof bundle !== 'object') return { ok: false, reasons: ['bundle is not an object'] };
  if (bundle.kind !== 'verbatim13f-badge') reasons.push(`kind is ${JSON.stringify(bundle.kind)}, expected "verbatim13f-badge"`);
  if (bundle.version !== 1) reasons.push(`unsupported version ${JSON.stringify(bundle.version)}`);
  if (!bundle.verdict || typeof bundle.verdict !== 'object') {
    reasons.push('bundle has no verdict object');
    return { ok: false, reasons };
  }
  let expected = null;
  try { expected = fingerprintOf(bundle.verdict); }
  catch (e) { reasons.push(`verdict cannot be canonicalised: ${e.message}`); }
  if (expected && bundle.fingerprint !== expected)
    reasons.push('fingerprint mismatch: verdict was edited after fingerprinting (or fingerprint was)');
  if (expected) {
    try {
      if (bundle.svg !== badgeSvg(bundle.verdict, expected))
        reasons.push('svg does not match the enclosed verdict and fingerprint');
    } catch (e) { reasons.push(`svg cannot be reproduced: ${e.message}`); }
  }
  return { ok: reasons.length === 0, reasons,
    ...(expected ? { fingerprint: expected } : {}) };
}
