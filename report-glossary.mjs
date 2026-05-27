// Shared glossary text used by both run-benchmarks.mjs (sweep results) and
// trace-approaches.mjs (CPU profile analysis). Keep the approach descriptions
// in this one place so the two reports stay in sync.

export function approachesSection() {
  return [
    "## Approaches",
    "",
    "Each approach is a different way to collect `performance.mark` entries that match an \"interesting\" prefix. Of every 10 marks emitted, 1 is interesting (10% interesting rate). All approaches see the same name stream.",
    "",
    "| approach | description |",
    "|---|---|",
    "| `baseline` | Just `performance.mark(name)` in a tight loop. No observer, no harvest, no clearing. Defines the floor cost of `mark()` itself. |",
    "| `getEntries` | No observer during the session. At end of session call `performance.getEntriesByType('mark')` once, filter for interesting names. Leaves all entries in the engine buffer. |",
    "| `observer-unbuffered` | Attach a `PerformanceObserver({ type: 'mark', buffered: false })` before marks are emitted. Filter callback runs incrementally as entries flush. `takeRecords()` drains the queue synchronously at end. |",
    "| `observer-buffered` | Same as `observer-unbuffered`, but `buffered: true` so entries emitted before `observe()` are also delivered. Adds buffered-delivery overhead in Chromium. |",
    "| `mark-and-clear-per-mark` | No observer. Each emission is `mark(name); clearMarks(name);` inline. The interesting entries are not captured (nothing harvested). Used as a microbenchmark of the per-mark clear cost. |",
    "| `observer-clear-per-mark` | Observer is attached, and each emission is `mark(name); clearMarks(name);` inline. `clearMarks` only affects the engine buffer; observer-queued entries are still delivered, so interesting marks are still captured. Buffer stays small throughout. |",
    "| `observer-clear-per-mark-interesting` | Observer is attached, but the per-mark `clearMarks(name)` only fires for names matching the interesting prefix (~10% of marks). **Counterintuitively catastrophic at scale**: the non-interesting marks accumulate in the buffer throughout the session, so each `clearMarks(name)` ends up scanning an O(N) buffer → O(N²) total. Demonstrates that you can't selectively clear-by-name while letting the buffer grow. |",
    "| `observer-clear-per-mark-interesting-async` | Same as `observer-clear-per-mark-interesting`, but instead of clearing inline during emission, names are pushed into a JS array and a single microtask drains them at the next checkpoint (the `await Promise.resolve()` between mark and harvest). In this synthetic tight-loop benchmark, the microtask runs against a full buffer so each `clearMarks(name)` is still O(N) — same total CPU as sync (or worse, since sync clears earlier against smaller buffers). **But the cost shifts out of `mark ms` into `microtask ms`** — see `active ms` to model real-world behavior where microtasks drain into idle event-loop gaps between marks. |",
    "| `observer-clear-per-mark-interesting-async-each` | Same as `-async`, but schedules **one microtask per interesting mark** instead of batching all clears into a single microtask. Tests whether finer-grained scheduling lets the buffer drain incrementally. It doesn't — microtasks queued from a synchronous loop all drain back-to-back after the loop ends, against the same full buffer. Identical total CPU to batched-async, plus N closure allocations (~2.3 MB extra heap at 100k marks). Prefer the batched form. |",
    "| `observer-clear-per-mark-interesting-task` | Same batched-clear strategy as `-async`, but the drain is scheduled via `setTimeout(fn, 0)` (a macrotask) instead of a microtask. The browser can interleave a paint or input event between the mark loop and the drain task, so the drain can't stall the next frame the way microtasks can. Same total O(N²) CPU; better yielding behavior. |",
    "| `observer-clear-per-mark-interesting-idle` | Same batched-clear strategy, but the drain is scheduled via `requestIdleCallback(fn)`. The callback only runs when the browser reports idle time (no input, no animation, no work pending). For long batches you'd chunk via `deadline.timeRemaining()` and re-schedule another rIC when it falls low. In synthetic Playwright runs idle time is plentiful so this looks similar to other deferred variants. |",
    "| `observer-clear-per-mark-interesting-posttask` | Same batched-clear strategy, but the drain is scheduled via `scheduler.postTask(fn, { priority: 'background' })` (Prioritized Task Scheduling API, Chrome 94+). `background` priority tells the scheduler this work should yield to any user-blocking or user-visible task. Closest semantic match to \"do this when nothing important is happening\" with explicit priority. Same total O(N²) CPU. |",
    "| `getEntries-clear` | At end of session, harvest interesting entries via `getEntriesByType('mark')`, then call `performance.clearMarks()` once with **no argument** — a single O(N) bulk wipe of the entire page-wide mark buffer. Cheap, but antisocial: clears any marks emitted by other code on the page too. |",
    "| `getEntries-clear-interesting` | At end of session, harvest interesting entries via `getEntriesByType('mark')`, and for each one call `performance.clearMarks(name)`. Only touches marks the harvester claims, but catastrophically slow at scale because `clearMarks(name)` is O(buffer size) per call → O(N×M) overall. |",
    "| `getEntries-clear-interesting-async` | Same as `getEntries-clear-interesting`, but the per-name `clearMarks` calls are scheduled as a single microtask rather than running inline in the harvest function. Tests whether deferring helps. It doesn't — the microtask still runs against the full buffer. |",
    "",
  ].join("\n");
}

export function sweepColumnsSection() {
  return [
    "## Columns",
    "",
    "All time columns are the **mean** across iterations unless suffixed `p95`. \"ms (mean)\" cells in the json are objects (mean/min/max/p50/p95) — the table shows the mean and the p95 next to each other.",
    "",
    "| column | meaning |",
    "|---|---|",
    "| `setup ms` | Wall-clock time spent inside `approach.setup()` — e.g. constructing and attaching a `PerformanceObserver`. Roughly zero for approaches with no setup. |",
    "| `mark ms (mean)` | Wall-clock time for the mark-emission loop only: `performance.mark(name)` × N (plus inline `clearMarks(name)` for per-mark-clear approaches). Does **not** include harvest. |",
    "| `mark p95` | 95th percentile of `mark ms` across the iterations. |",
    "| `harvest ms (mean)` | Wall-clock time spent in `approach.onComplete()` — for `getEntries`-style approaches that's the single `getEntriesByType` + filter call; for observer approaches it's `takeRecords()` + filter + `disconnect()` + any teardown clear. Pure synchronous work; **does not** include any awaits or microtask/deferred drains (those live in `deferred ms`). |",
    "| `harvest p95` | 95th percentile of `harvest ms`. |",
    "| `deferred ms (mean)` | Wall-clock time spent waiting for asynchronously-deferred clearing work to complete — measured at the two `await Promise.resolve()` checkpoints (one after the mark loop, one after `onComplete`) **plus** any subsequent await on an explicit deferred Promise for macrotask/idle/postTask variants. Captures both microtask drains and explicit-scheduler drains (`setTimeout` / `requestIdleCallback` / `scheduler.postTask`). For most approaches this is near zero; the `*-async` / `*-async-each` / `*-task` / `*-idle` / `*-posttask` variants surface their full deferred clearing cost here. This time is **outside `mark ms` and `harvest ms`** — it's measured between checkpoints, not inside them. |",
    "| `active ms (mean)` | `total ms − deferred ms`. The wall-clock the application would experience if deferred work were perfectly amortized into idle gaps between marks (i.e. in real product code where marks emit from different call sites with natural event-loop turns between them, deferred clears would drain incrementally during idle time, not stall the critical path). For approaches that don't defer work this equals `total ms`. For deferred-clear approaches it shows the \"hot path\" cost — what users would feel — separately from the deferred cleanup cost. |",
    "| `active p95` | 95th percentile of `active ms`. |",
    "| `total ms (mean)` | `setup ms + mark ms + harvest ms + deferred ms`. The total wall-clock cost of one iteration of the approach, **including** any deferred drains. Worst-case scenario where all deferred work runs back-to-back on the critical path (which is what a tight synthetic mark loop forces). |",
    "| `total p95` | 95th percentile of `total ms`. |",
    "| `interesting` | Number of entries the approach successfully captured that matched the interesting prefix. Should equal `markCount × interestingRate` (10% of N) for capturing approaches, and 0 for `baseline` / `mark-and-clear-per-mark`. |",
    "| `buffer` | `performance.getEntriesByType('mark').length` measured **after harvest, before teardown**. Tells you how many entries the approach left in the engine-side mark buffer. |",
    "| `heap Δ` | `performance.memory.usedJSHeapSize` change from before the iteration to after harvest. Requires `--enable-precise-memory-info` (Chromium-only). Measures the JS heap retained by harvest output + observer-collected arrays. |",
    "",
  ].join("\n");
}

export function traceColumnsSection() {
  return [
    "## Columns and tables",
    "",
    "All times are V8 **sampled CPU time** (not wall-clock). The sampler interrupts at 10 kHz and attributes each sample to the JS frame on top of the stack at that instant. `(idle)` samples (main thread not running JS) are excluded from rollups — what's reported is **active CPU**.",
    "",
    "**Headline table — \"active CPU per approach\"**",
    "",
    "| column | meaning |",
    "|---|---|",
    "| `active CPU ms` | Sum of sampled CPU time across all non-`(idle)` frames for this approach's full run (warmup + iterations). The most stable cross-approach comparison metric. |",
    "| `idle ms` | Sum of `(idle)` samples — the main thread not running JS (waiting on CDP IPC, network, scheduler gaps). High idle is normal under Playwright and is reported only to show how much wall-clock is **not** measured by the rest of the report. |",
    "| `active CPU ns/mark` | `active CPU ms` ÷ total marks emitted across all iterations, in nanoseconds. The per-mark active-CPU cost. |",
    "",
    "**Per-approach \"top 10 self\" tables** — for each approach, the 10 frames with the largest `self ms` (CPU time spent inside the function itself, excluding callees). `self %` is against this approach's `active CPU`. Synthetic frames in parens (`(garbage collector)`, `(program)`, `(idle)` — though `(idle)` is excluded here) are V8 categories rather than real JS functions.",
    "",
    "**Synthetic category roll-up** — for each approach, splits active CPU into `(program)` / `(garbage collector)` / actual JS frames / other synthetic. Helps see if a difference is JS work, GC pressure, or engine overhead.",
    "",
    "**\"What each approach adds on top of baseline\"** — for each non-baseline approach, the same self-time labels diffed against baseline's self-time. Positive Δ = this approach spent **more** self time on that label. Useful for isolating per-mark overhead contributed by the approach itself (e.g. the `filter` frame appearing as +80 ms is the observer's filter callback work).",
    "",
  ].join("\n");
}
