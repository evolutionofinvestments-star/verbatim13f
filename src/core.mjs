import { createHash } from 'node:crypto';

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** Claim/API numbers must be real finite numbers — no bool/string/empty coercion. */
const num = (v, name) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError(`${name} must be a finite number`);
  return v;
};
/** XML numeric text: strict decimal only (no hex, commas, scientific, empty). */
const xmlNum = (v, name) => {
  if (v === null || !/^-?\d+(\.\d+)?$/.test(v)) throw new TypeError(`${name} must be a decimal number, got ${JSON.stringify(v)}`);
  const n = Number(v);
  if (!Number.isFinite(n)) throw new TypeError(`${name} is out of range`);
  return n;
};

const decodeEntities = (s) => s
  .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&amp;/g, '&'); // last, so &amp;lt; stays literal &lt;

/** Find `>` closing a tag, respecting quoted attribute values. */
const tagEnd = (s, from) => {
  let q = null;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === '>') return i;
  }
  return -1;
};

/** Extract text of first <name>…</name> (any namespace prefix) in a block, or null. */
const tag = (block, name) => {
  const open = new RegExp(`<(?:[\\w-]+:)?${name}(?=[\\s/>])`, 'i').exec(block);
  if (!open) return null;
  const gt = tagEnd(block, open.index);
  if (gt < 0) return null;
  if (block[gt - 1] === '/') return ''; // self-closing
  const close = new RegExp(`</(?:[\\w-]+:)?${name}\\s*>`, 'i').exec(block.slice(gt + 1));
  if (!close) return null;
  return decodeEntities(block.slice(gt + 1, gt + 1 + close.index).trim());
};

const MAX_XML_BYTES = 32 * 1024 * 1024;

/** Parse an SEC Form 13F information table (namespace-agnostic).
 * valueUnit: 'dollars' (current filings) or 'thousands' (pre-2023 convention).
 * Fails loud on malformed rows: a verification tool must never silently
 * drop or zero a holding, because that corrupts every denominator. */
export function parse13F(xml, { valueUnit = 'dollars' } = {}) {
  if (typeof xml !== 'string') throw new TypeError('not a 13F information table');
  if (xml.length > MAX_XML_BYTES) throw new RangeError('13F document too large');
  const mult = valueUnit === 'thousands' ? 1000
    : valueUnit === 'dollars' ? 1
    : (() => { throw new TypeError('valueUnit must be dollars|thousands'); })();
  // Neutralise CDATA (escape its text) and strip comments, so neither can
  // inject fake rows nor hide real ones. Entities are NOT expanded beyond
  // the five XML predefined + numeric refs: no XXE surface.
  const clean = xml
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'))
    .replace(/<!--[\s\S]*?-->/g, '');
  const rows = [];
  const openRe = /<(?:[\w-]+:)?infoTable(?=[\s/>])/gi;
  let m;
  while ((m = openRe.exec(clean)) !== null) {
    const gt = tagEnd(clean, m.index);
    if (gt < 0) break;
    if (clean[gt - 1] === '/') continue; // self-closing empty row
    const closeRe = /<\/(?:[\w-]+:)?infoTable\s*>/gi;
    closeRe.lastIndex = gt + 1;
    const close = closeRe.exec(clean);
    if (!close) throw new Error('unterminated infoTable row');
    const b = clean.slice(gt + 1, close.index);
    openRe.lastIndex = close.index + close[0].length;
    const issuer = tag(b, 'nameOfIssuer');
    if (!issuer) throw new Error(`infoTable row ${rows.length + 1}: missing nameOfIssuer`);
    const value = xmlNum(tag(b, 'value'), `row ${rows.length + 1} value`) * mult;
    if (!Number.isFinite(value)) throw new RangeError(`row ${rows.length + 1} value out of range`);
    if (value < 0) throw new Error(`row ${rows.length + 1} (${issuer}): negative value`);
    const sharesText = tag(b, 'sshPrnamt');
    const shares = sharesText === null ? 0 : xmlNum(sharesText, `row ${rows.length + 1} sshPrnamt`);
    if (shares < 0) throw new Error(`row ${rows.length + 1} (${issuer}): negative shares`);
    rows.push({ issuer, cusip: tag(b, 'cusip'), titleOfClass: tag(b, 'titleOfClass'), value, shares,
      putCall: tag(b, 'putCall'), investmentDiscretion: tag(b, 'investmentDiscretion') });
  }
  if (!rows.length) throw new Error('no holdings parsed');
  return rows;
}

/** Aggregate split rows (subsidiaries / managers) by CUSIP, falling back to issuer.
 * Put/call rows are kept separate from long rows of the same CUSIP: their
 * 13F value is the underlying's, and merging inflates the long position. */
export function aggregate(rows, { by = 'cusip' } = {}) {
  if (!Array.isArray(rows)) throw new TypeError('rows must be an array');
  if (by !== 'cusip' && by !== 'issuer') throw new TypeError("by must be 'cusip'|'issuer'");
  const map = new Map();
  for (const r of rows) {
    if (!r || typeof r.issuer !== 'string' || !r.issuer.trim()) throw new TypeError('each row needs an issuer');
    const value = num(r.value, `value for ${r.issuer}`);
    if (value < 0) throw new RangeError(`negative value for ${r.issuer}`);
    const shares = r.shares === undefined ? 0 : num(r.shares, `shares for ${r.issuer}`);
    if (shares < 0) throw new RangeError(`negative shares for ${r.issuer}`);
    const cusip = typeof r.cusip === 'string' && r.cusip.trim() ? r.cusip.trim().toUpperCase() : null;
    const base = (by === 'cusip' && cusip) ? cusip : r.issuer.trim().toUpperCase();
    const putCall = typeof r.putCall === 'string' && r.putCall.trim() ? r.putCall.trim() : null;
    const key = putCall ? `${base}|${putCall}` : base;
    const cur = map.get(key) ?? { key, issuer: r.issuer.trim(), cusip, value: 0, shares: 0, rows: 0, ...(putCall ? { putCall } : {}) };
    cur.value += value; cur.shares += shares; cur.rows++;
    if (!Number.isFinite(cur.value) || !Number.isFinite(cur.shares)) throw new RangeError('aggregate overflow');
    map.set(key, cur);
  }
  return [...map.values()].sort((a, b) => b.value - a.value);
}

export function concentration(holdings) {
  if (!Array.isArray(holdings) || !holdings.length) throw new TypeError('holdings must be a non-empty array');
  for (const h of holdings) {
    if (!h || num(h.value, 'holding value') < 0) throw new RangeError('holding values must be non-negative');
  }
  const sorted = [...holdings].sort((a, b) => b.value - a.value); // never trust caller order
  const total = sorted.reduce((s, h) => s + h.value, 0);
  if (!Number.isFinite(total) || total <= 0) throw new Error('total must be positive');
  const shares = sorted.map(h => h.value / total);
  const top = (n) => shares.slice(0, n).reduce((s, x) => s + x, 0) * 100;
  const hhi = shares.reduce((s, x) => s + x * x, 0);
  return { total, positions: sorted.length, top1Pct: top(1), top5Pct: top(5), top10Pct: top(10),
    hhi, effectivePositions: hhi ? 1 / hhi : 0,
    holdings: sorted.map((h, i) => ({ ...h, pct: shares[i] * 100 })) };
}

/** Verify a published claim: components / total should equal claimedPct within tolerance (percentage points). */
export function verifyClaim(claim, sourceText = '') {
  if (!claim || !Array.isArray(claim.components) || !claim.components.length) throw new TypeError('claim.components required');
  const total = num(claim.total, 'total'); if (total <= 0) throw new Error('total must be positive');
  let componentSum = 0;
  for (const c of claim.components) {
    if (!c || typeof c !== 'object') throw new TypeError('each component must be an object');
    const v = num(c.value, `component ${c.name ?? '(unnamed)'}`);
    if (v < 0) throw new RangeError(`component ${c.name ?? '(unnamed)'} is negative`);
    componentSum += v;
  }
  if (!Number.isFinite(componentSum)) throw new RangeError('component sum overflow');
  if (componentSum > total) throw new RangeError('components exceed total: impossible share of a book');
  const computedPct = componentSum / total * 100;
  const claimedPct = num(claim.claimedPct, 'claimedPct');
  if (claimedPct < 0 || claimedPct > 100) throw new RangeError('claimedPct must be between 0 and 100');
  const tolerance = claim.tolerancePctPoints === undefined ? 0.15 : num(claim.tolerancePctPoints, 'tolerancePctPoints');
  if (tolerance < 0 || tolerance > 10) throw new RangeError('tolerancePctPoints must be between 0 and 10');
  const delta = computedPct - claimedPct;
  const verdict = Math.abs(delta) <= tolerance ? 'pass' : Math.abs(delta) <= tolerance * 4 ? 'warn' : 'fail';
  return { id: claim.id ?? null, headline: claim.headline ?? null, verdict,
    claimedPct, computedPct: round(computedPct), deltaPctPoints: round(delta), tolerancePctPoints: tolerance,
    componentSum, total, components: claim.components,
    source: claim.source ?? null,
    provenance: { sourceSha256: sourceText ? sha256(sourceText) : (claim.sourceSha256 ?? null),
      verifiedAt: new Date().toISOString(), method: 'componentSum/total*100' } };
}
const round = (n) => Math.round(n * 10000) / 10000;

/** Quarter-over-quarter diff of two 13F information tables.
 * Headline value changes conflate trading with price moves, so each
 * continuing position is decomposed exactly:
 *   Δvalue = Δshares × prevPrice  (quantity / trading effect)
 *          + currShares × Δprice  (price effect)
 * using implied prices (value/shares). Turnover is half the sum of
 * absolute weight changes (0..1). A share count that jumps by a near-
 * integer ratio while implied price moves by ~the inverse is flagged
 * as a possible split, not a trade — 13F share counts are split-
 * adjusted only as reported, so naive QoQ "bought 10x" claims are a
 * classic creator error this guards against. */
export function diff13F(prevRows, currRows) {
  const prev = new Map(aggregate(prevRows).map(h => [h.key, h]));
  const curr = new Map(aggregate(currRows).map(h => [h.key, h]));
  const prevTotal = [...prev.values()].reduce((s, h) => s + h.value, 0);
  const currTotal = [...curr.values()].reduce((s, h) => s + h.value, 0);
  if (!(prevTotal > 0) || !(currTotal > 0)) throw new Error('both filings must have positive total value');
  const price = (h) => (h && h.shares > 0 ? h.value / h.shares : null);
  const positions = [];
  let turnover = 0;
  for (const key of new Set([...prev.keys(), ...curr.keys()])) {
    const p = prev.get(key) ?? null, c = curr.get(key) ?? null;
    const base = c ?? p;
    const prevWeight = p ? p.value / prevTotal : 0;
    const currWeight = c ? c.value / currTotal : 0;
    turnover += Math.abs(currWeight - prevWeight) / 2;
    const pp = price(p), cp = price(c);
    let status, quantityEffect = null, priceEffect = null, possibleSplit = false;
    if (!p) status = 'new';
    else if (!c) status = 'exited';
    else {
      const dShares = c.shares - p.shares;
      status = dShares > 0 ? 'increased' : dShares < 0 ? 'decreased' : 'unchanged';
      if (pp !== null && cp !== null) {
        quantityEffect = dShares * pp;
        priceEffect = c.shares * (cp - pp);
        if (p.shares > 0 && c.shares > 0) {
          const ratio = c.shares / p.shares;
          const nearest = Math.round(ratio);
          // Split signature: shares scale by ~integer (or 1/integer for
          // reverse) and implied price scales by ~the inverse, so value
          // barely moves relative to the share jump.
          if (nearest >= 2 && Math.abs(ratio - nearest) / nearest < 0.02 &&
              Math.abs(cp * ratio / pp - 1) < 0.25) possibleSplit = true;
          const inv = Math.round(1 / ratio);
          if (inv >= 2 && Math.abs(1 / ratio - inv) / inv < 0.02 &&
              Math.abs(cp * ratio / pp - 1) < 0.25) possibleSplit = true;
        }
      }
    }
    positions.push({
      key, issuer: base.issuer, cusip: base.cusip ?? null,
      ...(base.putCall ? { putCall: base.putCall } : {}),
      status, possibleSplit,
      prevValue: p?.value ?? 0, currValue: c?.value ?? 0,
      valueChange: (c?.value ?? 0) - (p?.value ?? 0),
      prevShares: p?.shares ?? 0, currShares: c?.shares ?? 0,
      shareChange: (c?.shares ?? 0) - (p?.shares ?? 0),
      prevImpliedPrice: pp, currImpliedPrice: cp,
      quantityEffect, priceEffect,
      prevWeightPct: round(prevWeight * 100), currWeightPct: round(currWeight * 100),
      weightChangePctPoints: round((currWeight - prevWeight) * 100),
    });
  }
  positions.sort((a, b) => Math.abs(b.valueChange) - Math.abs(a.valueChange));
  const count = (s) => positions.filter(x => x.status === s).length;
  return {
    prevTotal, currTotal, totalChange: currTotal - prevTotal,
    totalChangePct: round((currTotal / prevTotal - 1) * 100),
    turnover: round(turnover * 10000) / 10000,
    counts: { new: count('new'), exited: count('exited'), increased: count('increased'),
      decreased: count('decreased'), unchanged: count('unchanged'),
      possibleSplits: positions.filter(x => x.possibleSplit).length },
    positions,
    method: 'aggregate by CUSIP (put/call separate); Δvalue = Δshares×prevPrice + currShares×Δprice; turnover = ½Σ|Δweight|',
  };
}

const normIssuer = (s) => s.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

/** Verify a claim directly against a filing's rows: neither the component
 * values nor the total are taken from the claim author — both are recomputed
 * from the aggregated holdings, closing the hole where `verifyClaim` can only
 * check arithmetic on numbers the author supplied. Components select holdings
 * by `cusip` (preferred) or exact normalised `issuer`; an issuer spanning
 * several CUSIPs (share classes) is ambiguous and fails loud rather than
 * silently summing or picking one. A component matches long rows only unless
 * it names `putCall`, because 13F option values are the underlying's and
 * folding them into a long claim inflates it; any excluded option value on a
 * matched CUSIP is disclosed. The denominator is the filing total (all rows,
 * as reported); `pctOfLongBook` is reported alongside when options exist so
 * the denominator choice is never hidden. Duplicate selectors and selectors
 * matching nothing fail loud: a verdict must never double-count or quietly
 * verify a smaller claim than the one published. */
export function verifyAgainstFiling(claim, rows, sourceText = '') {
  if (!claim || !Array.isArray(claim.components) || !claim.components.length)
    throw new TypeError('claim.components required');
  const holdings = aggregate(rows);
  const total = holdings.reduce((s, h) => s + h.value, 0);
  if (!(total > 0)) throw new Error('filing total must be positive');
  const putCallTotal = holdings.filter(h => h.putCall).reduce((s, h) => s + h.value, 0);
  const seen = new Set();
  const components = claim.components.map((c) => {
    if (!c || typeof c !== 'object') throw new TypeError('each component must be an object');
    const cusip = typeof c.cusip === 'string' && c.cusip.trim() ? c.cusip.trim().toUpperCase() : null;
    if (cusip && !/^[0-9A-Z]{9}$/.test(cusip)) throw new TypeError(`component cusip must be 9 alphanumeric characters, got ${JSON.stringify(c.cusip)}`);
    const issuer = typeof c.issuer === 'string' && c.issuer.trim() ? c.issuer.trim() : null;
    if (!cusip && !issuer) throw new TypeError('each component needs a cusip or an issuer to select from the filing');
    const putCall = typeof c.putCall === 'string' && c.putCall.trim() ? c.putCall.trim() : null;
    const label = c.name ?? issuer ?? cusip;
    const matches = holdings.filter(h =>
      (cusip ? h.cusip === cusip : normIssuer(h.issuer) === normIssuer(issuer)) &&
      (putCall ? (h.putCall ?? null) === putCall : !h.putCall));
    if (!matches.length)
      throw new Error(`component ${label}: no ${putCall ?? 'long'} holding in filing for ${cusip ?? issuer}`);
    if (!cusip && new Set(matches.map(h => h.cusip ?? h.key)).size > 1)
      throw new Error(`component ${label}: issuer ${issuer} spans multiple CUSIPs (${matches.map(h => h.cusip).join(', ')}); select by cusip`);
    const h = matches[0];
    if (seen.has(h.key)) throw new Error(`component ${label}: selects holding ${h.key} already claimed by another component (double-count)`);
    seen.add(h.key);
    const excludedPutCallValue = putCall ? 0 : holdings
      .filter(x => x.putCall && (cusip ? x.cusip === cusip : normIssuer(x.issuer) === normIssuer(issuer)))
      .reduce((s, x) => s + x.value, 0);
    return { name: label, cusip: h.cusip ?? cusip, issuer: h.issuer, ...(putCall ? { putCall } : {}),
      value: h.value, shares: h.shares, rowsAggregated: h.rows,
      pctOfFiling: round(h.value / total * 100),
      ...(excludedPutCallValue ? { excludedPutCallValue } : {}),
      ...('value' in c ? { authoredValueIgnored: c.value } : {}) };
  });
  const componentSum = components.reduce((s, c) => s + c.value, 0);
  const computedPct = componentSum / total * 100;
  const claimedPct = num(claim.claimedPct, 'claimedPct');
  if (claimedPct < 0 || claimedPct > 100) throw new RangeError('claimedPct must be between 0 and 100');
  const tolerance = claim.tolerancePctPoints === undefined ? 0.15 : num(claim.tolerancePctPoints, 'tolerancePctPoints');
  if (tolerance < 0 || tolerance > 10) throw new RangeError('tolerancePctPoints must be between 0 and 10');
  const delta = computedPct - claimedPct;
  const verdict = Math.abs(delta) <= tolerance ? 'pass' : Math.abs(delta) <= tolerance * 4 ? 'warn' : 'fail';
  const longTotal = total - putCallTotal;
  return { id: claim.id ?? null, headline: claim.headline ?? null, verdict,
    claimedPct, computedPct: round(computedPct), deltaPctPoints: round(delta), tolerancePctPoints: tolerance,
    componentSum, total, ...(putCallTotal ? { longTotal, putCallTotal,
      pctOfLongBook: longTotal > 0 ? round(componentSum / longTotal * 100) : null } : {}),
    components, source: claim.source ?? null,
    provenance: { sourceSha256: sourceText ? sha256(sourceText) : (claim.sourceSha256 ?? null),
      verifiedAt: new Date().toISOString(),
      method: 'components and total recomputed from filing rows (aggregate by CUSIP, put/call separate); authored values ignored' } };
}
