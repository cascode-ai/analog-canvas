import { rm } from "node:fs/promises";
import { lockInstallation } from "./installation-lock.js";
import { join } from "node:path";
import { releaseAtLeast } from "@icm/agent-adapter";
import { followReviewSkill, type SkillCopyStatus } from "./install-skill.js";
import {
  PACKAGE_LIMIT,
  bundleSkillFiles,
  download,
  installationHome,
  manifestRelease,
  removeUnusedBundles,
  replaceFile,
  setCurrentRelease,
  stableNodeExecutable,
  storeBundle,
  upgradeLauncher,
  verifyInstallationBytes,
} from "./install.js";
import {
  installationState,
  originDirectory,
  type Release,
} from "./installation-state.js";
import { InstallationFailure } from "./installation-diagnostics.js";
import { probeInstalledMcp } from "./installation-probe.js";

// The updater (#2814): one round checks this origin's manifest and, when it
// offers a newer release, downloads, verifies, stores and probes it,
// then makes it the origin's `current`. The running process keeps its
// version; the launcher loads the new one at the next launch.

export type UpdateCode =
  | "REPAIR_REQUIRED"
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
  onManifest?: (manifest: unknown) => void;
  now?: () => Date;
}

export interface UpdateResult {
  code: UpdateCode;
  /** The origin's `current` after this round. */
  current?: Release;
  /** The release the manifest offers. */
  offered?: Release;
  minimumVersion?: string;
  /** Set when the offered release once failed to load here. */
  failedBefore?: true;
  message: string;
}

const MESSAGES: Record<UpdateCode, string> = {
  REPAIR_REQUIRED:
    "Reinstall the verified package for this origin or wait for a higher patch. The failed version cannot start.",
  UPDATED: "Updated; new Agent conversations start the new version.",
  UP_TO_DATE: "No newer release to switch to.",
  UPDATE_AVAILABLE: "A newer release is available; this process only checks.",
  UPDATE_BUSY:
    "Another installation is in progress. Retry the update after it finishes.",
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

/** Runs one update round for `target`'s origin. Never throws for a refusal. */
export async function updateMcp(
  target: UpdateTarget,
  options: UpdateOptions = {},
): Promise<UpdateResult> {
  const directory = originDirectory(target.root, target.serverName);

  const now = (options.now ?? (() => new Date()))();
  const unlock = await lockInstallation(
    target.root,
    target.serverName,
    now,
  ).catch(() => null);
  if (unlock === null) return result("UPDATE_FAILED");
  if (!unlock) return result("UPDATE_BUSY");
  const node = stableNodeExecutable(options.execPath ?? process.execPath);
  const mayDownload = options.mayDownload !== false;
  let outcome: UpdateResult = result("UPDATE_FAILED");
  try {
    outcome = await lockedRound(target, options, node);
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
            ...(outcome.minimumVersion
              ? { minimumVersion: outcome.minimumVersion }
              : {}),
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
      await followCurrent(target, node, now).catch(() => undefined);
      await removeUnusedBundles(target.root, now).catch(() => undefined);
    }
    await unlock().catch(() => undefined);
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
  const { current } = installationState(target);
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
  node: string,
): Promise<UpdateResult> {
  let stage: keyof typeof STAGE_FAILURES = "manifest";
  const { current, installed, quarantined } = installationState(target);
  let before: Partial<UpdateResult> = current ? { current } : {};
  try {
    const manifest: unknown = JSON.parse(
      (
        await download(
          `${target.origin}/api/agent/mcp-manifest.json`,
          128_000,
          "manifest",
          "manual",
        )
      ).toString("utf8"),
    );
    const offer = manifestRelease(manifest, target.origin);
    if ("unusable" in offer) return result("MANIFEST_INVALID", before);
    options.onManifest?.(manifest);
    const offered = { version: offer.version, sha256: offer.sha256 };
    const fields = {
      ...before,
      offered,
      ...(offer.minimumVersion ? { minimumVersion: offer.minimumVersion } : {}),
    };
    before = fields;
    if (
      current &&
      releaseAtLeast(current.version, offer.version) &&
      current.sha256 === installed?.sha256 &&
      current.version !== offer.version
    )
      return result("UP_TO_DATE", fields);
    if (quarantined(offered))
      return result("REPAIR_REQUIRED", { ...fields, failedBefore: true });
    if (installed && releaseAtLeast(installed.version, offer.version))
      return result(
        current?.sha256 === installed.sha256 ? "UP_TO_DATE" : "REPAIR_REQUIRED",
        fields,
      );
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
    await setCurrentRelease(target.root, target.serverName, offered);
    return result("UPDATED", { ...fields, current: offered });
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
