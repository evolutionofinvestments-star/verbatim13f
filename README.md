# Verbatim13F

**Recompute financial claims from SEC filings — with a reproducible audit trail.**

## The problem
Finance creators and newsletters publish viral percentage claims ("80.8% of Nvidia's book sits in two names") derived from SEC Form 13F filings. Readers cannot check them without manually downloading filings, aggregating split subsidiary rows, and redoing the arithmetic. Creators make silent errors: wrong denominators, pre-2023 values reported in thousands, duplicate share classes, stale quarters. Existing tools either show raw filings (EDGAR), show holdings dashboards (no claim checking), or are closed data terminals. None answer: *is this specific published number correct, and can I reproduce it?*

Who suffers: readers acting on wrong numbers, honest creators whose credibility dies on one arithmetic slip, and researchers who need provenance.

## What Verbatim13F does
1. **Parses** SEC 13F information tables (namespace-agnostic, dollars or legacy thousands).
2. **Aggregates** split rows by CUSIP (subsidiaries, managers) before computing shares — the step manual checks miss.
3. **Verifies** a claim spec (components, total, claimed %) and returns pass/warn/fail with the exact delta in percentage points.
4. **Measures concentration**: top-1/5/10 share, Herfindahl index, effective positions.
5. **Diffs quarters** (`diff`): new/exited/increased/decreased positions, exact decomposition of each value change into trading (Δshares × prev price) vs price effect, portfolio turnover, and a possible-split flag so a 10:1 split is never reported as "bought 10x".
6. **Fetches from EDGAR by CIK** (`fetch`), pinned to a date: the filing authoritative on that date (amendments supersede within a period), with value units keyed on filing date — dollars from 2023-01-03, thousands before, so a late amendment never inflates 1000×.
7. **Diffs two EDGAR periods by CIK** (`fetch-diff`): latest two periods by default, or explicit `--from`/`--to`. Both sides are pinned to the same `--as-of` (an amendment to the earlier period supersedes it — the diff is *as known on* that date, not as first reported), each side's unit is keyed on its own filing date so a 2022→2023 diff scales thousands and dollars correctly, and a non-adjacent period gap is flagged instead of being sold as quarter-over-quarter.
8. **Measures crowding across managers** (`crowd`): holder breadth, median weight depth, pairwise overlap Σ min(wᵢ,wⱼ) + cosine + Jaccard, per-manager crowded/solo exposure and uniqueness, an equal-weight consensus portfolio, and a transparent crowdingIndex whose components are reported so it can be re-weighted or ignored. See [docs/CROWDING.md](docs/CROWDING.md).
9. **Fetches one cited filing exactly** (`fetch-accession`): by accession number, with no date pinning and no amendment substitution, so a claim naming an accession stays re-verifiable after a 13F-HR/A supersedes it. If a later filing for the same period has superseded it, `supersededBy` says so — an exact-but-stale verdict cannot be passed off as current. The accession must belong to that CIK and be a holdings report; a mismatched pairing fails loud instead of attributing one manager's book to another.
10. **Verifies against the filing itself** (`verify-filing`): components select holdings by CUSIP (or exact issuer) and both component values and the total are recomputed from the filing — authored numbers in the claim spec are ignored and disclosed, so a verdict cannot be fudged by editing the spec. Share-class ambiguity, missing holdings and duplicate selectors fail loud; put/call value is excluded from a long claim and disclosed, with `pctOfLongBook` reported next to the filing-total percentage.
11. **Issues verdict badges** (`badge` / `check-badge`): a bundle carrying the verdict, a deterministic SVG badge, and a SHA-256 fingerprint over a canonical serialisation of the verdict (sorted keys, finite numbers only, `verifiedAt` excluded so honest re-runs match; the cited filing hash and method are inside it). Editing the computed %, swapping the SVG, or re-pointing the filing hash all fail `check-badge` (exit 2). With `--sign-key <ed25519-private.pem>` the bundle is version 2 and carries an Ed25519 signature binding fingerprint, SVG and signer label. Identity is never self-asserted: a signature checked against the key embedded in the bundle reports `trust: "self-asserted"`; only pinning the publisher's public key out of band (`check-badge --trusted-key <public.pem>`, repeatable, plus `--require-signature` to reject unsigned v1 bundles) reports `trust: "trusted"`, and a valid signature from any other key fails. `badge-keygen` generates a key pair (private key is a secret: keep it out of the repo; publish the public key and its `keyId` for readers to pin).
12. **Extracts claims from prose** (`extract`): deterministic parse of captions/articles into claim specs — percentage (exact, bound qualifiers like "nearly"/"over", ranges, fractions), named components, stated total, subject and period, every number carrying its character span in the source. Growth percentages and percentage points are rejected with reasons, multiple percentages in one sentence never get money assigned by guesswork, and a percentage with components but no stated total is *partial*, never verified against its own implied total (that check would be circular). Tolerance is derived from the printed rounding ("80.8%" and "$19.68 billion" each carry half-a-last-digit), so coarse captions get a wide tolerance and a warning instead of a false fail. `--verify` checks verifiable claims (bounds as bounds) and exits 2 on a fail.
13. **Stamps provenance**: SHA-256 of the source document, method, timestamp — so a verdict can be re-run and audited later.

Zero dependencies. Node ≥ 18.

## Quick start
```bash
npm test
node src/cli.mjs verify examples/nvidia-claim.json
node src/cli.mjs verify examples/berkshire-claim.json
node src/cli.mjs verify-filing examples/apple-claim.json examples/sample-13f.xml
node src/cli.mjs concentration examples/sample-13f.xml --value-unit thousands
node src/cli.mjs diff examples/sample-13f-prev.xml examples/sample-13f.xml
VERBATIM13F_UA="Your Name you@example.com" node src/cli.mjs fetch 1067983 --as-of 2024-02-20
VERBATIM13F_UA="Your Name you@example.com" node src/cli.mjs fetch-accession 1067983 0001067983-22-000001
node src/cli.mjs badge examples/apple-claim.json examples/sample-13f.xml > badge.json && node src/cli.mjs check-badge badge.json
node src/cli.mjs badge examples/apple-claim.json examples/sample-13f.xml --format svg > badge.svg
node src/cli.mjs badge-keygen > badge-keys.json   # secret: store privateKey outside the repo
node src/cli.mjs badge examples/apple-claim.json examples/sample-13f.xml --sign-key badge-private.pem --signer "Your Name" > signed-badge.json
node src/cli.mjs check-badge signed-badge.json --trusted-key badge-public.pem --require-signature
node src/cli.mjs extract examples/caption.txt --verify
node src/cli.mjs crowd examples/manager-a.xml examples/manager-b.xml examples/manager-c.xml
VERBATIM13F_UA="Your Name you@example.com" node src/cli.mjs fetch-diff 1067983            # latest two periods
VERBATIM13F_UA="Your Name you@example.com" node src/cli.mjs fetch-diff 1067983 --from 2022-09-30 --to 2022-12-31
npm run serve   # POST /verify, POST /verify-filing, POST /concentration, POST /diff, POST /crowd, POST /extract, GET /health
```

Example verdict (real filing numbers, Q3 2026):
```json
{ "headline": "80.8% of Nvidia's reported book sits in two names",
  "verdict": "pass", "claimedPct": 80.8, "computedPct": 80.8489, "deltaPctPoints": 0.0489 }
```

## Claim spec
```json
{ "id": "claim-01", "headline": "...", "total": 48300000000,
  "components": [{"name": "SpaceX", "value": 19680000000}, {"name": "Intel", "value": 19370000000}],
  "claimedPct": 80.8, "tolerancePctPoints": 0.15,
  "source": "NVIDIA Form 13F-HR, quarter ended 2026-09-30 (SEC EDGAR)" }
```

## Architecture
See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Core is pure functions (`src/core.mjs`); CLI and HTTP server are thin adapters, so the engine can embed in a publishing pipeline (it was built for a daily verification step).

## Limitations (honest)
- 13F covers long US equity positions only; it excludes most private stakes, shorts, and non-US holdings. A verified claim is verified *against the filing*, not against economic reality.
- Extraction is deterministic and conservative: unusual phrasings come back partial/rejected with the reason rather than guessed, and extracted components still need a filing check (`verify-filing`) before a verdict is publishable.
- Example totals are as reported in the cited filings; re-verify against EDGAR before publishing.


Educational tooling, not financial advice. MIT licence.
