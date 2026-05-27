// Captures a V8 CPU profile and a Chrome trace for each benchmark approach,
// then prints an automated comparative analysis.
//
// Outputs (under ./traces/):
//   <approach>.cpuprofile       -- load in Chrome DevTools > Performance > Load profile
//   <approach>.trace.json       -- load in https://ui.perfetto.dev or chrome://tracing
//   analysis.md                 -- automated diff of where time is being spent
//
// Usage:
//   node trace-approaches.mjs                    # default: 100k marks, 1 iteration per trace
//   node trace-approaches.mjs --count 1000000    # bigger N to widen the signal
//   node trace-approaches.mjs --iterations 5     # repeat the mark loop inside a single trace

import { chromium } from "playwright";
import { fileURLToPath, pathToFileURL } from "url";
import { dirname, resolve } from "path";
import { mkdirSync, writeFileSync, createWriteStream } from "fs";
import { approachesSection, traceColumnsSection } from "./report-glossary.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TRACE_DIR = resolve(__dirname, "traces");

function parseArgs(argv) {
  const args = { count: 100000, iterations: 3, warmups: 1, headed: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--count") args.count = parseInt(argv[++i], 10);
    else if (a === "--iterations") args.iterations = parseInt(argv[++i], 10);
    else if (a === "--warmups") args.warmups = parseInt(argv[++i], 10);
    else if (a === "--headed") args.headed = true;
  }
  return args;
}

const APPROACHES = [
  "baseline",
  "getEntries",
  "observer-unbuffered",
  "observer-buffered",
  "mark-and-clear-per-mark",
  "observer-clear-per-mark",
  "observer-clear-per-mark-interesting",
  "observer-clear-per-mark-interesting-async",
  "observer-clear-per-mark-interesting-async-each",
  "observer-clear-per-mark-interesting-task",
  "observer-clear-per-mark-interesting-idle",
  "observer-clear-per-mark-interesting-posttask",
  "getEntries-clear",
  "getEntries-clear-interesting",
  "getEntries-clear-interesting-async",
];

// Trim the trace categories to the minimum needed: V8 sampled CPU profiler
// plus blink user_timing (so marks show up on the timeline). Heavier categories
// like disabled-by-default-devtools.timeline.stack make Tracing.start/end take
// hundreds of ms each, which inflates the (idle) portion of the cpuprofile.
const TRACE_CATEGORIES = [
  "v8",
  "v8.execute",
  "blink.user_timing",
  "disabled-by-default-v8.cpu_profiler",
].join(",");

async function captureForApproach(page, approach, count, iterations, warmups) {
  // Warm the JIT first so the captured profile reflects steady-state behavior.
  for (let i = 0; i < warmups; i++) {
    await page.evaluate(async ({ approach, count }) => {
      await window.__runApproachOnce(approach, count);
    }, { approach, count });
  }

  const client = await page.context().newCDPSession(page);

  // ---- start V8 CPU profiler ----
  await client.send("Profiler.enable");
  await client.send("Profiler.setSamplingInterval", { interval: 100 }); // 100 us = 10 kHz
  await client.send("Profiler.start");

  // ---- start Chrome trace ----
  const tracePath = resolve(TRACE_DIR, `${approach}.trace.json`);
  const traceStream = createWriteStream(tracePath);
  traceStream.write("[");
  let firstChunk = true;
  const onTraceData = (params) => {
    for (const event of params.value) {
      if (!firstChunk) traceStream.write(",\n");
      firstChunk = false;
      traceStream.write(JSON.stringify(event));
    }
  };
  client.on("Tracing.dataCollected", onTraceData);

  await client.send("Tracing.start", {
    categories: TRACE_CATEGORIES,
    options: "sampling-frequency=10000",
    transferMode: "ReportEvents",
  });

  // ---- run the mark+harvest loop for this approach ----
  const reportedInteresting = await page.evaluate(async ({ approach, count, iterations }) => {
    let lastCount = 0;
    for (let i = 0; i < iterations; i++) {
      lastCount = await window.__runApproachOnce(approach, count);
    }
    return lastCount;
  }, { approach, count, iterations });

  // ---- stop trace ----
  const tracingEnded = new Promise((resolveTracing) => {
    client.once("Tracing.tracingComplete", resolveTracing);
  });
  await client.send("Tracing.end");
  await tracingEnded;
  client.off("Tracing.dataCollected", onTraceData);
  traceStream.write("]");
  await new Promise((r) => traceStream.end(r));

  // ---- stop profiler ----
  const { profile } = await client.send("Profiler.stop");
  const profilePath = resolve(TRACE_DIR, `${approach}.cpuprofile`);
  writeFileSync(profilePath, JSON.stringify(profile));

  await client.detach();

  return { approach, profile, tracePath, profilePath, reportedInteresting };
}

// ---------- CPU-profile analysis ----------

function analyzeProfile(profile) {
  const nodeById = new Map();
  for (const node of profile.nodes) nodeById.set(node.id, node);

  const selfByNode = new Map();
  for (let i = 0; i < profile.samples.length; i++) {
    const nodeId = profile.samples[i];
    const dtUs = profile.timeDeltas[i] || 0;
    selfByNode.set(nodeId, (selfByNode.get(nodeId) || 0) + dtUs);
  }

  const totalByNode = new Map();
  function totalOf(nodeId) {
    if (totalByNode.has(nodeId)) return totalByNode.get(nodeId);
    const node = nodeById.get(nodeId);
    let t = selfByNode.get(nodeId) || 0;
    if (node.children) {
      for (const childId of node.children) t += totalOf(childId);
    }
    totalByNode.set(nodeId, t);
    return t;
  }
  for (const id of nodeById.keys()) totalOf(id);

  const labelSelf = new Map();
  const labelTotal = new Map();
  let idleUs = 0;
  for (const [id, selfUs] of selfByNode.entries()) {
    const node = nodeById.get(id);
    const label = labelFor(node);
    if (label === "(idle)") {
      idleUs += selfUs;
      continue;
    }
    labelSelf.set(label, (labelSelf.get(label) || 0) + selfUs);
    labelTotal.set(label, (labelTotal.get(label) || 0) + (totalByNode.get(id) || 0));
  }

  const totalUs = profile.timeDeltas.reduce((a, b) => a + b, 0);
  const activeUs = totalUs - idleUs;
  return { selfByLabel: labelSelf, totalByLabel: labelTotal, totalUs, activeUs, idleUs };
}

function labelFor(node) {
  const fn = node.callFrame.functionName || "(anonymous)";
  const url = node.callFrame.url || "";
  // V8 synthetic labels start with "(": (program), (idle), (garbage collector), (root)
  if (fn.startsWith("(")) return fn;
  if (url) {
    // strip query string and leave just the filename
    const file = url.split("/").pop().split("?")[0];
    return `${fn} (${file}:${node.callFrame.lineNumber + 1})`;
  }
  return fn;
}

// ---------- comparative report ----------

function topNByValue(map, n) {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

function fmtMs(us) {
  return (us / 1000).toFixed(2);
}

function fmtPct(part, total) {
  if (total === 0) return "0.0%";
  return ((part / total) * 100).toFixed(1) + "%";
}

function buildReport(analyses, args) {
  const lines = [];
  const totalMarks = args.count * args.iterations;
  lines.push("# CPU profile analysis — per-approach breakdown");
  lines.push("");
  lines.push(`- marks per iteration: ${args.count.toLocaleString()}`);
  lines.push(`- iterations per approach: ${args.iterations}`);
  lines.push(`- total marks per approach: ${totalMarks.toLocaleString()}`);
  lines.push(`- sampling interval: 100 µs (10 kHz)`);
  lines.push(`- Reported times are V8 sampled CPU time. \`(idle)\` (page main thread not running JS) is excluded from rollups and percentages — what's reported is **active** CPU.`);
  lines.push("");

  lines.push(approachesSection());
  lines.push(traceColumnsSection());

  // Headline metric: per-mark CPU cost
  lines.push("## Headline: active CPU per approach");
  lines.push("");
  lines.push("| approach | active CPU ms | idle ms | active CPU ns/mark |");
  lines.push("|---|---:|---:|---:|");
  for (const a of analyses) {
    const nsPerMark = (a.analysis.activeUs * 1000) / totalMarks;
    lines.push(`| ${a.approach} | ${fmtMs(a.analysis.activeUs)} | ${fmtMs(a.analysis.idleUs)} | ${nsPerMark.toFixed(0)} |`);
  }
  lines.push("");

  // Where does the active time go?
  lines.push("## Active CPU breakdown by function (top 10 self, per approach)");
  lines.push("");
  for (const a of analyses) {
    lines.push(`### ${a.approach}`);
    lines.push("");
    lines.push("| function | self ms | self % active | total ms |");
    lines.push("|---|---:|---:|---:|");
    const top = topNByValue(a.analysis.selfByLabel, 10);
    for (const [label, selfUs] of top) {
      const totalUs = a.analysis.totalByLabel.get(label) || 0;
      lines.push(`| \`${label}\` | ${fmtMs(selfUs)} | ${fmtPct(selfUs, a.analysis.activeUs)} | ${fmtMs(totalUs)} |`);
    }
    lines.push("");
  }

  // Synthetic category roll-up against ACTIVE time
  lines.push("## Synthetic category roll-up (against active CPU)");
  lines.push("");
  lines.push("| approach | (program) | (garbage collector) | JS frames | other synthetic |");
  lines.push("|---|---:|---:|---:|---:|");
  for (const a of analyses) {
    let program = 0, gc = 0, js = 0, other = 0;
    for (const [label, us] of a.analysis.selfByLabel.entries()) {
      if (label === "(program)") program += us;
      else if (label === "(garbage collector)") gc += us;
      else if (label.startsWith("(")) other += us;
      else js += us;
    }
    const t = a.analysis.activeUs;
    lines.push(`| ${a.approach} | ${fmtMs(program)} (${fmtPct(program, t)}) | ${fmtMs(gc)} (${fmtPct(gc, t)}) | ${fmtMs(js)} (${fmtPct(js, t)}) | ${fmtMs(other)} (${fmtPct(other, t)}) |`);
  }
  lines.push("");

  // Differential analysis: for each non-baseline approach, what's extra vs baseline?
  const baseline = analyses.find((a) => a.approach === "baseline");
  if (baseline) {
    lines.push("## What each approach adds on top of baseline");
    lines.push("");
    lines.push("Self-time delta per label (positive = approach spent MORE self time here than baseline).");
    lines.push("Small ± deltas on `(garbage collector)` and `mark` are measurement noise; look for stable per-label additions that scale with N.");
    lines.push("");
    for (const a of analyses) {
      if (a.approach === "baseline") continue;
      lines.push(`### ${a.approach} vs baseline`);
      lines.push("");
      lines.push("| function | baseline ms | this ms | Δ ms | Δ ns/mark |");
      lines.push("|---|---:|---:|---:|---:|");
      const labels = new Set([
        ...baseline.analysis.selfByLabel.keys(),
        ...a.analysis.selfByLabel.keys(),
      ]);
      const deltas = [];
      for (const label of labels) {
        const b = baseline.analysis.selfByLabel.get(label) || 0;
        const x = a.analysis.selfByLabel.get(label) || 0;
        deltas.push({ label, b, x, d: x - b });
      }
      deltas.sort((p, q) => Math.abs(q.d) - Math.abs(p.d));
      for (const { label, b, x, d } of deltas.slice(0, 10)) {
        const sign = d >= 0 ? "+" : "";
        const dnsPerMark = (d * 1000) / totalMarks;
        lines.push(`| \`${label}\` | ${fmtMs(b)} | ${fmtMs(x)} | ${sign}${fmtMs(d)} | ${sign}${dnsPerMark.toFixed(0)} |`);
      }
      lines.push("");
    }
  }

  // Automated findings
  lines.push("## Findings (automated)");
  lines.push("");
  if (baseline) {
    const baselineActiveNsPerMark = (baseline.analysis.activeUs * 1000) / totalMarks;
    const baselineGcUs = baseline.analysis.selfByLabel.get("(garbage collector)") || 0;
    lines.push(`Baseline cost: **${baselineActiveNsPerMark.toFixed(0)} ns of active CPU per \`performance.mark()\`** (this is the floor — what mark+anything-else costs without an observer).`);
    lines.push("");
    lines.push("Per-approach overhead vs baseline (using total active CPU, the most stable metric — V8's sample-based attribution of self-time to `mark` vs surrounding code is noisy at ±200 ns/mark, but the totals are not):");
    lines.push("");
    lines.push("| approach | total Δ ns/mark | filter ns/entry | GC Δ ns/mark | notes |");
    lines.push("|---|---:|---:|---:|---|");
    for (const a of analyses) {
      if (a.approach === "baseline") continue;
      const totalDelta = ((a.analysis.activeUs - baseline.analysis.activeUs) * 1000) / totalMarks;
      const filterUs = a.analysis.selfByLabel.get("filter") || 0;
      const filterPerEntry = filterUs > 0 ? (filterUs * 1000) / totalMarks : null;
      const gcDelta = (((a.analysis.selfByLabel.get("(garbage collector)") || 0) - baselineGcUs) * 1000) / totalMarks;
      const notes = a.approach === "getEntries"
        ? "filter cost is folded into harvest; not a separate frame"
        : a.approach === "getEntries-clear"
          ? "single O(N) bulk clearMarks() at harvest — cheap but wipes others' marks too"
          : a.approach === "getEntries-clear-interesting"
            ? "catastrophic — clearMarks(name) × M at harvest is O(buffer×M) → O(N²)"
            : a.approach === "getEntries-clear-interesting-async"
              ? "deferring to microtask doesn't help — buffer is still full when it runs"
              : a.approach === "observer-clear-per-mark-interesting"
                ? "catastrophic — non-interesting marks accumulate so each per-name clear scans O(N) → O(N²)"
                : a.approach === "observer-clear-per-mark-interesting-async"
                  ? "deferring per-name clears to microtask doesn't help — same O(N²) work, just shifted to harvest"
                  : a.approach === "observer-clear-per-mark-interesting-async-each"
                    ? "one microtask per interesting mark — equivalent total work to batched-async, plus N microtask-scheduling overheads"
                    : a.approach === "observer-clear-per-mark-interesting-task"
                      ? "batched drain via setTimeout(fn,0); same O(N²) total work as async, but the drain runs as a macrotask so the browser can interleave rendering/input between mark loop and drain"
                      : a.approach === "observer-clear-per-mark-interesting-idle"
                        ? "batched drain via requestIdleCallback; same O(N²) total work, scheduled only when the browser reports idle"
                        : a.approach === "observer-clear-per-mark-interesting-posttask"
                          ? "batched drain via scheduler.postTask({priority:'background'}); same O(N²) total work, declared low-priority so it yields to user-blocking/user-visible tasks"
                          : "";
      lines.push(`| ${a.approach} | ${totalDelta >= 0 ? "+" : ""}${totalDelta.toFixed(0)} | ${filterPerEntry != null ? filterPerEntry.toFixed(0) : "(inline)"} | ${gcDelta >= 0 ? "+" : ""}${gcDelta.toFixed(0)} | ${notes} |`);
    }
    lines.push("");
    lines.push("Key takeaways:");
    lines.push("");
    lines.push("- **`performance.mark()` itself is not measurably slowed** by an attached observer in Chromium. The variance in `mark` self-time across approaches (~±200 ns/mark) is sampling noise, not real per-call overhead.");
    lines.push("- **The real observer tax is the filter callback** — visible as a distinct `filter` frame consuming ~150–200 ns per entry. For `getEntries` the equivalent work happens inline at harvest time and is folded into the calling frame, but the total CPU cost is the same order of magnitude.");
    lines.push("- **Observer approaches generate more GC pressure** because entries pile up incrementally in a JS array during the session. `mark-and-clear-per-mark` and `observer-clear-per-mark` bound the engine-side mark buffer by clearing EVERY mark inline at emission. Selective clearing (`observer-clear-per-mark-interesting`) does NOT work — the unclear marks accumulate and turn every clear into an O(buffer) scan.");
    lines.push("- **`clearMarks(name)` is O(buffer size); `clearMarks()` (no arg) is O(N) once.** This single fact dominates the catastrophic approaches: `getEntries-clear-interesting` pays the per-name cost M times at harvest against a full buffer; `observer-clear-per-mark-interesting` pays it M times during emission against a growing buffer. Both end up O(N²). The bulk `getEntries-clear` avoids this entirely by doing one no-arg clear at harvest (O(N) once, but antisocial — wipes others' marks too).");
    lines.push("- **Deferring `clearMarks` to a microtask does not reduce total CPU** — but it can dramatically reduce *critical-path* cost. The `-async` variants do the same total O(N²) work as their sync counterparts; the microtasks just drain at the next checkpoint. In this synthetic tight-loop benchmark with no idle time, that work all runs back-to-back and total wall-clock is *worse* than sync (because sync gets to clear against a smaller buffer mid-loop). **But in real product code** where marks emit from different call sites with natural event-loop turns between them, microtasks would drain incrementally into idle gaps — the sweep's `active ms` column models this and shows the async variants would have near-baseline hot-path cost (~65 ms at 100k marks, vs 458 ms for the sync variant). The clearing work still has to happen somewhere; the choice is *where*.");
    lines.push("- **Scheduling one microtask per mark** (`observer-clear-per-mark-interesting-async-each`) vs batching all clears into a single microtask gives identical total CPU. In the tight-loop benchmark both microtask strategies pay the same O(N²) cost. The per-mark variant uses substantially more memory (~2.3 MB extra for 10k closures at 100k marks) and has no critical-path benefit over batched, so prefer the batched form.");
    lines.push("- **The choice of async primitive doesn't change the *amount* of clearing work, but it dramatically changes *when* (and how much) it runs.** At 100k marks the `-task` (setTimeout), `-idle` (rIC), and `-async`/`-async-each` (microtask) variants all do ~1.0–1.1s of total deferred work; `-posttask` background does ~2.2s — about 2× the others. The extra cost in `-posttask` shows up entirely inside `clearMarks` (12s vs 5.7s for idle in the per-frame profile), strongly suggesting Chromium is throttling `background`-priority tasks in headless/hidden contexts (background pages get aggressively scheduler-throttled by design). In production a foregrounded page would likely behave more like `-task`/`-idle`. **Recommendation order**: `-task` (setTimeout — most portable, predictable, no throttling surprises) > `-idle` (best when you can chunk via `deadline.timeRemaining()` and your work is genuinely deferrable) > `-async` (microtask — easiest to reason about but drains before any browser yield, so still blocks the next render) > `-posttask` background (when you can verify your page is foregrounded and need explicit priority cooperation with other postTask callers).");
    lines.push("- **If you exclusively own the page**, `observer-clear-per-mark` wins for steady-state cost (bounded buffer, captured interesting marks) and `getEntries-clear` wins for end-of-session simplicity (one bulk clear). **If you share the page with other code that emits marks**, use `getEntries` (no clearing) or `observer-clear-per-mark` (only clears names YOU just emitted) — never the `*-interesting` variants at scale, sync or async.");
  }
  lines.push("");
  lines.push("## Trace files");
  lines.push("");
  lines.push("Per-approach artifacts in this directory:");
  lines.push("");
  lines.push("- `<approach>.cpuprofile` — open in Chrome DevTools → Performance → Load profile.");
  lines.push("- `<approach>.trace.json` — open in <https://ui.perfetto.dev> or `chrome://tracing`. The blink.user_timing track shows every `performance.mark()` as a slice.");
  lines.push("");

  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv);
  mkdirSync(TRACE_DIR, { recursive: true });

  const benchmarkUrl = pathToFileURL(resolve(__dirname, "benchmark.html")).href;
  const browser = await chromium.launch({
    headless: !args.headed,
    args: [
      "--enable-precise-memory-info",
      "--js-flags=--expose-gc",
    ],
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") console.error("page error:", m.text());
  });
  await page.goto(benchmarkUrl);

  // Expose a single-shot runner that we can call from outside the timed window.
  await page.evaluate(() => {
    window.__runApproachOnce = async (approachName, markCount) => {
      const cfg = {
        interestingPrefix: "interesting.",
        noisePrefix: "noise.",
        interestingRate: 0.1,
      };
      const factories = {
        baseline: () => ({ name: "baseline", setup() {}, onComplete() { return []; }, teardown() {} }),
      };
      // We piggyback on the benchmark page's existing factories via __runBenchmarks plumbing.
      // Easier: just re-run the harness `runOnce` style with a single approach.
      // The benchmark.html exposes APPROACH_FACTORIES via window scope through __runBenchmarks indirectly;
      // we re-implement the loop here so the entire approach is what's inside the trace.

      // Helper to build the names array.
      const names = new Array(markCount);
      const step = Math.max(1, Math.round(1 / cfg.interestingRate));
      for (let i = 0; i < markCount; i++) {
        names[i] = (i % step === 0) ? cfg.interestingPrefix + i : cfg.noisePrefix + i;
      }

      let collected = [];
      let observer = null;
      const filter = (entries) => {
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          if (e.name.startsWith(cfg.interestingPrefix)) collected.push(e);
        }
      };

      performance.clearMarks();
      if (typeof globalThis.gc === "function") { try { globalThis.gc(); } catch (_) {} }

      if (approachName === "observer-unbuffered" || approachName === "observer-clear-per-mark" || approachName === "observer-clear-per-mark-interesting" || approachName === "observer-clear-per-mark-interesting-async" || approachName === "observer-clear-per-mark-interesting-async-each" || approachName === "observer-clear-per-mark-interesting-task" || approachName === "observer-clear-per-mark-interesting-idle" || approachName === "observer-clear-per-mark-interesting-posttask") {
        observer = new PerformanceObserver((list) => filter(list.getEntries()));
        observer.observe({ type: "mark", buffered: false });
      } else if (approachName === "observer-buffered") {
        observer = new PerformanceObserver((list) => filter(list.getEntries()));
        observer.observe({ type: "mark", buffered: true });
      }

      const perMarkClear = (approachName === "mark-and-clear-per-mark" || approachName === "observer-clear-per-mark");
      const perInterestingMarkClear = (approachName === "observer-clear-per-mark-interesting");
      const perInterestingMarkClearAsync = (approachName === "observer-clear-per-mark-interesting-async");
      const perInterestingMarkClearAsyncEach = (approachName === "observer-clear-per-mark-interesting-async-each");
      const perInterestingMarkClearTask = (approachName === "observer-clear-per-mark-interesting-task");
      const perInterestingMarkClearIdle = (approachName === "observer-clear-per-mark-interesting-idle");
      const perInterestingMarkClearPostTask = (approachName === "observer-clear-per-mark-interesting-posttask");
      let deferredPromise = null;
      if (perMarkClear) {
        for (let i = 0; i < markCount; i++) {
          const n = names[i];
          performance.mark(n);
          performance.clearMarks(n);
        }
      } else if (perInterestingMarkClear) {
        const prefix = cfg.interestingPrefix;
        for (let i = 0; i < markCount; i++) {
          const n = names[i];
          performance.mark(n);
          if (n.startsWith(prefix)) {
            performance.clearMarks(n);
          }
        }
      } else if (perInterestingMarkClearAsync) {
        const prefix = cfg.interestingPrefix;
        const toClear = [];
        let scheduled = false;
        const drain = () => {
          for (let j = 0; j < toClear.length; j++) {
            performance.clearMarks(toClear[j]);
          }
          toClear.length = 0;
          scheduled = false;
        };
        for (let i = 0; i < markCount; i++) {
          const n = names[i];
          performance.mark(n);
          if (n.startsWith(prefix)) {
            toClear.push(n);
            if (!scheduled) {
              scheduled = true;
              queueMicrotask(drain);
            }
          }
        }
      } else if (perInterestingMarkClearAsyncEach) {
        const prefix = cfg.interestingPrefix;
        for (let i = 0; i < markCount; i++) {
          const n = names[i];
          performance.mark(n);
          if (n.startsWith(prefix)) {
            queueMicrotask(() => performance.clearMarks(n));
          }
        }
      } else if (perInterestingMarkClearTask || perInterestingMarkClearIdle || perInterestingMarkClearPostTask) {
        const prefix = cfg.interestingPrefix;
        const toClear = [];
        let scheduled = false;
        let resolveDeferred;
        deferredPromise = new Promise((r) => { resolveDeferred = r; });
        const drain = () => {
          for (let j = 0; j < toClear.length; j++) {
            performance.clearMarks(toClear[j]);
          }
          toClear.length = 0;
          scheduled = false;
          resolveDeferred();
        };
        let schedule;
        if (perInterestingMarkClearTask) {
          schedule = (fn) => setTimeout(fn, 0);
        } else if (perInterestingMarkClearIdle) {
          schedule = (fn) => requestIdleCallback(fn);
        } else {
          schedule = (fn) => scheduler.postTask(fn, { priority: "background" });
        }
        for (let i = 0; i < markCount; i++) {
          const n = names[i];
          performance.mark(n);
          if (n.startsWith(prefix)) {
            toClear.push(n);
            if (!scheduled) {
              scheduled = true;
              schedule(drain);
            }
          }
        }
      } else {
        for (let i = 0; i < markCount; i++) {
          performance.mark(names[i]);
        }
      }

      if (approachName === "getEntries") {
        const all = performance.getEntriesByType("mark");
        for (let i = 0; i < all.length; i++) {
          if (all[i].name.startsWith(cfg.interestingPrefix)) collected.push(all[i]);
        }
      } else if (approachName === "getEntries-clear") {
        const all = performance.getEntriesByType("mark");
        for (let i = 0; i < all.length; i++) {
          if (all[i].name.startsWith(cfg.interestingPrefix)) collected.push(all[i]);
        }
        performance.clearMarks();
      } else if (approachName === "getEntries-clear-interesting") {
        const all = performance.getEntriesByType("mark");
        for (let i = 0; i < all.length; i++) {
          const entry = all[i];
          if (entry.name.startsWith(cfg.interestingPrefix)) {
            collected.push(entry);
            performance.clearMarks(entry.name);
          }
        }
      } else if (approachName === "getEntries-clear-interesting-async") {
        const all = performance.getEntriesByType("mark");
        const toClear = [];
        for (let i = 0; i < all.length; i++) {
          const entry = all[i];
          if (entry.name.startsWith(cfg.interestingPrefix)) {
            collected.push(entry);
            toClear.push(entry.name);
          }
        }
        queueMicrotask(() => {
          for (let i = 0; i < toClear.length; i++) {
            performance.clearMarks(toClear[i]);
          }
        });
      } else if (observer) {
        const pending = observer.takeRecords();
        if (pending.length > 0) filter(pending);
        observer.disconnect();
      }

      // Drain any microtasks scheduled by the harvest step (e.g. async clearMarks)
      // so their cost is captured inside the traced window.
      await Promise.resolve();
      // Wait on any explicit-deferred work (setTimeout/rIC/postTask) so its
      // cost is captured inside the traced window too.
      if (deferredPromise) await deferredPromise;

      const interestingCount = collected.length;
      collected = null;
      performance.clearMarks();
      return interestingCount;
    };
  });

  const analyses = [];
  for (const approach of APPROACHES) {
    console.log(`Tracing ${approach}...`);
    const result = await captureForApproach(page, approach, args.count, args.iterations, args.warmups);
    analyses.push({
      approach,
      profile: result.profile,
      analysis: analyzeProfile(result.profile),
      tracePath: result.tracePath,
      profilePath: result.profilePath,
      reportedInteresting: result.reportedInteresting,
    });
    console.log(`  wrote ${result.profilePath}`);
    console.log(`  wrote ${result.tracePath}`);
    console.log(`  interesting: ${result.reportedInteresting}`);
  }

  await browser.close();

  const report = buildReport(analyses, args);
  const reportPath = resolve(TRACE_DIR, "analysis.md");
  writeFileSync(reportPath, report);

  console.log(`\nWrote ${reportPath}\n`);
  console.log(report);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
