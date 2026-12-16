#!/usr/bin/env node
/**
 * Run a balanced Playwright E2E shard.
 *
 * Playwright's built-in `--shard=i/N` groups tests by worker options
 * (`test.use(...)`) before slicing contiguously. Heavy specs that disable
 * trace/screenshot capture (`task-canvas`, `agent-connection`, `agent-bus-*`)
 * therefore pile onto shard 1/N while other shards finish in a third of the
 * time.
 *
 * This wrapper lists the selected tests as JSON, groups tests by unique
 * `(file, line)` declaration (so `for`-loop generated cases at one line stay
 * together without duplicate runs), and distributes each file's declarations
 * evenly across shards by least cases per file, then least total cases.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_REPORT_PATH = "test-results/e2e-report.json";
const require = createRequire(import.meta.url);
const PLAYWRIGHT_CLI = require.resolve("@playwright/test/cli");
const PLAYWRIGHT_JSON_ENV_KEYS = [
  "PLAYWRIGHT_JSON_OUTPUT_FILE",
  "PLAYWRIGHT_JSON_OUTPUT_DIR",
  "PLAYWRIGHT_JSON_OUTPUT_NAME",
];

export function parseShard(spec) {
  const match = /^(\d+)\/(\d+)$/u.exec(String(spec ?? "").trim());
  if (!match) throw new Error(`Invalid shard specification: ${spec}`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (total < 1 || index < 1 || index > total) {
    throw new Error(`Shard out of range: ${spec}`);
  }
  return { index, total };
}

function normalizePosix(value) {
  return value.replace(/\\/gu, "/");
}

function compareCodepoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Extract unique `(file, line)` test locations and their case counts from a
 * Playwright `--list --reporter=json` payload.
 */
export function extractTestLocations(report, cwd = process.cwd()) {
  if (Array.isArray(report?.errors) && report.errors.length > 0) {
    const messages = report.errors
      .map((entry) => entry?.message ?? JSON.stringify(entry))
      .join("\n");
    throw new Error(`Playwright discovery reported errors:\n${messages}`);
  }
  const rawRoot = report?.config?.rootDir;
  const relRoot = rawRoot ? normalizePosix(relative(cwd, rawRoot)) : "";
  const prefix =
    relRoot && relRoot !== "." ? `${relRoot.replace(/\/+$/u, "")}/` : "";
  const byLocation = new Map();

  function walk(suite) {
    for (const spec of suite.specs ?? []) {
      const count = (spec.tests ?? []).length;
      if (count === 0) continue;
      const file = normalizePosix(spec.file);
      const target = `${prefix}${file}:${spec.line}`;
      const existing = byLocation.get(target);
      if (existing) {
        existing.cases += count;
      } else {
        byLocation.set(target, {
          file,
          line: spec.line,
          target,
          cases: count,
        });
      }
    }
    for (const child of suite.suites ?? []) {
      walk(child);
    }
  }

  for (const suite of report?.suites ?? []) {
    walk(suite);
  }
  return [...byLocation.values()];
}

/**
 * Deterministically partition `(file, line)` locations into `total` balanced
 * shards. Within each file, multi-case declarations (e.g., `for`-loops) are
 * placed first onto the shard with the fewest cases from that file, then the
 * fewest total cases, then the lowest shard index.
 */
export function assignBalancedShard(locations, { index, total }) {
  const sorted = [...locations].sort(
    (a, b) =>
      compareCodepoints(a.file, b.file) || b.cases - a.cases || a.line - b.line,
  );
  const buckets = Array.from({ length: total }, (_, bucketIndex) => ({
    bucketIndex,
    cases: 0,
    perFile: new Map(),
    targets: [],
  }));
  for (const loc of sorted) {
    buckets.sort(
      (a, b) =>
        (a.perFile.get(loc.file) ?? 0) - (b.perFile.get(loc.file) ?? 0) ||
        a.cases - b.cases ||
        a.bucketIndex - b.bucketIndex,
    );
    const chosen = buckets[0];
    chosen.cases += loc.cases;
    chosen.perFile.set(
      loc.file,
      (chosen.perFile.get(loc.file) ?? 0) + loc.cases,
    );
    chosen.targets.push(loc.target);
  }
  const bucket = buckets.find((entry) => entry.bucketIndex === index - 1);
  return {
    targets: bucket ? bucket.targets : [],
    cases: bucket ? bucket.cases : 0,
    totalCases: sorted.reduce((sum, loc) => sum + loc.cases, 0),
  };
}

export function parseCliArgs(argv) {
  let shardSpec = null;
  let workers = null;
  const specs = [];
  let afterSeparator = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (afterSeparator) {
      specs.push(arg);
      continue;
    }
    if (arg === "--") {
      afterSeparator = true;
      continue;
    }
    if (arg.startsWith("--shard=")) {
      shardSpec = arg.slice("--shard=".length);
      continue;
    }
    if (arg === "--shard") {
      if (i + 1 >= argv.length) throw new Error("--shard requires a value");
      shardSpec = argv[++i];
      continue;
    }
    if (arg.startsWith("--workers=")) {
      workers = arg.slice("--workers=".length);
      continue;
    }
    if (arg === "--workers") {
      if (i + 1 >= argv.length) throw new Error("--workers requires a value");
      workers = argv[++i];
      continue;
    }
    specs.push(arg);
  }

  return { shard: parseShard(shardSpec), workers, specs };
}

function writeEmptyReport(path = DEFAULT_REPORT_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify(
      {
        suites: [],
        stats: {
          startTime: new Date().toISOString(),
          duration: 0,
          expected: 0,
          skipped: 0,
          unexpected: 0,
          flaky: 0,
        },
      },
      null,
      2,
    ) + "\n",
  );
}

function runPlaywright(args, options = {}) {
  const result = spawnSync(
    process.execPath,
    [PLAYWRIGHT_CLI, "test", ...args],
    {
      ...options,
    },
  );
  if (result.error) {
    throw result.error;
  }
  return result;
}

function listLocations(specs) {
  const env = { ...process.env };
  for (const key of PLAYWRIGHT_JSON_ENV_KEYS) delete env[key];
  const listed = runPlaywright(["--list", "--reporter=json", ...specs], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env,
  });
  if (listed.status !== 0) {
    if (listed.stdout) process.stderr.write(listed.stdout);
    if (listed.stderr) process.stderr.write(listed.stderr);
    throw new Error(
      `Playwright test discovery failed with exit status ${listed.status ?? 1}`,
    );
  }
  const report = JSON.parse(listed.stdout);
  const locations = extractTestLocations(report);
  if (locations.length === 0) {
    throw new Error(
      `Playwright test discovery returned zero tests for: ${specs.join(" ")}`,
    );
  }
  return locations;
}

function main() {
  const { shard, workers, specs } = parseCliArgs(process.argv.slice(2));
  const workerArgs = workers ? [`--workers=${workers}`] : [];

  if (shard.total === 1) {
    const run = runPlaywright([...workerArgs, ...specs], { stdio: "inherit" });
    process.exitCode = run.status ?? 1;
    return;
  }

  const locations = listLocations(specs);
  const assignment = assignBalancedShard(locations, shard);

  process.stdout.write(
    `[e2e-shard] ${shard.index}/${shard.total}: ${assignment.cases}/${assignment.totalCases} cases across ${assignment.targets.length} locations\n`,
  );

  if (assignment.targets.length === 0) {
    writeEmptyReport();
    process.exitCode = 0;
    return;
  }

  const run = runPlaywright([...workerArgs, ...assignment.targets], {
    stdio: "inherit",
  });
  process.exitCode = run.status ?? 1;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main();
}
