import { aggregate } from './core.mjs';

const round = (n, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Cross-manager crowding analysis over N 13F filings.
 *
 * A single filing says what one manager owns. It cannot say whether that
 * bet is lonely or crowded — the question that decides how violently a
 * name can gap when everyone exits through the same door. This engine
 * answers it with three complementary lenses, because each alone lies:
 *
 *  1. Holder breadth — in how many books does the name appear at all?
 *     (A name in 9/10 books at 0.1% is index-hugging, not conviction.)
 *  2. Weight depth — median weight among holders. Median, not mean, so
 *     one 40% whale cannot disguise nine token positions as consensus.
 *  3. Pairwise overlap — Σ min(wᵢ,wⱼ) between every pair of books (the
 *     complement of active share), plus cosine similarity of the weight
 *     vectors. Overlap is in portfolio-weight space, so two managers
 *     holding the same names at wildly different sizes score low, as
 *     they should: they will not be forced sellers of the same size.
 *
 * crowdingIndex (0–100) is a transparent heuristic, not a risk model:
 *   50 × holderFraction + 50 × min(1, medianWeightPct / 5)
 * i.e. breadth and depth contribute equally, depth saturating at a 5%
 * median position. Both components are reported alongside so any reader
 * can re-weight or ignore the composite.
 *
 * Put/call rows stay separate from long rows of the same CUSIP (via
 * aggregate), so option overlays never inflate long crowding.
 *
 * Caller responsibility: filings should be the same report period.
 * 13F is long-only US equity with a 45-day lag; crowding here is
 * crowding *as reported*, not live positioning. See docs/CROWDING.md.
 */
export function crowd13F(filings, { topN = 25 } = {}) {
  if (!Array.isArray(filings) || filings.length < 2)
    throw new TypeError('crowd13F needs at least two filings');
  if (!Number.isInteger(topN) || topN < 1 || topN > 500)
    throw new RangeError('topN must be an integer between 1 and 500');
  const names = new Set();
  const books = filings.map((f, i) => {
    if (!f || typeof f.name !== 'string' || !f.name.trim())
      throw new TypeError(`filing ${i + 1} needs a name`);
    const name = f.name.trim();
    if (names.has(name)) throw new TypeError(`duplicate filing name: ${name}`);
    names.add(name);
    if (!Array.isArray(f.rows) || !f.rows.length)
      throw new TypeError(`filing ${name} needs rows`);
    const holdings = aggregate(f.rows);
    const total = holdings.reduce((s, h) => s + h.value, 0);
    if (!(total > 0)) throw new Error(`filing ${name} has non-positive total value`);
    const weights = new Map(holdings.map(h => [h.key, h.value / total]));
    return { name, holdings, total, weights };
  });
  const n = books.length;
  const aggregateTotal = books.reduce((s, b) => s + b.total, 0);

  // Per-name breadth/depth across all books.
  const byKey = new Map();
  for (const b of books) {
    for (const h of b.holdings) {
      const e = byKey.get(h.key) ?? {
        key: h.key, issuer: h.issuer, cusip: h.cusip ?? null,
        ...(h.putCall ? { putCall: h.putCall } : {}),
        holders: [], aggregateValue: 0, weightsPct: [],
      };
      e.holders.push(b.name);
      e.aggregateValue += h.value;
      e.weightsPct.push(round(b.weights.get(h.key) * 100));
      byKey.set(h.key, e);
    }
  }
  const crowded = [...byKey.values()].map(e => {
    const holderFraction = e.holders.length / n;
    const medianWeightPct = median(e.weightsPct);
    return {
      ...e,
      holderCount: e.holders.length,
      holderPct: round(holderFraction * 100),
      aggregateSharePct: round(e.aggregateValue / aggregateTotal * 100),
      medianWeightPct: round(medianWeightPct),
      meanWeightPct: round(e.weightsPct.reduce((s, x) => s + x, 0) / e.weightsPct.length),
      maxWeightPct: Math.max(...e.weightsPct),
      crowdingIndex: round(50 * holderFraction + 50 * Math.min(1, medianWeightPct / 5), 2),
      // Equal-weight consensus weight: what a naive "average manager" holds.
      consensusWeightPct: round(e.weightsPct.reduce((s, x) => s + x, 0) / n),
    };
  }).sort((a, b) => b.crowdingIndex - a.crowdingIndex || b.aggregateValue - a.aggregateValue);

  // Pairwise book similarity.
  const pairs = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = books[i], b = books[j];
      let overlap = 0, dot = 0, shared = 0;
      const [small, big] = a.weights.size <= b.weights.size ? [a, b] : [b, a];
      for (const [key, w] of small.weights) {
        const w2 = big.weights.get(key);
        if (w2 !== undefined) { overlap += Math.min(w, w2); dot += w * w2; shared++; }
      }
      const norm = (book) => Math.sqrt([...book.weights.values()].reduce((s, w) => s + w * w, 0));
      const denom = norm(a) * norm(b);
      const union = a.weights.size + b.weights.size - shared;
      pairs.push({
        a: a.name, b: b.name, sharedNames: shared,
        overlapPct: round(overlap * 100),
        cosine: round(denom ? dot / denom : 0),
        jaccard: round(union ? shared / union : 0),
      });
    }
  }
  pairs.sort((x, y) => y.overlapPct - x.overlapPct);
  const avgOverlapPct = pairs.length
    ? round(pairs.reduce((s, p) => s + p.overlapPct, 0) / pairs.length) : 0;

  // Per-manager summary: how much of this book sits in crowded names
  // (held by at least half the managers) vs solo names (held by nobody else).
  const holderCount = new Map(crowded.map(c => [c.key, c.holderCount]));
  const managers = books.map(b => {
    let crowdedExposure = 0, soloExposure = 0;
    for (const [key, w] of b.weights) {
      const hc = holderCount.get(key);
      if (hc * 2 >= n) crowdedExposure += w;
      if (hc === 1) soloExposure += w;
    }
    const mine = pairs.filter(p => p.a === b.name || p.b === b.name);
    const myAvgOverlap = mine.length
      ? mine.reduce((s, p) => s + p.overlapPct, 0) / mine.length : 0;
    const sorted = [...b.holdings].sort((x, y) => y.value - x.value);
    const hhi = [...b.weights.values()].reduce((s, w) => s + w * w, 0);
    return {
      name: b.name, total: b.total, positions: b.holdings.length,
      top1Pct: round(sorted[0].value / b.total * 100),
      top5Pct: round(sorted.slice(0, 5).reduce((s, h) => s + h.value, 0) / b.total * 100),
      hhi: round(hhi, 6),
      avgOverlapPct: round(myAvgOverlap),
      uniquenessPct: round(100 - myAvgOverlap),
      crowdedExposurePct: round(crowdedExposure * 100),
      soloExposurePct: round(soloExposure * 100),
    };
  });

  return {
    managers: managers.sort((a, b) => b.crowdedExposurePct - a.crowdedExposurePct),
    filingCount: n,
    distinctNames: byKey.size,
    aggregateTotal,
    herding: {
      avgPairwiseOverlapPct: avgOverlapPct,
      maxPairwiseOverlapPct: pairs[0]?.overlapPct ?? 0,
      namesInAtLeastHalfTheBooks: crowded.filter(c => c.holderCount * 2 >= n).length,
      namesInEveryBook: crowded.filter(c => c.holderCount === n).length,
      soloNames: crowded.filter(c => c.holderCount === 1).length,
    },
    crowdedNames: crowded.slice(0, topN),
    consensusPortfolio: [...crowded]
      .sort((a, b) => b.consensusWeightPct - a.consensusWeightPct)
      .slice(0, topN)
      .map(c => ({ key: c.key, issuer: c.issuer, consensusWeightPct: c.consensusWeightPct, holderCount: c.holderCount })),
    pairs,
    method: 'aggregate by CUSIP (put/call separate); overlap = Σ min(wᵢ,wⱼ); '
      + 'crowdingIndex = 50×holderFraction + 50×min(1, medianWeightPct/5); '
      + 'crowded = held by ≥ half the filings; consensus = equal-weight average weight',
    caveats: [
      'Filings should share a report period; mixing quarters mixes positioning regimes.',
      '13F is long-only US equity, reported up to 45 days after quarter-end: crowding as reported, not live positioning.',
      'crowdingIndex is a transparent heuristic with reported components, not a liquidity or exit-risk model.',
    ],
  };
}
