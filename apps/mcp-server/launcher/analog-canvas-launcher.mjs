#!/usr/bin/env node
// The Analog Canvas MCP launcher (#2813). Every host registration runs this
// one file. It loads, in this process, the adapter version its origin's
// `current` pointer names, so the host's stdio reaches the adapter
// unchanged. Node built-ins only: the installer copies this file as it is.
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Raised whenever this file changes, so an older copy never replaces it. */
export const LAUNCHER_REVISION = 3;

// The adapter's own default, so an unset variable reaches the same site.
const DEFAULT_ORIGIN = "https://analog-canvas.tokenzhang.com";

const root = dirname(fileURLToPath(import.meta.url));
const origin = new URL(process.env.ANALOG_CANVAS_API_URL || DEFAULT_ORIGIN)
  .origin;
// The installer's name for this site's registration and pointers.
const serverName = `analog-canvas-${createHash("sha256").update(origin).digest("hex").slice(0, 16)}`;
const pointers = join(root, "origins", serverName);

function release(name) {
  try {
    const value = JSON.parse(
      readFileSync(join(pointers, `${name}.json`), "utf8"),
    );
    return /^\d+\.\d+\.\d+$/u.test(value?.version) &&
      /^[a-f0-9]{64}$/u.test(value?.sha256)
      ? { version: value.version, sha256: value.sha256 }
      : undefined;
  } catch {
    return undefined;
  }
}

function readJson(name, fallback) {
  try {
    return JSON.parse(readFileSync(join(pointers, name), "utf8"));
  } catch {
    return fallback;
  }
}

/** Replaces a file in one step, so readers see the old or the new whole. */
function writeJson(name, value) {
  const temporary = join(pointers, `.${name}.${randomUUID()}`);
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
  });
  renameSync(temporary, join(pointers, name));
}

/**
 * One entry per SHA-256 that failed to load; only an explicit installation
 * of that release removes it. A record that cannot be written never stops
 * the launch.
 */
function recordFailure(release, reason) {
  withSiteLock(() => {
    writeJson("failed.json", [
      ...readJson("failed.json", []).filter(
        (entry) => entry?.sha256 !== release.sha256,
      ),
      { ...release, reason, at: new Date().toISOString() },
    ]);
  });
}

// Share the installer's per-origin transaction for failure records and recovery.
function withSiteLock(write) {
  const lock = join(pointers, "update.lock");
  try {
    writeFileSync(
      lock,
      JSON.stringify({
        pid: process.pid,
        token: randomUUID(),
        at: new Date().toISOString(),
      }),
      { flag: "wx", mode: 0o600 },
    );
    try {
      write();
    } finally {
      rmSync(lock, { force: true });
    }
  } catch {
    // A busy or read-only store must not prevent the working adapter starting.
  }
}

// Older adapters consult only current.json. Switch it back only after
// acknowledgment and only if no installer replaced the failing pointer.
function recover(working, failed) {
  withSiteLock(() => {
    if (
      release("current")?.sha256 === failed.sha256 &&
      readJson("failed.json", []).some(
        (entry) => entry?.sha256 === failed.sha256,
      )
    )
      writeJson("current.json", { ...working, recoveredFrom: failed });
  });
}

// A lease names the process using a version, so removing unused versions
// can skip it.
let lease;
function holdLease(directory) {
  releaseLease();
  try {
    mkdirSync(join(directory, "leases"), { recursive: true });
    const path = join(directory, "leases", `${process.pid}.json`);
    writeFileSync(
      path,
      `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`,
    );
    lease = path;
  } catch {
    lease = undefined;
  }
}
function releaseLease() {
  if (lease) rmSync(lease, { force: true });
  lease = undefined;
}
process.on("exit", releaseLease);

// An installation or update probe checks that this launcher starts
// `current` (#2815): it leaves no lease or failure record, and never falls
// back, so a failing launcher cannot mark a working version as failed.
const probe = process.env.ANALOG_CANVAS_MCP_PROBE === "1";
const args = process.argv.slice(2);
const current = release("current");
const previous = release("previous");
const candidates = [
  ...(current ? [["current", current]] : []),
  ...(!probe && previous && previous.sha256 !== current?.sha256
    ? [["previous", previous]]
    : []),
];
const failures = probe ? [] : readJson("failed.json", []);
let loaded = false;
let fallback;
for (const [pointer, candidate] of candidates) {
  // Only a repair probe may retry a quarantined archive.
  if (
    Array.isArray(failures) &&
    failures.some((failure) => failure?.sha256 === candidate.sha256)
  ) {
    fallback = {
      from: candidate,
      reason: "Previous startup failed. Reinstall the verified package.",
    };
    continue;
  }
  const directory = join(
    root,
    "store",
    `${candidate.version}-${candidate.sha256.slice(0, 12)}`,
  );
  const entry = join(directory, "analog-canvas-mcp.mjs");
  if (!probe) holdLease(directory);
  let started = false;
  // The adapter calls `started()` once its startup checks pass, before it
  // reads a message or runs a command; until then the previous version can
  // still take over.
  globalThis.analogCanvasLauncher = {
    revision: LAUNCHER_REVISION,
    root,
    origin,
    serverName,
    loaded: { pointer, ...candidate },
    ...(fallback ? { fallback } : {}),
    started() {
      if (!started && fallback && pointer === "previous")
        recover(candidate, fallback.from);
      started = true;
    },
  };
  process.argv = [process.argv[0], entry, ...args];
  try {
    await import(pathToFileURL(entry).href);
    loaded = true;
    break;
  } catch (error) {
    if (started || probe) throw error;
    const reason =
      error?.code === "ERR_MODULE_NOT_FOUND"
        ? "Adapter module missing"
        : "Adapter startup failed";
    recordFailure(candidate, reason);
    fallback = { from: candidate, reason };
  }
}
if (!loaded) {
  releaseLease();
  process.stderr.write(
    `Analog Canvas MCP: no installed version for ${origin} loads${fallback ? ` (${fallback.reason})` : ""}. Install it again with the command in ${origin}/api/agent/mcp-manifest.json, then restart the host or open a new conversation.\n`,
  );
  process.exitCode = 1;
}
