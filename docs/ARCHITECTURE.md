# Architecture

```
claim.json / 13F XML
      │
 src/cli.mjs ──┐
 src/server.mjs┤  thin adapters (I/O only)
               ▼
        src/core.mjs  pure, zero-dependency engine
        ├─ parse13F()      namespace-agnostic XML, unit handling
        ├─ aggregate()     CUSIP-level roll-up of split rows
        ├─ concentration() top-N, HHI, effective positions
        ├─ verifyClaim()   delta vs tolerance, provenance hash
        ├─ diff13F()       QoQ trading vs price decomposition
 src/extract.mjs   prose → claim specs: share-context gating, growth/pp
                   rejection, span provenance, rounding-derived tolerance,
                   partial claims never verified against implied totals
 src/edgar.mjs  EDGAR retrieval (injected fetch): CIK → submissions →
                as-of pinning + amendment supersession → index →
                information table; unit keyed on filing date.
                select13FPair()/fetch13FDiff(): two periods pinned to
                the same as-of, units keyed independently per filing,
                non-adjacent gaps flagged, one submissions fetch
```

Design decisions:
- **Pure core**: every function is deterministic and unit-tested; adapters never compute.
- **Tolerance in percentage points**, default 0.15pp (rounding of published 1-decimal claims), warn band 4× tolerance.
- **Provenance over trust**: verdicts carry source SHA-256 + method so third parties reproduce exactly.
- **Fail loud**: invalid filings/claims throw; CLI exits 2 on a failed claim so CI/publishing pipelines can gate on it.
- **No dependencies**: supply-chain surface is Node itself; runs anywhere Node ≥18 runs.
