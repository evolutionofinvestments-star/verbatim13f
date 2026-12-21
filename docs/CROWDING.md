# Crowding methodology

`crowd` compares N 13F filings from (ideally) the same report period and
answers: which names are crowded, which books are clones of each other,
and how much of each book would need the same exit door at the same time?

## Three lenses, because each alone lies

1. **Breadth** — holder count / fraction. A name in 9 of 10 books looks
   like consensus until you see it is 0.1% in each: index-hugging.
2. **Depth** — *median* weight among holders (mean is reported too).
   Median so one 40% whale cannot disguise nine token positions.
3. **Pairwise overlap** — `Σ min(wᵢ, wⱼ)` over shared names, the
   complement of active share, plus cosine similarity of weight vectors
   and Jaccard of name sets. Two books holding identical names at 90/10
   vs 10/90 have Jaccard 1.0 but overlap 20% — overlap is the honest
   number, because forced selling scales with weight, not name count.

## crowdingIndex

```
50 × holderFraction + 50 × min(1, medianWeightPct / 5)
```

Breadth and depth contribute equally; depth saturates at a 5% median
position. This is a transparent heuristic for ranking, **not** a
liquidity or exit-risk model. Both components ship in the output
(`holderPct`, `medianWeightPct`) so readers can re-weight or ignore it.

## Derived views

- **Crowded exposure** per manager: share of the book in names held by
  at least half the filings. **Solo exposure**: names nobody else holds.
- **Uniqueness**: 100 − average pairwise overlap with every other book.
- **Consensus portfolio**: equal-weight average weight per name
  (non-holders count as 0) — the naive "average manager" book.
- **Herding summary**: average/max pairwise overlap, names in ≥half the
  books, names in every book, solo names.

## Guardrails inherited from the core

- Split subsidiary/manager rows aggregate by CUSIP before any math.
- Put/call rows stay separate from long rows of the same CUSIP; option
  overlays never inflate long crowding.
- Malformed rows fail loud in the parser; nothing is silently zeroed.
- CLI output stamps SHA-256 provenance per input file.

## Limitations (honest)

- 13F is long-only US equity, filed up to 45 days after quarter-end.
  This is crowding *as reported*, not live positioning; by publication
  the crowd may already have left.
- No shares-outstanding denominator: a name can be crowded among these
  managers yet trivial versus float, or vice versa. Float-relative
  crowding needs a shares-outstanding source this tool does not fake.
- Manager selection is the user's: crowding among 3 hand-picked funds
  says nothing about the whole market. Garbage cohort, garbage index.
- Mixing report periods mixes positioning regimes; the tool cannot
  detect it from information tables alone, so it warns instead.
