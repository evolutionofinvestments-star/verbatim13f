import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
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
 * source filing hash and method, is inside it. Version 1 is tamper-evidence
 * only. Version 2 adds an Ed25519 signature over a domain-separated payload
 * binding kind, version, fingerprint, SVG and the optional signer label.
 * A signature made with a key embedded in the bundle proves only that the
 * holder of that private key signed it — identity comes from pinning the
 * public key out of band (checkBadge trustedPublicKeys / CLI --trusted-key),
 * never from the bundle asserting its own signer label. Re-running
 * verify-filing on the cited filing is still the full numeric check. */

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


const SIGN_DOMAIN = 'verbatim13f-badge-v2\n';

/** Stable key id: SHA-256 of the SubjectPublicKeyInfo DER encoding. */
export function badgeKeyId(publicKey) {
  const key = createPublicKey(publicKey);
  if (key.asymmetricKeyType !== 'ed25519')
    throw new TypeError('badge keys must be Ed25519');
  return createHash('sha256')
    .update(key.export({ type: 'spki', format: 'der' })).digest('hex');
}

/** Generate an Ed25519 badge key pair as PEM strings. The private key is a
 * secret: store it outside the repository and never publish it. */
export function generateBadgeKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  return { algorithm: 'Ed25519', keyId: badgeKeyId(publicKeyPem),
    publicKey: publicKeyPem,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

const signedPayload = ({ fingerprint, svg, signer }) => SIGN_DOMAIN + canonicalise({
  kind: 'verbatim13f-badge', version: 2, fingerprint, svg,
  ...(signer === undefined ? {} : { signer }),
});

const cleanSigner = (signer) => {
  if (signer === undefined) return undefined;
  if (typeof signer !== 'string' || !signer.trim() || signer.length > 120
      || /[\u0000-\u001f\u007f]/.test(signer))
    throw new TypeError('signer must be a non-empty string of at most 120 printable characters');
  return signer.trim();
};

/** Bundle a verdict (from verifyClaim / verifyAgainstFiling) with its
 * fingerprint and badge. The verdict is deep-copied so later mutation of
 * the caller's object cannot silently invalidate the bundle. */
export function makeBadge(verdict, { privateKey, signer } = {}) {
  if (!verdict || typeof verdict !== 'object' || !COLOURS[verdict.verdict])
    throw new TypeError('makeBadge needs a verdict object with verdict pass|warn|fail');
  for (const f of ['claimedPct', 'computedPct', 'deltaPctPoints'])
    if (typeof verdict[f] !== 'number' || !Number.isFinite(verdict[f]))
      throw new TypeError(`verdict.${f} must be a finite number`);
  const copy = JSON.parse(JSON.stringify(verdict));
  const fingerprint = fingerprintOf(copy);
  const svg = badgeSvg(copy, fingerprint);
  const label = cleanSigner(signer);
  if (privateKey === undefined) {
    if (label !== undefined)
      throw new TypeError('signer label requires a privateKey: an unsigned label proves nothing');
    return { kind: 'verbatim13f-badge', version: 1, fingerprint, verdict: copy, svg };
  }
  let key;
  try { key = createPrivateKey(privateKey); }
  catch { throw new TypeError('privateKey must be a valid Ed25519 private key (PEM or KeyObject)'); }
  if (key.asymmetricKeyType !== 'ed25519')
    throw new TypeError('privateKey must be Ed25519');
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'pem' });
  const signature = {
    algorithm: 'Ed25519', keyId: badgeKeyId(publicKey), publicKey,
    ...(label === undefined ? {} : { signer: label }),
    value: cryptoSign(null,
      Buffer.from(signedPayload({ fingerprint, svg, signer: label }), 'utf8'), key)
      .toString('base64'),
  };
  return { kind: 'verbatim13f-badge', version: 2, fingerprint,
    verdict: copy, svg, signature };
}

/** Re-check a bundle: fingerprint must match the enclosed verdict, and the
 * SVG must be exactly the badge that verdict produces (no swapped image).
 * Version 2 must also carry a valid Ed25519 signature. Options:
 *  - requireSignature: reject unsigned v1 bundles;
 *  - trustedPublicKeys: PEM strings/KeyObjects pinned out of band; a signed
 *    bundle whose key is not in this list fails, however valid its signature.
 * Without pinned keys a valid signature is reported as trust
 * "self-asserted" (key continuity, not identity); with a match it is
 * "trusted". Returns {ok, reasons, ...} rather than throwing, so a pipeline
 * can report every problem at once; malformed bundles are not ok. */
export function checkBadge(bundle, { requireSignature = false, trustedPublicKeys } = {}) {
  const reasons = [];
  if (!bundle || typeof bundle !== 'object') return { ok: false, reasons: ['bundle is not an object'] };
  if (bundle.kind !== 'verbatim13f-badge') reasons.push(`kind is ${JSON.stringify(bundle.kind)}, expected "verbatim13f-badge"`);
  if (bundle.version !== 1 && bundle.version !== 2)
    reasons.push(`unsupported version ${JSON.stringify(bundle.version)}`);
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
  let signed = false, trust = 'unsigned', keyId, signer;
  if (bundle.version === 1) {
    if (bundle.signature !== undefined)
      reasons.push('version 1 bundle must not carry a signature');
    if (requireSignature) reasons.push('unsigned version 1 bundle rejected: signature required');
  } else if (bundle.version === 2) {
    const sig = bundle.signature;
    if (!sig || typeof sig !== 'object') {
      reasons.push('version 2 bundle has no signature object');
    } else {
      signer = sig.signer;
      if (sig.algorithm !== 'Ed25519')
        reasons.push(`unsupported signature algorithm ${JSON.stringify(sig.algorithm)}`);
      let label;
      try { label = cleanSigner(sig.signer); }
      catch (e) { reasons.push(`invalid signer label: ${e.message}`); }
      if (label !== sig.signer && sig.signer !== undefined)
        reasons.push('signer label is not in canonical (trimmed) form');
      try {
        keyId = badgeKeyId(sig.publicKey);
        if (sig.keyId !== keyId)
          reasons.push('signature keyId does not match the enclosed public key');
        const value = typeof sig.value === 'string' ? Buffer.from(sig.value, 'base64') : null;
        if (!value || value.length !== 64 || value.toString('base64') !== sig.value) {
          reasons.push('signature value is not canonical base64 for a 64-byte Ed25519 signature');
        } else if (expected && sig.algorithm === 'Ed25519') {
          signed = cryptoVerify(null,
            Buffer.from(signedPayload({ fingerprint: bundle.fingerprint, svg: bundle.svg, signer: sig.signer }), 'utf8'),
            createPublicKey(sig.publicKey), value);
          if (!signed) reasons.push('signature does not verify against the enclosed public key');
        }
      } catch (e) { reasons.push(`signature public key is unusable: ${e.message}`); }
      if (trustedPublicKeys !== undefined) {
        let trustedIds = [];
        try {
          if (!Array.isArray(trustedPublicKeys) || trustedPublicKeys.length === 0)
            throw new TypeError('trustedPublicKeys must be a non-empty array');
          trustedIds = trustedPublicKeys.map(k => badgeKeyId(k));
        } catch (e) { reasons.push(`trusted key list is unusable: ${e.message}`); }
        if (keyId && trustedIds.length && !trustedIds.includes(keyId))
          reasons.push('signing key is not in the trusted key list');
        else if (signed && keyId && trustedIds.includes(keyId)) trust = 'trusted';
      } else if (signed) trust = 'self-asserted';
    }
  }
  return { ok: reasons.length === 0, reasons, signed, trust,
    ...(expected ? { fingerprint: expected } : {}),
    ...(keyId ? { keyId } : {}),
    ...(signer !== undefined ? { signer } : {}) };
}
