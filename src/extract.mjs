import { sha256, verifyClaim } from './core.mjs';

/**
 * Claim extraction from prose (captions, newsletters, articles).
 *
 * Deterministic, no model: a percentage only becomes a share-of-book claim
 * when the sentence carries share context, money only counts when it has a
 * currency or a magnitude unit, and every extracted number keeps its
 * character span in the source so a human can audit the parse. Anything
 * ambiguous is reported as partial/rejected with the reason — extraction
 * must never invent a component, a total, or a denominator. In particular a
 * percentage plus components with no stated total is NOT verifiable: the
 * implied total is derived from the claim itself, so checking against it
 * would be circular.
 */

const MAX_TEXT = 1024 * 1024;

const UNIT_MULT = {
  thousand: 1e3, k: 1e3,
  million: 1e6, mn: 1e6, m: 1e6,
  billion: 1e9, bn: 1e9, b: 1e9,
  trillion: 1e12, tn: 1e12, t: 1e12,
  lakh: 1e5, crore: 1e7, cr: 1e7, 'lakh crore': 1e12,
};
const CURRENCY = { $: 'USD', usd: 'USD', dollars: 'USD', '₹': 'INR', rs: 'INR', inr: 'INR', rupees: 'INR', '€': 'EUR', eur: 'EUR', euros: 'EUR', '£': 'GBP', gbp: 'GBP', pounds: 'GBP' };

const round = (n, d = 4) => Math.round(n * 10 ** d) / 10 ** d;

/** Sentence spans, decimal points (80.8) never split. */
function sentences(text) {
  const out = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n' || ((c === '.' || c === '!' || c === '?' || c === ';') &&
        !(/\d/.test(text[i - 1] ?? '') && /\d/.test(text[i + 1] ?? '')))) {
      const raw = text.slice(start, i + 1);
      if (raw.trim()) out.push({ text: raw.trim(), start: start + (raw.length - raw.trimStart().length) });
      start = i + 1;
    }
  }
  const raw = text.slice(start);
  if (raw.trim()) out.push({ text: raw.trim(), start: start + (raw.length - raw.trimStart().length) });
  return out;
}

/** Western 1,234,567 or Indian 12,34,567 grouping; anything else is a typo, not a number. */
const validGrouping = (s) => !s.includes(',') ||
  /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s) || /^\d{1,2}(,\d{2})*,\d{3}(\.\d+)?$/.test(s);

const MONEY_RE = /(?<cur>[$₹€£]|USD|INR|EUR|GBP|Rs\.?)?[ \u00a0]?(?<num>\d[\d,]*(?:\.\d+)?)[ \u00a0]?(?<unit>lakh[ \u00a0]crore|crore|lakh|trillion|billion|million|thousand|tn|bn|mn|cr|[TBMK])?\b(?:[ \u00a0](?<trail>dollars|rupees|euros|pounds))?/gi;

function moneyAmounts(sentence, warnings) {
  const out = [];
  for (const m of sentence.matchAll(MONEY_RE)) {
    const { cur, num, unit, trail } = m.groups;
    const longUnit = unit && unit.length > 2;
    if (!cur && !trail && !longUnit) continue; // bare number: year, count, quarter — not money
    if (unit && unit.length === 1 && !cur && !trail) continue; // "19B" alone is ambiguous
    if (!validGrouping(num)) {
      warnings.push(`amount "${m[0].trim()}" has malformed digit grouping and was ignored`);
      continue;
    }
    const mult = unit ? UNIT_MULT[unit.toLowerCase().replace(/\u00a0/g, ' ')] : 1;
    const decimals = num.includes('.') ? num.split('.')[1].length : 0;
    const value = Number(num.replace(/,/g, '')) * mult;
    if (!Number.isFinite(value) || value <= 0) continue;
    out.push({
      raw: m[0].trim(), value, currency: CURRENCY[(cur ?? trail ?? '').toLowerCase().replace('.', '')] ?? null,
      span: [m.index, m.index + m[0].length],
      // Half a unit of the last printed digit: "$19.68 billion" is ±$5m, and
      // that rounding belongs in the tolerance, not in a false fail.
      roundingHalfUnit: 0.5 * 10 ** -decimals * mult,
    });
  }
  return out;
}

const QUALIFIERS = [
  [/^(nearly|almost|just under|under|below|less than|at most)$/i, 'at-most'],
  [/^(over|more than|above|at least)$/i, 'at-least'],
  [/^(about|around|roughly|approximately|~|≈)$/i, 'approx'],
];
const PCT_RE = /(?<qual>nearly|almost|just under|less than|more than|at least|at most|about|around|roughly|approximately|under|below|over|above|~|≈)?[ \u00a0]?(?<lo>\d+(?:\.\d+)?)(?:[ \u00a0]?(?:[-–—]|to)[ \u00a0]?(?<hi>\d+(?:\.\d+)?))?[ \u00a0]?(?<mark>%|percentage[ \u00a0]points?|percent|per[ \u00a0]cent)(?<pp>[ \u00a0]?(?:percentage[ \u00a0]points?|pp)\b)?/gi;

const WORD_NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const WORD_DEN = { half: 2, halves: 2, third: 3, thirds: 3, quarter: 4, quarters: 4, fifth: 5, fifths: 5, tenth: 10, tenths: 10 };
const FRACTION_RE = /\b(?<n>one|two|three|four|five|six|seven|eight|nine)[-\u00a0 ](?<d>halves|half|thirds?|quarters?|fifths?|tenths?)\b|\b(?<bare>half|a quarter|three[-\u00a0 ]quarters)\b|\b(?<fn>\d+)\s*\/\s*(?<fd>\d+)\b/gi;

function percentages(sentence) {
  const out = [];
  for (const m of sentence.matchAll(PCT_RE)) {
    const { qual, lo, hi, pp } = m.groups;
    const qualifier = QUALIFIERS.find(([re]) => qual && re.test(qual))?.[1] ?? 'exact';
    out.push({
      raw: m[0].trim(), span: [m.index, m.index + m[0].length], qualifier,
      claimedPct: hi ? null : Number(lo),
      claimedPctRange: hi ? [Number(lo), Number(hi)] : null,
      decimals: lo.includes('.') ? lo.split('.')[1].length : 0,
      percentagePoints: Boolean(pp) || /^percentage/i.test(m.groups.mark),
    });
  }
  if (!out.length) {
    for (const m of sentence.matchAll(FRACTION_RE)) {
      const { n, d, bare, fn, fd } = m.groups;
      let pct = null;
      if (n) pct = WORD_NUM[n.toLowerCase()] / WORD_DEN[d.toLowerCase()] * 100;
      else if (bare) pct = /half/i.test(bare) ? 50 : /three/i.test(bare) ? 75 : 25;
      else if (Number(fd) > 1 && Number(fd) <= 20 && Number(fn) < Number(fd)) pct = Number(fn) / Number(fd) * 100;
      if (pct !== null && pct > 0 && pct <= 100)
        out.push({ raw: m[0].trim(), span: [m.index, m.index + m[0].length], qualifier: 'approx',
          claimedPct: round(pct), claimedPctRange: null, decimals: 0, percentagePoints: false, fraction: true });
    }
  }
  return out;
}

const SHARE_CONTEXT = /\b(?:book|portfolio|holdings?|assets?|aum|stake|position|fund|net worth)\b/i;
const SHARE_VERB = /\b(?:accounts? for|makes? up|represents?|comprises?|concentrated in|sits? in|held in|of (?:the|its|his|her|their|a|an))\b/i;
const GROWTH_BEFORE = /\b(?:rose|fell|grew|grow\w*|up|down|increas\w*|declin\w*|jump\w*|drop\w*|gain\w*|return\w*|surg\w*|slid|climb\w*)\b[^%]{0,24}$/i;

const NAME_STOP = new Set(['The', 'A', 'An', 'In', 'And', 'With', 'Of', 'Its', 'His', 'Her', 'Their', 'That', 'This', 'It', 'Total']);
function componentName(sentence, amount) {
  const before = sentence.slice(0, amount.span[0]).replace(/\(\s*$/, '');
  const tail = before.split(/[,;:]/).pop();
  const back = /([A-Z][\w&.'-]*(?:[ \u00a0]+(?:[A-Z][\w&.'-]*|of|the|&)){0,4})[ \u00a0]*(?:\(|:|at|worth|valued at|totalling|totaling)?[ \u00a0]*$/.exec(tail);
  if (back) {
    const words = back[1].trim().split(/\s+/).filter(w => !NAME_STOP.has(w));
    const name = words.join(' ').replace(/'s$/, '');
    if (name && !SHARE_CONTEXT.test(name)) return name;
  }
  const after = sentence.slice(amount.span[1], amount.span[1] + 60);
  const fwd = /^[ \u00a0]*(?:in|of)[ \u00a0]+([A-Z][\w&.'-]*(?:[ \u00a0]+[A-Z][\w&.'-]*){0,3})/.exec(after);
  if (fwd && !SHARE_CONTEXT.test(fwd[1])) return fwd[1].trim();
  return null;
}

function isTotal(sentence, amount) {
  const before = sentence.slice(Math.max(0, amount.span[0] - 45), amount.span[0]);
  const after = sentence.slice(amount.span[1], amount.span[1] + 45);
  if (/\bout of[ \u00a0]+(?:a|an|the|its|his|her|their)?[ \u00a0]*$/i.test(before)) return true;
  if (/^[ \u00a0]*(?:book|portfolio|holdings?|assets?|in total|total)\b/i.test(after)) return true;
  if (/\b(?:total|book|portfolio|holdings?|assets?|aum)(?:[ \u00a0]+(?:worth|valued at|of|totalling|totaling|is|was|:))?[ \u00a0]*(?:a|an|the|its)?[ \u00a0]*\(?[ \u00a0]*$/i.test(before)) return true;
  return false;
}

const subjectOf = (s) => /([A-Z][\w&.'-]*(?:[ \u00a0]+[A-Z][\w&.'-]*){0,3})'s[ \u00a0]+(?:reported[ \u00a0]+)?(?:book|portfolio|holdings?)/.exec(s)?.[1] ?? null;
const periodOf = (s) =>
  /\bQ[1-4][ \u00a0]?\d{4}\b/.exec(s)?.[0].replace(/\s+/, ' ') ??
  /\bquarter ended[ \u00a0]+(\d{4}-\d{2}-\d{2})/i.exec(s)?.[1] ??
  /\bas of[ \u00a0]+(\d{4}-\d{2}-\d{2})/i.exec(s)?.[1] ?? null;

/**
 * Extract share-of-book claims from prose.
 * Returns { claims, rejected, provenance }. Each claim is 'verifiable' only
 * when percentage, named-or-unnamed components and a stated total in one
 * currency are all present; otherwise 'partial' with `missing` naming what
 * a human must supply. Verifiable claims carry a `claimSpec` ready for
 * verifyClaim(), with tolerance derived from the printed rounding.
 */
export function extractClaims(text, { source = null } = {}) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  if (text.length > MAX_TEXT) throw new RangeError('text too large');
  const claims = [], rejected = [];

  for (const sent of sentences(text)) {
    const s = sent.text;
    const pcts = percentages(s);
    if (!pcts.length) continue;
    const warnings = [];
    const amounts = moneyAmounts(s, warnings);
    const shareContext = SHARE_CONTEXT.test(s) || SHARE_VERB.test(s) || amounts.length > 0;

    for (const pct of pcts) {
      const base = { headline: s, sentenceSpan: [sent.start, sent.start + s.length],
        claimedPct: pct.claimedPct, claimedPctRange: pct.claimedPctRange, qualifier: pct.qualifier,
        subject: subjectOf(s), period: periodOf(s),
        spans: { pct: [sent.start + pct.span[0], sent.start + pct.span[1]] } };
      if (pct.percentagePoints) { rejected.push({ ...base, reason: 'percentage points, not a share of a book' }); continue; }
      if (pct.claimedPct !== null && pct.claimedPct > 100) { rejected.push({ ...base, reason: `claimed ${pct.claimedPct}% exceeds 100%: cannot be a share of a book` }); continue; }
      const beforePct = s.slice(Math.max(0, pct.span[0] - 40), pct.span[0]);
      const shareAfter = /^[^,;.]{0,40}\b(?:of|in)\b[^,;.]{0,40}\b(?:book|portfolio|holdings?|assets?|fund)\b/i
        .test(s.slice(pct.span[1], pct.span[1] + 90));
      if (GROWTH_BEFORE.test(beforePct) && !shareAfter) {
        rejected.push({ ...base, reason: 'growth/return percentage, not a share of a book' }); continue;
      }
      if (!shareContext) { rejected.push({ ...base, reason: 'no share-of-book context (book/portfolio/holdings or money amounts)' }); continue; }

      const claimWarnings = [...warnings];
      let components = [], total = null;
      if (pcts.filter(p => !p.percentagePoints).length > 1) {
        claimWarnings.push('multiple percentages in one sentence: money-to-claim assignment is ambiguous, amounts not assigned');
      } else {
        for (const a of amounts) {
          if (isTotal(s, a)) {
            if (total) claimWarnings.push(`second total-like amount "${a.raw}" ignored; first total kept`);
            else total = a;
          } else {
            components.push({ name: componentName(s, a), value: a.value, raw: a.raw, currency: a.currency,
              span: [sent.start + a.span[0], sent.start + a.span[1]], roundingHalfUnit: a.roundingHalfUnit });
          }
        }
      }
      const currencies = new Set([...components.map(c => c.currency), total?.currency].filter(Boolean));
      const componentSum = components.reduce((x, c) => x + c.value, 0);
      const missing = [];
      if (!components.length) missing.push('components');
      if (!total) missing.push('total');
      if (currencies.size > 1) { missing.push('single currency'); claimWarnings.push(`mixed currencies (${[...currencies].join(', ')}): amounts are not comparable without conversion`); }
      if (total && componentSum > total.value) claimWarnings.push('components exceed the stated total: impossible share of a book');
      const names = components.map(c => c.name).filter(Boolean);
      if (new Set(names).size !== names.length) claimWarnings.push('duplicate component name: split rows should be aggregated before verifying');
      if (components.some(c => !c.name)) claimWarnings.push('unnamed component amount: name must be supplied before publishing a verdict');

      const claim = { ...base, components, total: total?.value ?? null, totalRaw: total?.raw ?? null,
        currency: currencies.size === 1 ? [...currencies][0] : null,
        completeness: missing.length ? 'partial' : 'verifiable', missing, warnings: claimWarnings };
      if (total) claim.spans.total = [sent.start + total.span[0], sent.start + total.span[1]];
      // Implied figures are arithmetic on the claim, never evidence for it.
      if (!total && components.length && pct.claimedPct > 0)
        claim.impliedTotal = round(componentSum / (pct.claimedPct / 100), 2);
      if (total && !components.length && pct.claimedPct !== null)
        claim.impliedComponentSum = round(total.value * pct.claimedPct / 100, 2);

      if (claim.completeness === 'verifiable') {
        const pctHalf = pct.fraction ? 2.5 : 0.5 * 10 ** -pct.decimals;
        const relErr = components.reduce((x, c) => x + c.roundingHalfUnit, 0) / componentSum +
          total.roundingHalfUnit / total.value;
        const refPct = pct.claimedPct ?? pct.claimedPctRange[1];
        const tolerance = Math.min(10, round(pctHalf + refPct * relErr));
        claim.suggestedTolerancePctPoints = tolerance;
        if (tolerance > 2) claimWarnings.push(`printed rounding is too coarse to verify tightly (suggested tolerance ±${tolerance}pp)`);
        if (pct.claimedPct !== null) claim.claimSpec = { headline: s, total: total.value,
          components: components.map(c => ({ name: c.name, value: c.value })),
          claimedPct: pct.claimedPct, tolerancePctPoints: tolerance, source };
      }
      claims.push(claim);
    }
  }
  return { claims, rejected,
    provenance: { sourceSha256: sha256(text), method: 'extractClaims: deterministic prose parse, spans are character offsets into the source text' } };
}

/**
 * Verify one extracted claim against its own stated components and total.
 * Returns null when the claim is partial — there is nothing honest to check.
 * Bound qualifiers ("nearly 90%", "over 40%") are checked as bounds, not as
 * equalities the author never claimed.
 */
export function verifyExtracted(claim) {
  if (!claim || claim.completeness !== 'verifiable') return null;
  const componentSum = claim.components.reduce((x, c) => x + c.value, 0);
  const computedPct = round(componentSum / claim.total * 100);
  const tolerance = claim.suggestedTolerancePctPoints ?? 0.15;
  if (claim.claimedPctRange) {
    const [lo, hi] = claim.claimedPctRange;
    return { verdict: computedPct >= lo - tolerance && computedPct <= hi + tolerance ? 'pass' : 'fail',
      computedPct, claimedPctRange: [lo, hi], tolerancePctPoints: tolerance };
  }
  if (claim.qualifier === 'at-most')
    return { verdict: computedPct <= claim.claimedPct + tolerance ? 'pass' : 'fail',
      computedPct, claimedPct: claim.claimedPct, qualifier: claim.qualifier, tolerancePctPoints: tolerance };
  if (claim.qualifier === 'at-least')
    return { verdict: computedPct >= claim.claimedPct - tolerance ? 'pass' : 'fail',
      computedPct, claimedPct: claim.claimedPct, qualifier: claim.qualifier, tolerancePctPoints: tolerance };
  const r = verifyClaim(claim.claimSpec);
  return { verdict: r.verdict, computedPct: r.computedPct, claimedPct: r.claimedPct,
    deltaPctPoints: r.deltaPctPoints, tolerancePctPoints: r.tolerancePctPoints };
}
