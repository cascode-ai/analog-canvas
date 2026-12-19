#!/usr/bin/env node
/**
 * Run a balanced Vitest unit shard across `modules` and `isolated`.
 *
 * Vitest's built-in `--shard=i/N` slices contiguously across the sorted file
 * list, so heavy directories such as `browser-ngspice/` (19 WASM simulation
 * suites) pile onto one shard while other shards finish in a third of the
 * time.
 *
 * This wrapper lists every file belonging to `modules` and `isolated` via
 * `vitest list --filesOnly` (single source of truth with vitest.config.ts),
 * then deterministically distributes each directory's files (largest first)
 * across shards by fewest files in that directory, fewest files in that
 * project, smallest total byte size, and lowest shard index.
 */
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const VITEST_PKG_PATH = require.resolve("vitest/package.json");
const VITEST_BIN = join(
  dirname(VITEST_PKG_PATH),
  require(VITEST_PKG_PATH).bin.vitest,
);

export const UNIT_SHARD_PROJECTS = ["modules", "isolated"];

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
 * Parse lines emitted by `vitest list --filesOnly --project modules --project isolated`.
 */
export function parseVitestFileList(
  stdout,
  sizeOf = (file) => statSync(file).size,
) {
  const seen = new Set();
  const entries = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^\[([^\]]+)\]\s+(.+)$/u.exec(line);
    if (!match) {
      throw new Error(`Unexpected vitest list --filesOnly line: ${line}`);
    }
    const project = match[1];
    const file = normalizePosix(match[2].trim());
    if (seen.has(file)) {
      throw new Error(`Duplicate unit test file in vitest list: ${file}`);
    }
    seen.add(file);
    entries.push({
      project,
      file,
      dir: posix.dirname(file),
      size: sizeOf(file),
    });
  }
  return entries;
}

/**
 * Group files where one path is a literal substring of another (for example
 * `foo.test.ts` and `foo.test.tsx`). Vitest matches positional CLI filters by
 * substring, so colliding paths must travel together in the same shard to keep
 * shards strictly disjoint.
 */
function groupCollidingFiles(entries) {
  const parent = entries.map((_, index) => index);
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  const lowered = entries.map((entry) => entry.file.toLowerCase());
  for (let i = 0; i < entries.length; i += 1) {
    const shorter = lowered[i];
    for (let j = 0; j < entries.length; j += 1) {
      if (i !== j && lowered[j].includes(shorter)) {
        union(i, j);
      }
    }
  }
  const byRoot = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const root = find(i);
    let group = byRoot.get(root);
    if (!group) {
      group = [];
      byRoot.set(root, group);
    }
    group.push(entries[i]);
  }
  return [...byRoot.values()].map((members) => {
    members.sort((a, b) => compareCodepoints(a.file, b.file));
    return {
      dir: members[0].dir,
      leadFile: members[0].file,
      members,
      size: members.reduce((sum, item) => sum + item.size, 0),
    };
  });
}

/**
 * Deterministically assign test files across `total` shards so every directory
 * and Vitest project (`modules` vs `isolated`) is spread evenly while keeping
 * substring-colliding paths in the same shard.
 */
export function assignBalancedUnitShard(entries, { index, total }) {
  const groups = groupCollidingFiles(entries).sort(
    (a, b) =>
      compareCodepoints(a.dir, b.dir) ||
      b.size - a.size ||
      compareCodepoints(a.leadFile, b.leadFile),
  );
  const buckets = Array.from({ length: total }, (_, bucketIndex) => ({
    bucketIndex,
    bytes: 0,
    files: [],
    perDir: new Map(),
    perProject: new Map(),
  }));
  for (const group of groups) {
    const primaryProject = group.members[0].project;
    buckets.sort(
      (a, b) =>
        (a.perDir.get(group.dir) ?? 0) - (b.perDir.get(group.dir) ?? 0) ||
        (a.perProject.get(primaryProject) ?? 0) -
          (b.perProject.get(primaryProject) ?? 0) ||
        a.bytes - b.bytes ||
        a.files.length - b.files.length ||
        a.bucketIndex - b.bucketIndex,
    );
    const chosen = buckets[0];
    for (const member of group.members) {
      chosen.files.push(member.file);
      chosen.bytes += member.size;
      chosen.perDir.set(member.dir, (chosen.perDir.get(member.dir) ?? 0) + 1);
      chosen.perProject.set(
        member.project,
        (chosen.perProject.get(member.project) ?? 0) + 1,
      );
    }
  }
  const bucket = buckets.find(
    (candidate) => candidate.bucketIndex === index - 1,
  );
  return {
    files: bucket ? bucket.files : [],
    bytes: bucket ? bucket.bytes : 0,
    totalFiles: entries.length,
  };
}

export function parseCliArgs(argv) {
  let shardSpec = null;
  const extraArgs = [];
  let afterSeparator = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (afterSeparator) {
      extraArgs.push(arg);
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
    if (!arg.startsWith("-")) {
      throw new Error(
        `Unexpected positional argument "${arg}"; run-unit-shard shards all project files`,
      );
    }
    extraArgs.push(arg);
  }
  return { shard: parseShard(shardSpec), extraArgs };
}

function projectArgs() {
  return UNIT_SHARD_PROJECTS.flatMap((project) => ["--project", project]);
}

function runVitest(args, options = {}) {
  const result = spawnSync(process.execPath, [VITEST_BIN, ...args], {
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

function listUnitFiles() {
  const listed = runVitest(["list", "--filesOnly", ...projectArgs()], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (listed.status !== 0) {
    if (listed.stdout) process.stderr.write(listed.stdout);
    if (listed.stderr) process.stderr.write(listed.stderr);
    const reason =
      listed.status === null && listed.signal
        ? `signal ${listed.signal}`
        : `exit status ${listed.status ?? 1}`;
    throw new Error(`Vitest file discovery failed with ${reason}`);
  }
  const entries = parseVitestFileList(listed.stdout);
  if (entries.length === 0) {
    throw new Error("Vitest file discovery returned zero unit test files");
  }
  return entries;
}

function main() {
  const { shard, extraArgs } = parseCliArgs(process.argv.slice(2));
  if (shard.total === 1) {
    const run = runVitest(["run", ...projectArgs(), ...extraArgs], {
      stdio: "inherit",
    });
    process.exitCode = run.status ?? 1;
    return;
  }

  const entries = listUnitFiles();
  const assignment = assignBalancedUnitShard(entries, shard);
  process.stdout.write(
    `[unit-shard] ${shard.index}/${shard.total}: ${assignment.files.length}/${assignment.totalFiles} files (${Math.round(assignment.bytes / 1024)} KB)\n`,
  );
  if (assignment.files.length === 0) {
    process.exitCode = 0;
    return;
  }
  const run = runVitest(
    ["run", ...projectArgs(), ...extraArgs, ...assignment.files],
    { stdio: "inherit" },
  );
  if (run.status === null && run.signal) {
    process.stderr.write(
      `[unit-shard] Vitest terminated by signal ${run.signal}\n`,
    );
  }
  process.exitCode = run.status ?? 1;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main();
}
