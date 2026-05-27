// Playwright driver for benchmark.html.
//
// Usage:
//   node run-benchmarks.mjs                      # default config
//   node run-benchmarks.mjs --counts 100,1000    # override mark counts
//   node run-benchmarks.mjs --iterations 10      # override iteration count
//   node run-benchmarks.mjs --headed             # run with a visible browser
//
// Output:
//   results.json  -- full report including raw runs
//   results.md    -- human-readable summary table

import { chromium } from "playwright";
import { fileURLToPath, pathToFileURL } from "url";
import { dirname, resolve } from "path";
import { writeFileSync } from "fs";
import { approachesSection, sweepColumnsSection } from "./report-glossary.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { headed: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--headed") args.headed = true;
    else if (a === "--counts") args.markCounts = argv[++i].split(",").map((n) => parseInt(n, 10));
    else if (a === "--iterations") args.iterations = parseInt(argv[++i], 10);
    else if (a === "--warmup") args.warmupIterations = parseInt(argv[++i], 10);
    else if (a === "--rate") args.interestingRate = parseFloat(argv[++i]);
  }
  return args;
}

function formatMs(stat) {
  return stat ? stat.mean.toFixed(3) : "—";
}

function formatBytes(stat) {
  if (!stat || stat.mean == null) return "—";
  const kb = stat.mean / 1024;
  if (Math.abs(kb) < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function toMarkdown(report) {
  const lines = [];
  lines.push("# performance.getEntries vs PerformanceObserver — benchmark results");
  lines.push("");
  lines.push(`- User agent: \`${report.userAgent}\``);
  lines.push(`- Timestamp: ${report.timestamp}`);
  lines.push(`- Heap measurement available: ${report.heapMeasurementAvailable}`);
  lines.push(`- GC exposed: ${report.gcExposed}`);
  lines.push(`- Iterations per cell: ${report.config.iterations} (after ${report.config.warmupIterations} warmup)`);
  lines.push(`- Interesting rate: ${(report.config.interestingRate * 100).toFixed(0)}%`);
  lines.push("");

  lines.push(approachesSection());
  lines.push(sweepColumnsSection());

  const byCount = new Map();
  for (const cell of report.results) {
    if (!byCount.has(cell.markCount)) byCount.set(cell.markCount, []);
    byCount.get(cell.markCount).push(cell);
  }

  for (const [count, cells] of byCount) {
    lines.push(`## ${count.toLocaleString()} marks`);
    lines.push("");
    lines.push("| approach | setup ms | mark ms (mean) | mark p95 | harvest ms (mean) | harvest p95 | deferred ms (mean) | active ms (mean) | active p95 | total ms (mean) | total p95 | interesting | buffer | heap Δ |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const c of cells) {
      lines.push("| " + [
        c.approach,
        formatMs(c.setupMs),
        formatMs(c.markMs),
        c.markMs ? c.markMs.p95.toFixed(3) : "—",
        formatMs(c.harvestMs),
        c.harvestMs ? c.harvestMs.p95.toFixed(3) : "—",
        formatMs(c.deferredMs),
        formatMs(c.activeMs),
        c.activeMs ? c.activeMs.p95.toFixed(3) : "—",
        formatMs(c.totalMs),
        c.totalMs ? c.totalMs.p95.toFixed(3) : "—",
        c.interestingCount.toLocaleString(),
        c.markBufferEntries.toLocaleString(),
        formatBytes(c.heapDeltaBytes),
      ].join(" | ") + " |");
    }
    lines.push("");
  }

  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv);
  const overrides = {};
  if (args.markCounts) overrides.markCounts = args.markCounts;
  if (args.iterations) overrides.iterations = args.iterations;
  if (args.warmupIterations) overrides.warmupIterations = args.warmupIterations;
  if (args.interestingRate) overrides.interestingRate = args.interestingRate;

  const benchmarkUrl = pathToFileURL(resolve(__dirname, "benchmark.html")).href;

  console.log("Launching Chromium...");
  const browser = await chromium.launch({
    headless: !args.headed,
    args: [
      "--enable-precise-memory-info", // makes performance.memory accurate
      "--js-flags=--expose-gc",       // exposes window.gc for between-run cleanup
    ],
  });
  const context = await browser.newContext();
  const page = await context.newPage();

  page.on("console", (msg) => {
    if (msg.type() === "error") console.error("page error:", msg.text());
  });

  await page.goto(benchmarkUrl);

  console.log("Running benchmarks (this may take a minute for the 100k case)...");
  // Run with a generous timeout because 100k marks × multiple iterations × 4 approaches takes a while.
  const report = await page.evaluate(async (ovr) => {
    return await window.__runBenchmarks(ovr);
  }, overrides);

  await browser.close();

  const jsonPath = resolve(__dirname, "results.json");
  const mdPath = resolve(__dirname, "results.md");
  writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  writeFileSync(mdPath, toMarkdown(report));

  console.log(`\nWrote ${jsonPath}`);
  console.log(`Wrote ${mdPath}`);
  console.log("\nSummary:\n");
  console.log(toMarkdown(report));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
