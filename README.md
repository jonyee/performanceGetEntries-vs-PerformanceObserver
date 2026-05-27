# perf-mark-bench

Benchmarks comparing two approaches to collecting browser performance marks of interest:

1. **`getEntries` one-shot** — let marks accumulate, then call `performance.getEntriesByType('mark')` once at the end and filter the interesting ones.
2. **`PerformanceObserver`** — attach an observer up front, filter and store interesting entries as they fire. Two variants are measured:
   - `observer-unbuffered` (`{ type: 'mark', buffered: false }`)
   - `observer-buffered` (`{ type: 'mark', buffered: true }`)

A **baseline** (mark only, no collection) is also run so you can isolate the overhead each approach imposes on `performance.mark()` itself.

## What it measures

Per cell (approach × mark-count), the harness runs `iterations` timed runs (after warmup) and reports mean / min / max / p50 / p95 for:

| phase | what it captures |
|---|---|
| `setupMs` | cost of attaching the observer (or nothing for baseline / getEntries) |
| `markMs` | the tight loop of `performance.mark(name)` × N. **This is the key signal** — an attached observer can slow each `performance.mark()` call. |
| `harvestMs` | end-of-session collection: `getEntriesByType + filter`, or observer `disconnect`+drain |
| `totalMs` | setup + mark + harvest |

Also captured:
- `interestingCount` — number of allowlisted entries collected (sanity check)
- `markBufferEntries` — entries in the buffer at the end (shows memory pressure on the `getEntries` path)
- `heapDeltaBytes` — `performance.memory.usedJSHeapSize` delta (Chrome only, requires `--enable-precise-memory-info`)

Mark counts swept: **100, 1,000, 10,000, 100,000**. Interesting rate: **10%** (every 10th mark matches the allowlist prefix `interesting.`).

## Running

```bash
cd /Users/jyee/.copilot/session-state/75a7e106-521b-49d0-814e-a0f0801bc569/files/perf-mark-bench
npm install
npx playwright install chromium
npm run bench
```

This writes:
- `results.json` — full report with raw per-iteration runs
- `results.md` — human-readable summary table

### Useful overrides

```bash
node run-benchmarks.mjs --counts 100,1000,10000        # skip the 100k row
node run-benchmarks.mjs --iterations 10 --warmup 2     # more statistical confidence
node run-benchmarks.mjs --rate 0.01                    # 1% interesting marks (sparser)
node run-benchmarks.mjs --headed                       # open a visible browser
```

### Without Playwright

`benchmark.html` is fully self-contained. Open it in any browser and click **Run benchmarks**; results render as tables plus a JSON blob. Useful for spot-checking Firefox or Safari behaviour.

## How to read the output

The interesting comparisons are usually:

- **`baseline.markMs` vs `observer-unbuffered.markMs`** — does having an active observer slow down `performance.mark()`? In Chrome it's typically near-free, but verify.
- **`getEntries.harvestMs` at 100k** — how expensive is the one-shot drain when the buffer is huge?
- **`getEntries.markBufferEntries` vs `observer-*.markBufferEntries`** — getEntries forces the engine to retain every mark; the observer path lets you `performance.clearMarks()` aggressively if needed.
- **`heapDeltaBytes`** — getEntries holds N entries in the engine buffer plus N filtered entries in JS land. Observer-unbuffered holds only the interesting subset.

Watch for sublinear vs superlinear scaling between rows. If `getEntries.harvestMs` grows superlinearly, that argues for the observer approach in long sessions.

## Caveats

- `performance.memory` is Chrome-only and approximate even with `--enable-precise-memory-info`. Treat heap deltas as a directional signal, not an authoritative measurement.
- `PerformanceObserver` delivers entries via microtasks. The harness awaits a microtask before harvesting so unbuffered observers have a fair chance to drain. Total time is what matters end-to-end.
- Browser engines optimize `performance.mark()` heavily; absolute numbers will be small. Look at **ratios between approaches**, not raw nanoseconds.
- The harness clears marks and triggers GC (when exposed) between runs to keep cells independent.
