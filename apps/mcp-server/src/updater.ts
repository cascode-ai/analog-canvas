import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { releaseAtLeast } from "@icm/agent-adapter";
import { followReviewSkill, type SkillCopyStatus } from "./install-skill.js";
import {
  PACKAGE_LIMIT,
  bundleSkillFiles,
  download,
  failedReleases,
  installationHome,
  manifestRelease,
  originDirectory,
  parseRelease,
  processExited,
  readText,
  removeUnusedBundles,
  replaceFile,
  setCurrentRelease,
  stableNodeExecutable,
  storeBundle,
  upgradeLauncher,
  verifyInstallationBytes,
  type Release,
} from "./install.js";
import { InstallationFailure } from "./installation-diagnostics.js";
import { probeInstalledMcp } from "./installation-probe.js";

// The updater (#2814): one round checks this origin's manifest and, when it
// offers a newer release, downloads, verifies, stores and probes it,
// then makes it the origin's `current`. The running process keeps its
// version; the launcher loads the new one at the next launch.

export type UpdateCode =
  | "UPDATED"
  | "UP_TO_DATE"
  | "UPDATE_AVAILABLE"
  | "UPDATE_BUSY"
  | "NODE_VERSION_UNSUPPORTED"
  | "PACKAGE_INTEGRITY_FAILED"
  | "UNEXPECTED_REDIRECT"
  | "MCP_PROBE_FAILED"
  | "MANIFEST_FETCH_FAILED"
  | "MANIFEST_INVALID"
  | "PACKAGE_DOWNLOAD_FAILED"
  | "PACKAGE_EXTRACTION_FAILED"
  | "UPDATE_FAILED";

/** Where an installation keeps one origin's pointers. */
export interface UpdateTarget {
  /** `~/.analog-canvas/mcp`. */
  root: string;
  origin: string;
  serverName: string;
}

export interface UpdateOptions {
  /** The running Node's version, checked against `requirements.node`. */
  nodeVersion?: string;
  execPath?: string;
  /** False checks only, for processes that exit after one command. */
  mayDownload?: boolean;
  now?: () => Date;
}

export interface UpdateResult {
  code: UpdateCode;
  /** The origin's `current` after this round. */
  current?: Release;
  /** The release the manifest offers. */
  offered?: Release;
  /** Set when the offered release once failed to load here. */
  failedBefore?: true;
  message: string;
}

/** A lock older than this belongs to a process that did not finish. */
const UPDATE_LOCK_STALE_MS = 10 * 60_000;

const MESSAGES: Record<UpdateCode, string> = {
  UPDATED: "Updated; new Agent conversations start the new version.",
  UP_TO_DATE: "No newer release to switch to.",
  UPDATE_AVAILABLE: "A newer release is available; this process only checks.",
  UPDATE_BUSY: "Another process is updating this origin.",
  NODE_VERSION_UNSUPPORTED: "This Node.js is older than the release requires.",
  PACKAGE_INTEGRITY_FAILED: "The archive does not match its SHA-256.",
  UNEXPECTED_REDIRECT: "The origin redirected the manifest or archive.",
  MCP_PROBE_FAILED: "The new version did not pass the MCP probe.",
  MANIFEST_FETCH_FAILED: "The manifest could not be read.",
  MANIFEST_INVALID: "The manifest does not declare a usable release.",
  PACKAGE_DOWNLOAD_FAILED: "The archive could not be downloaded.",
  PACKAGE_EXTRACTION_FAILED: "The archive could not be unpacked.",
  UPDATE_FAILED: "The new version could not be made current.",
};

/** Only `>=x.y.z` is a requirement this updater can judge. */
function nodeSatisfies(
  requirement: string,
  version: string,
): boolean | undefined {
  const minimum = /^>=(\d+\.\d+\.\d+)$/u.exec(requirement)?.[1];
  return minimum === undefined
    ? undefined
    : releaseAtLeast(version.replace(/^v/u, ""), minimum);
}

/** True only when the lock names a process that no longer runs. */
function holderExited(lock: string | undefined): boolean {
  let pid: unknown;
  try {
    pid = (JSON.parse(lock ?? "") as { pid?: unknown }).pid;
  } catch {
    return false;
  }
  return (
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    processExited(pid)
  );
}

/**
 * Serializes one origin's updates; undefined when another process holds it.
 * A lock is stale once its holder has exited, or, when that cannot be told
 * (no pid, or a pid reused by another process), once it is older than
 * UPDATE_LOCK_STALE_MS. A stale lock is removed only while it still holds
 * what was read before it was judged, so a process taking it over does not
 * remove the fresh lock another one just wrote. The window left between that
 * re-read and the removal can at worst run two rounds at once, which write
 * the same release.
 */
async function lock(directory: string, now: Date) {
  const path = join(directory, "update.lock");
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(
        path,
        `${JSON.stringify({ token, pid: process.pid, at: now.toISOString() })}\n`,
        { mode: 0o600, flag: "wx" },
      );
      return async () => {
        if ((await readFile(path, "utf8").catch(() => "")).includes(token))
          await rm(path, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const seen = await readFile(path, "utf8").catch(() => undefined);
      const held = await stat(path).catch(() => undefined);
      if (
        held &&
        now.getTime() - held.mtimeMs <= UPDATE_LOCK_STALE_MS &&
        !holderExited(seen)
      )
        return undefined;
      if (
        seen !== undefined &&
        (await readFile(path, "utf8").catch(() => undefined)) === seen
      )
        await rm(path, { force: true });
    }
  }
  return undefined;
}

/** Runs one update round for `target`'s origin. Never throws for a refusal. */
export async function updateMcp(
  target: UpdateTarget,
  options: UpdateOptions = {},
): Promise<UpdateResult> {
  const directory = originDirectory(target.root, target.serverName);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const now = (options.now ?? (() => new Date()))();
  const unlock = await lock(directory, now);
  if (!unlock) return result("UPDATE_BUSY");
  const node = stableNodeExecutable(options.execPath ?? process.execPath);
  const mayDownload = options.mayDownload !== false;
  let outcome: UpdateResult = result("UPDATE_FAILED");
  try {
    outcome = await lockedRound(target, options, directory, node);
    return outcome;
  } finally {
    // runtime.update reports the last round any process on this origin ran.
    await replaceFile(
      join(directory, "update.json"),
      `${JSON.stringify(
        {
          lastCheck: {
            at: now.toISOString(),
            code: outcome.code,
            ...(outcome.offered ? { offered: outcome.offered.version } : {}),
          },
        },
        null,
        2,
      )}\n`,
    ).catch(() => undefined);
    // Also after rounds that switch nothing, so a switch an older version
    // made is followed and cleaned up; a process that only checks leaves the
    // installation alone.
    if (mayDownload) {
      await followCurrent(target, node, now);
      await removeUnusedBundles(target.root, now);
    }
    await unlock();
  }
}

/**
 * `shared.json` at the root: what the last round that may download, of any
 * origin, did to what every origin shares (#2815).
 */
export interface SharedOutcome {
  at: string;
  /** Set when the current bundle offered a launcher of a higher revision. */
  launcher?: { revision: number; replaced: boolean };
  /** Each copy of the review Skill there is. */
  skills?: { path: string; status: SkillCopyStatus }[];
}

/**
 * Brings what every origin shares up to this origin's `current` (#2815): a
 * launcher of a higher revision, and the review Skill copies the installer
 * wrote, then records it. Neither changes the round's switch. Never throws.
 */
async function followCurrent(target: UpdateTarget, node: string, now: Date) {
  const current = parseRelease(
    await readText(
      join(originDirectory(target.root, target.serverName), "current.json"),
    ).catch(() => undefined),
  );
  if (!current) return;
  const launcher = await upgradeLauncher(
    target.root,
    target.origin,
    current,
    node,
  ).catch(() => undefined);
  const skills = await followReviewSkill(
    installationHome(target.root),
    current.version,
    () => bundleSkillFiles(target.root, current),
  );
  const shared: SharedOutcome = {
    at: now.toISOString(),
    ...(launcher ? { launcher } : {}),
    ...(skills.length ? { skills } : {}),
  };
  await replaceFile(
    join(target.root, "shared.json"),
    `${JSON.stringify(shared, null, 2)}\n`,
  ).catch(() => undefined);
}

function result(code: UpdateCode, fields: Partial<UpdateResult> = {}) {
  return { code, ...fields, message: MESSAGES[code] };
}

/** The code a failure at `stage` reports when it names none of its own. */
const STAGE_FAILURES = {
  manifest: "MANIFEST_FETCH_FAILED",
  download: "PACKAGE_DOWNLOAD_FAILED",
  extract: "PACKAGE_EXTRACTION_FAILED",
  probe: "MCP_PROBE_FAILED",
  switch: "UPDATE_FAILED",
} as const satisfies Record<string, UpdateCode>;

async function lockedRound(
  target: UpdateTarget,
  options: UpdateOptions,
  directory: string,
  node: string,
): Promise<UpdateResult> {
  let stage: keyof typeof STAGE_FAILURES = "manifest";
  const current = parseRelease(await readText(join(directory, "current.json")));
  const before = current ? { current } : {};
  try {
    const offer = manifestRelease(
      JSON.parse(
        (
          await download(
            `${target.origin}/api/agent/mcp-manifest.json`,
            128_000,
            "manifest",
            "manual",
          )
        ).toString("utf8"),
      ),
      target.origin,
    );
    if ("unusable" in offer) return result("MANIFEST_INVALID", before);
    const offered = { version: offer.version, sha256: offer.sha256 };
    const fields = { ...before, offered };
    if (current && releaseAtLeast(current.version, offer.version))
      return result("UP_TO_DATE", fields);
    const failed = failedReleases(
      await readText(join(directory, "failed.json")),
    );
    if (
      failed?.some(
        (entry) => (entry as Partial<Release>)?.sha256 === offer.sha256,
      )
    )
      return result("UP_TO_DATE", { ...fields, failedBefore: true });
    const supported = nodeSatisfies(
      offer.node,
      options.nodeVersion ?? process.versions.node,
    );
    if (supported === undefined) return result("MANIFEST_INVALID", fields);
    if (!supported) return result("NODE_VERSION_UNSUPPORTED", fields);
    // Release signatures (#2811) refuse an offer here, before any download.
    if (options.mayDownload === false)
      return result("UPDATE_AVAILABLE", fields);
    stage = "download";
    const bytes = await download(
      offer.url,
      PACKAGE_LIMIT,
      "download",
      offer.sameOrigin ? "manual" : "follow",
    );
    verifyInstallationBytes(bytes, offer.sha256);
    stage = "extract";
    const bundle = await storeBundle(target.root, offered, bytes);
    stage = "probe";
    try {
      await probeInstalledMcp(
        node,
        join(bundle.directory, "analog-canvas-mcp.mjs"),
        offer.version,
      );
    } catch {
      if (!bundle.reused)
        await rm(bundle.directory, { recursive: true, force: true });
      return result("MCP_PROBE_FAILED", fields);
    }
    stage = "switch";
    await setCurrentRelease(target.root, target.serverName, offered, {
      clearFailure: false,
    });
    return result("UPDATED", { current: offered, offered });
  } catch (error) {
    if (error instanceof SyntaxError && stage === "manifest")
      return result("MANIFEST_INVALID", before);
    const named = error instanceof InstallationFailure ? error.code : "";
    return result(
      named in MESSAGES ? (named as UpdateCode) : STAGE_FAILURES[stage],
      before,
    );
  }
}
