# performance.getEntries vs PerformanceObserver — benchmark results

- User agent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/148.0.7778.96 Safari/537.36`
- Timestamp: 2026-05-26T22:52:35.141Z
- Heap measurement available: true
- GC exposed: true
- Iterations per cell: 5 (after 2 warmup)
- Interesting rate: 10%

## Approaches

Each approach is a different way to collect `performance.mark` entries that match an "interesting" prefix. Of every 10 marks emitted, 1 is interesting (10% interesting rate). All approaches see the same name stream.

| approach | description |
|---|---|
| `baseline` | Just `performance.mark(name)` in a tight loop. No observer, no harvest, no clearing. Defines the floor cost of `mark()` itself. |
| `getEntries` | No observer during the session. At end of session call `performance.getEntriesByType('mark')` once, filter for interesting names. Leaves all entries in the engine buffer. |
| `observer-unbuffered` | Attach a `PerformanceObserver({ type: 'mark', buffered: false })` before marks are emitted. Filter callback runs incrementally as entries flush. `takeRecords()` drains the queue synchronously at end. |
| `observer-buffered` | Same as `observer-unbuffered`, but `buffered: true` so entries emitted before `observe()` are also delivered. Adds buffered-delivery overhead in Chromium. |
| `mark-and-clear-per-mark` | No observer. Each emission is `mark(name); clearMarks(name);` inline. The interesting entries are not captured (nothing harvested). Used as a microbenchmark of the per-mark clear cost. |
| `observer-clear-per-mark` | Observer is attached, and each emission is `mark(name); clearMarks(name);` inline. `clearMarks` only affects the engine buffer; observer-queued entries are still delivered, so interesting marks are still captured. Buffer stays small throughout. |
| `observer-clear-per-mark-interesting` | Observer is attached, but the per-mark `clearMarks(name)` only fires for names matching the interesting prefix (~10% of marks). **Counterintuitively catastrophic at scale**: the non-interesting marks accumulate in the buffer throughout the session, so each `clearMarks(name)` ends up scanning an O(N) buffer → O(N²) total. Demonstrates that you can't selectively clear-by-name while letting the buffer grow. |
| `observer-clear-per-mark-interesting-async` | Same as `observer-clear-per-mark-interesting`, but instead of clearing inline during emission, names are pushed into a JS array and a single microtask drains them at the next checkpoint (the `await Promise.resolve()` between mark and harvest). In this synthetic tight-loop benchmark, the microtask runs against a full buffer so each `clearMarks(name)` is still O(N) — same total CPU as sync (or worse, since sync clears earlier against smaller buffers). **But the cost shifts out of `mark ms` into `microtask ms`** — see `active ms` to model real-world behavior where microtasks drain into idle event-loop gaps between marks. |
| `observer-clear-per-mark-interesting-async-each` | Same as `-async`, but schedules **one microtask per interesting mark** instead of batching all clears into a single microtask. Tests whether finer-grained scheduling lets the buffer drain incrementally. It doesn't — microtasks queued from a synchronous loop all drain back-to-back after the loop ends, against the same full buffer. Identical total CPU to batched-async, plus N closure allocations (~2.3 MB extra heap at 100k marks). Prefer the batched form. |
| `observer-clear-per-mark-interesting-task` | Same batched-clear strategy as `-async`, but the drain is scheduled via `setTimeout(fn, 0)` (a macrotask) instead of a microtask. The browser can interleave a paint or input event between the mark loop and the drain task, so the drain can't stall the next frame the way microtasks can. Same total O(N²) CPU; better yielding behavior. |
| `observer-clear-per-mark-interesting-idle` | Same batched-clear strategy, but the drain is scheduled via `requestIdleCallback(fn)`. The callback only runs when the browser reports idle time (no input, no animation, no work pending). For long batches you'd chunk via `deadline.timeRemaining()` and re-schedule another rIC when it falls low. In synthetic Playwright runs idle time is plentiful so this looks similar to other deferred variants. |
| `observer-clear-per-mark-interesting-posttask` | Same batched-clear strategy, but the drain is scheduled via `scheduler.postTask(fn, { priority: 'background' })` (Prioritized Task Scheduling API, Chrome 94+). `background` priority tells the scheduler this work should yield to any user-blocking or user-visible task. Closest semantic match to "do this when nothing important is happening" with explicit priority. Same total O(N²) CPU. |
| `getEntries-clear` | At end of session, harvest interesting entries via `getEntriesByType('mark')`, then call `performance.clearMarks()` once with **no argument** — a single O(N) bulk wipe of the entire page-wide mark buffer. Cheap, but antisocial: clears any marks emitted by other code on the page too. |
| `getEntries-clear-interesting` | At end of session, harvest interesting entries via `getEntriesByType('mark')`, and for each one call `performance.clearMarks(name)`. Only touches marks the harvester claims, but catastrophically slow at scale because `clearMarks(name)` is O(buffer size) per call → O(N×M) overall. |
| `getEntries-clear-interesting-async` | Same as `getEntries-clear-interesting`, but the per-name `clearMarks` calls are scheduled as a single microtask rather than running inline in the harvest function. Tests whether deferring helps. It doesn't — the microtask still runs against the full buffer. |

## Columns

All time columns are the **mean** across iterations unless suffixed `p95`. "ms (mean)" cells in the json are objects (mean/min/max/p50/p95) — the table shows the mean and the p95 next to each other.

| column | meaning |
|---|---|
| `setup ms` | Wall-clock time spent inside `approach.setup()` — e.g. constructing and attaching a `PerformanceObserver`. Roughly zero for approaches with no setup. |
| `mark ms (mean)` | Wall-clock time for the mark-emission loop only: `performance.mark(name)` × N (plus inline `clearMarks(name)` for per-mark-clear approaches). Does **not** include harvest. |
| `mark p95` | 95th percentile of `mark ms` across the iterations. |
| `harvest ms (mean)` | Wall-clock time spent in `approach.onComplete()` — for `getEntries`-style approaches that's the single `getEntriesByType` + filter call; for observer approaches it's `takeRecords()` + filter + `disconnect()` + any teardown clear. Pure synchronous work; **does not** include any awaits or microtask/deferred drains (those live in `deferred ms`). |
| `harvest p95` | 95th percentile of `harvest ms`. |
| `deferred ms (mean)` | Wall-clock time spent waiting for asynchronously-deferred clearing work to complete — measured at the two `await Promise.resolve()` checkpoints (one after the mark loop, one after `onComplete`) **plus** any subsequent await on an explicit deferred Promise for macrotask/idle/postTask variants. Captures both microtask drains and explicit-scheduler drains (`setTimeout` / `requestIdleCallback` / `scheduler.postTask`). For most approaches this is near zero; the `*-async` / `*-async-each` / `*-task` / `*-idle` / `*-posttask` variants surface their full deferred clearing cost here. This time is **outside `mark ms` and `harvest ms`** — it's measured between checkpoints, not inside them. |
| `active ms (mean)` | `total ms − deferred ms`. The wall-clock the application would experience if deferred work were perfectly amortized into idle gaps between marks (i.e. in real product code where marks emit from different call sites with natural event-loop turns between them, deferred clears would drain incrementally during idle time, not stall the critical path). For approaches that don't defer work this equals `total ms`. For deferred-clear approaches it shows the "hot path" cost — what users would feel — separately from the deferred cleanup cost. |
| `active p95` | 95th percentile of `active ms`. |
| `total ms (mean)` | `setup ms + mark ms + harvest ms + deferred ms`. The total wall-clock cost of one iteration of the approach, **including** any deferred drains. Worst-case scenario where all deferred work runs back-to-back on the critical path (which is what a tight synthetic mark loop forces). |
| `total p95` | 95th percentile of `total ms`. |
| `interesting` | Number of entries the approach successfully captured that matched the interesting prefix. Should equal `markCount × interestingRate` (10% of N) for capturing approaches, and 0 for `baseline` / `mark-and-clear-per-mark`. |
| `buffer` | `performance.getEntriesByType('mark').length` measured **after harvest, before teardown**. Tells you how many entries the approach left in the engine-side mark buffer. |
| `heap Δ` | `performance.memory.usedJSHeapSize` change from before the iteration to after harvest. Requires `--enable-precise-memory-info` (Chromium-only). Measures the JS heap retained by harvest output + observer-collected arrays. |

## 1,000 marks

| approach | setup ms | mark ms (mean) | mark p95 | harvest ms (mean) | harvest p95 | deferred ms (mean) | active ms (mean) | active p95 | total ms (mean) | total p95 | interesting | buffer | heap Δ |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| baseline | 0.000 | 0.460 | 0.500 | 0.000 | 0.000 | 0.000 | 0.460 | 0.500 | 0.460 | 0.500 | 0 | 1,000 | 25.2 KB |
| getEntries | 0.000 | 0.460 | 0.500 | 0.320 | 1.100 | 0.000 | 0.780 | 1.600 | 0.780 | 1.600 | 100 | 1,000 | 59.0 KB |
| observer-unbuffered | 0.000 | 0.520 | 0.600 | 0.160 | 0.200 | 0.020 | 0.680 | 0.700 | 0.700 | 0.800 | 100 | 1,000 | 60.3 KB |
| observer-buffered | 0.080 | 0.620 | 0.700 | 0.160 | 0.300 | 0.000 | 0.860 | 1.300 | 0.860 | 1.300 | 100 | 1,000 | 59.1 KB |
| mark-and-clear-per-mark | 0.000 | 0.820 | 1.000 | 0.000 | 0.000 | 0.000 | 0.820 | 1.000 | 0.820 | 1.000 | 0 | 0 | 25.1 KB |
| observer-clear-per-mark | 0.000 | 0.740 | 0.900 | 0.200 | 0.300 | 0.000 | 0.940 | 1.100 | 0.940 | 1.100 | 100 | 0 | 59.0 KB |
| observer-clear-per-mark-interesting | 0.020 | 0.560 | 0.600 | 0.140 | 0.200 | 0.000 | 0.720 | 0.900 | 0.720 | 0.900 | 100 | 900 | 59.1 KB |
| observer-clear-per-mark-interesting-async | 0.020 | 0.420 | 0.500 | 0.060 | 0.100 | 0.120 | 0.500 | 0.600 | 0.620 | 0.700 | 100 | 900 | 60.3 KB |
| observer-clear-per-mark-interesting-async-each | 0.000 | 0.600 | 0.700 | 0.160 | 0.200 | 0.120 | 0.760 | 0.900 | 0.880 | 1.000 | 100 | 900 | 84.6 KB |
| observer-clear-per-mark-interesting-task | 0.000 | 0.540 | 0.600 | 0.100 | 0.100 | 0.300 | 0.640 | 0.700 | 0.940 | 1.000 | 100 | 900 | 60.4 KB |
| observer-clear-per-mark-interesting-idle | 0.020 | 0.500 | 0.600 | 0.160 | 0.200 | 0.260 | 0.680 | 0.800 | 0.940 | 1.000 | 100 | 900 | 60.5 KB |
| observer-clear-per-mark-interesting-posttask | 0.040 | 0.500 | 0.600 | 0.120 | 0.200 | 0.200 | 0.660 | 0.800 | 0.860 | 1.100 | 100 | 900 | 60.7 KB |
| getEntries-clear | 0.000 | 0.400 | 0.500 | 0.160 | 0.200 | 0.000 | 0.560 | 0.600 | 0.560 | 0.600 | 100 | 0 | 59.0 KB |
| getEntries-clear-interesting | 0.000 | 0.480 | 0.500 | 0.260 | 0.300 | 0.000 | 0.740 | 0.800 | 0.740 | 0.800 | 100 | 900 | 59.0 KB |
| getEntries-clear-interesting-async | 0.000 | 0.540 | 0.700 | 0.180 | 0.200 | 0.120 | 0.720 | 0.800 | 0.840 | 1.000 | 100 | 900 | 60.2 KB |

## 10,000 marks

| approach | setup ms | mark ms (mean) | mark p95 | harvest ms (mean) | harvest p95 | deferred ms (mean) | active ms (mean) | active p95 | total ms (mean) | total p95 | interesting | buffer | heap Δ |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| baseline | 0.000 | 4.400 | 4.500 | 0.000 | 0.000 | 0.000 | 4.400 | 4.500 | 4.400 | 4.500 | 0 | 10,000 | 258.9 KB |
| getEntries | 0.000 | 4.500 | 4.900 | 1.200 | 1.300 | 0.000 | 5.700 | 6.200 | 5.700 | 6.200 | 1,000 | 10,000 | 609.7 KB |
| observer-unbuffered | 0.000 | 5.140 | 5.800 | 1.440 | 1.600 | 0.000 | 6.580 | 7.300 | 6.580 | 7.300 | 1,000 | 10,000 | 610.3 KB |
| observer-buffered | 0.000 | 4.680 | 5.600 | 1.260 | 1.500 | 0.000 | 5.940 | 7.100 | 5.940 | 7.100 | 1,000 | 10,000 | 609.7 KB |
| mark-and-clear-per-mark | 0.000 | 5.140 | 5.700 | 0.000 | 0.000 | 0.020 | 5.140 | 5.700 | 5.160 | 5.700 | 0 | 0 | 261.2 KB |
| observer-clear-per-mark | 0.000 | 5.340 | 5.800 | 1.340 | 1.600 | 0.000 | 6.680 | 7.400 | 6.680 | 7.400 | 1,000 | 0 | 618.6 KB |
| observer-clear-per-mark-interesting | 0.000 | 9.260 | 10.300 | 1.420 | 1.600 | 0.000 | 10.680 | 11.700 | 10.680 | 11.700 | 1,000 | 9,000 | 609.8 KB |
| observer-clear-per-mark-interesting-async | 0.000 | 4.780 | 5.000 | 1.220 | 1.400 | 7.380 | 6.000 | 6.300 | 13.380 | 13.900 | 1,000 | 9,000 | 623.9 KB |
| observer-clear-per-mark-interesting-async-each | 0.000 | 5.180 | 5.600 | 1.500 | 1.800 | 8.360 | 6.680 | 7.400 | 15.040 | 16.500 | 1,000 | 9,000 | 872.9 KB |
| observer-clear-per-mark-interesting-task | 0.020 | 4.980 | 5.300 | 1.340 | 1.600 | 8.220 | 6.340 | 6.600 | 14.560 | 15.000 | 1,000 | 9,000 | 624.0 KB |
| observer-clear-per-mark-interesting-idle | 0.000 | 4.820 | 5.100 | 1.220 | 1.400 | 8.160 | 6.040 | 6.500 | 14.200 | 14.600 | 1,000 | 9,000 | 624.0 KB |
| observer-clear-per-mark-interesting-posttask | 0.000 | 5.060 | 5.900 | 1.240 | 1.500 | 8.100 | 6.300 | 7.400 | 14.400 | 15.500 | 1,000 | 9,000 | 633.9 KB |
| getEntries-clear | 0.000 | 4.920 | 5.600 | 1.480 | 1.700 | 0.020 | 6.400 | 7.000 | 6.420 | 7.100 | 1,000 | 0 | 611.3 KB |
| getEntries-clear-interesting | 0.000 | 4.700 | 5.700 | 9.260 | 10.100 | 0.000 | 13.960 | 15.800 | 13.960 | 15.800 | 1,000 | 9,000 | 609.7 KB |
| getEntries-clear-interesting-async | 0.000 | 4.560 | 4.600 | 1.320 | 1.400 | 7.480 | 5.880 | 6.000 | 13.360 | 13.600 | 1,000 | 9,000 | 626.8 KB |

## 100,000 marks

| approach | setup ms | mark ms (mean) | mark p95 | harvest ms (mean) | harvest p95 | deferred ms (mean) | active ms (mean) | active p95 | total ms (mean) | total p95 | interesting | buffer | heap Δ |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| baseline | 0.000 | 55.600 | 61.600 | 0.000 | 0.000 | 0.000 | 55.600 | 61.600 | 55.600 | 61.600 | 0 | 100,000 | 2.62 MB |
| getEntries | 0.000 | 56.340 | 57.600 | 16.500 | 17.600 | 0.020 | 72.840 | 74.200 | 72.860 | 74.200 | 10,000 | 100,000 | 6.12 MB |
| observer-unbuffered | 0.000 | 59.220 | 61.100 | 16.520 | 17.900 | 0.020 | 75.740 | 78.600 | 75.760 | 78.600 | 10,000 | 100,000 | 6.12 MB |
| observer-buffered | 0.040 | 62.780 | 92.300 | 15.720 | 16.300 | 0.000 | 78.540 | 108.700 | 78.540 | 108.700 | 10,000 | 100,000 | 6.12 MB |
| mark-and-clear-per-mark | 0.000 | 59.360 | 62.400 | 0.000 | 0.000 | 0.000 | 59.360 | 62.400 | 59.360 | 62.400 | 0 | 0 | 2.62 MB |
| observer-clear-per-mark | 0.000 | 62.100 | 63.400 | 17.120 | 18.500 | 0.020 | 79.220 | 81.100 | 79.240 | 81.200 | 10,000 | 0 | 6.12 MB |
| observer-clear-per-mark-interesting | 0.020 | 435.880 | 472.700 | 13.920 | 14.500 | 0.000 | 449.820 | 487.200 | 449.820 | 487.200 | 10,000 | 90,000 | 6.13 MB |
| observer-clear-per-mark-interesting-async | 0.000 | 50.500 | 51.500 | 13.840 | 14.100 | 1079.080 | 64.340 | 65.500 | 1143.420 | 1323.100 | 10,000 | 90,000 | 6.28 MB |
| observer-clear-per-mark-interesting-async-each | 0.000 | 52.100 | 53.900 | 14.360 | 15.900 | 971.460 | 66.460 | 68.500 | 1037.920 | 1125.800 | 10,000 | 90,000 | 8.60 MB |
| observer-clear-per-mark-interesting-task | 0.000 | 52.320 | 54.600 | 13.640 | 14.100 | 1035.300 | 65.960 | 68.100 | 1101.260 | 1199.000 | 10,000 | 90,000 | 6.29 MB |
| observer-clear-per-mark-interesting-idle | 0.020 | 54.240 | 61.700 | 15.880 | 17.600 | 1044.520 | 70.140 | 79.300 | 1114.660 | 1204.100 | 10,000 | 90,000 | 1.57 MB |
| observer-clear-per-mark-interesting-posttask | 0.000 | 55.500 | 62.300 | 14.560 | 15.400 | 2214.700 | 70.060 | 77.700 | 2284.760 | 2327.000 | 10,000 | 90,000 | 6.28 MB |
| getEntries-clear | 0.000 | 50.340 | 53.900 | 16.040 | 17.900 | 0.000 | 66.380 | 71.800 | 66.380 | 71.800 | 10,000 | 0 | 6.12 MB |
| getEntries-clear-interesting | 0.000 | 51.300 | 52.100 | 1002.680 | 1096.800 | 0.020 | 1053.980 | 1147.500 | 1054.000 | 1147.500 | 10,000 | 90,000 | 6.12 MB |
| getEntries-clear-interesting-async | 0.000 | 48.280 | 52.000 | 13.800 | 14.200 | 952.140 | 62.080 | 66.200 | 1014.220 | 1122.700 | 10,000 | 90,000 | 6.27 MB |
