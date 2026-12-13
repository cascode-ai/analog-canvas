import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  AGENT_MCP_VERSION,
  releaseAtLeast,
  type AgentAdapterInstallation,
} from "@icm/agent-adapter";
import { readText } from "./install.js";
import {
  installationState,
  originDirectory,
  type Release,
} from "./installation-state.js";
import { AUTO_UPDATE_VARIABLE } from "./installation-config.js";
import {
  updateMcp,
  type SharedOutcome,
  type UpdateResult,
  type UpdateTarget,
} from "./updater.js";

/** How often a running adapter checks its origin for a release (#2814). */
const UPDATE_INTERVAL_MS = 6 * 60 * 60_000;

/** The global the launcher (#2813) sets before it loads an adapter. */
export interface LauncherHandle extends UpdateTarget {
  revision: number;
  loaded: { pointer: "current" | "previous"; version: string; sha256: string };
  fallback?: { from: Release; reason: string };
  started(): void;
}

function launcherHandle(): LauncherHandle | undefined {
  return (globalThis as { analogCanvasLauncher?: LauncherHandle })
    .analogCanvasLauncher;
}

/** A verified switch, never a failed or missing current entry. */
function staged(launcher: LauncherHandle, current: Release | undefined) {
  return current && current.sha256 !== launcher.loaded.sha256
    ? current
    : undefined;
}

export interface LastCheck {
  at: string;
  code: string;
  offered?: string;
  minimumVersion?: string;
}

function updateRemedy(code: string | undefined, auto: boolean) {
  switch (code ?? "") {
    case "REPAIR_REQUIRED":
      return "reinstall";
    case "NODE_VERSION_UNSUPPORTED":
      return "use-supported-node";
    case "PACKAGE_INTEGRITY_FAILED":
    case "UNEXPECTED_REDIRECT":
    case "MANIFEST_INVALID":
      return "stop";
    case "PACKAGE_DOWNLOAD_FAILED":
      return "retry-download";
    case "MCP_PROBE_FAILED":
      return "wait-for-higher-patch";
    default:
      return auto ? "update" : "ask-before-update";
  }
}

/** A record an update round wrote; undefined when missing or unreadable. */
async function recorded<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse((await readText(path)) ?? "null") ?? undefined;
  } catch {
    return undefined;
  }
}

/** `connection_status` runtime.update. */
export interface RuntimeUpdate {
  auto: "on" | "off";
  launcher: boolean;
  running: { version: string; sha256?: string };
  origin?: string;
  processId: string;
  offered?: string;
  minimumVersion?: string;
  pending?: true;
  installed?: Release;
  failed?: Release;
  next?: Release;
  remedy?: string;
  current?: Release;
  /** The origin's `current` when it is not the running version. */
  staged?: Release;
  lastCheck?: LastCheck;
  lastFallback?: { from: string; reason: string };
  /** What the last round that may download did to the launcher and Skill. */
  shared?: SharedOutcome;
}

/**
 * This process's updates: the launcher it was started by, the
 * registration's off switch, and whether it lives long enough to download.
 */
export function processUpdates(
  env: Record<string, string | undefined>,
  options: { mayDownload: boolean },
): AdapterUpdates {
  return new AdapterUpdates({
    launcher: launcherHandle(),
    auto: env[AUTO_UPDATE_VARIABLE] !== "off",
    mayDownload: options.mayDownload,
    running: AGENT_MCP_VERSION,
  });
}

/** `<launcher> --update`: one full round, its result as JSON. */
export async function updateCommand(
  env: Record<string, string | undefined>,
): Promise<{
  exitCode: number;
  result: AdapterUpdateResult & { runtime: RuntimeUpdate };
}> {
  const updates = processUpdates(env, { mayDownload: true });
  const outcome = await updates.update();
  const result = { ...outcome, runtime: await updates.report() };
  return {
    exitCode: result.code === "UPDATED" || result.code === "UP_TO_DATE" ? 0 : 1,
    result,
  };
}

export type AdapterUpdateResult =
  UpdateResult | { code: "LAUNCHER_ABSENT"; message: string };

/**
 * One process's updates: a background round after initialize, every six
 * hours and when a newer manifest is seen, unless the registration turned
 * them off; an explicit round whenever asked. Without the launcher nothing
 * here can change what the host starts.
 */
export class AdapterUpdates {
  readonly processId = randomUUID();
  private readonly launcher: LauncherHandle | undefined;
  private readonly auto: boolean;
  private readonly mayDownload: boolean;
  private readonly running: string;
  private round: Promise<AdapterUpdateResult> | undefined;
  private lastOffered: string | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: {
    launcher?: LauncherHandle | undefined;
    /** False when the registration sets `AUTO_UPDATE_VARIABLE=off`. */
    auto: boolean;
    /** False for processes that exit after one command: they only check. */
    mayDownload: boolean;
    running: string;
  }) {
    this.launcher = options.launcher;
    this.auto = options.auto;
    this.mayDownload = options.mayDownload;
    this.running = options.running;
  }

  onUpdated?: () => Promise<void>;

  /** The bounded public projection sent to the paired editor. */
  installation(): AgentAdapterInstallation {
    const state = this.launcher ? installationState(this.launcher) : undefined;
    return {
      processId: this.processId,
      auto: this.auto ? "on" : "off",
      ...(state?.installed ? { installed: state.installed.version } : {}),
      ...(state?.failed ? { failed: state.failed.version } : {}),
      ...(state?.next ? { next: state.next.version } : {}),
    };
  }

  /** The one-click update: one full round now, whatever the off switch says. */
  update(
    onManifest?: (manifest: unknown) => void,
  ): Promise<AdapterUpdateResult> {
    return this.run(true, onManifest);
  }

  /** After initialize: one round now, then one every six hours. */
  start(): void {
    if (!this.auto || !this.launcher || this.timer) return;
    void this.run(false);
    this.timer = setInterval(() => void this.run(false), UPDATE_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** A manifest read offered `version`: one background round per version. */
  offered(version: string): void {
    if (!this.auto || !this.launcher || version === this.lastOffered) return;
    this.lastOffered = version;
    void this.run(false);
  }

  async report(
    site?: { latestVersion: string; minimumVersion?: string } | null,
  ): Promise<RuntimeUpdate> {
    const launcher = this.launcher;
    const base: RuntimeUpdate = {
      processId: this.processId,
      ...(site ? { offered: site.latestVersion } : {}),
      ...(site?.minimumVersion ? { minimumVersion: site.minimumVersion } : {}),
      ...(this.round ? { pending: true } : {}),
      auto: this.auto ? "on" : "off",
      launcher: launcher !== undefined,
      running: launcher
        ? { version: launcher.loaded.version, sha256: launcher.loaded.sha256 }
        : { version: this.running },
    };
    if (!launcher) return { ...base, remedy: "install-launcher" };
    const directory = originDirectory(launcher.root, launcher.serverName);
    const { installed, current, failed, next } = installationState(launcher);
    const pending = staged(launcher, current);
    const lastCheck = (
      await recorded<{ lastCheck?: LastCheck }>(join(directory, "update.json"))
    )?.lastCheck;
    const shared = await recorded<SharedOutcome>(
      join(launcher.root, "shared.json"),
    );
    const offered = site?.latestVersion ?? lastCheck?.offered;
    const minimumVersion = site
      ? site.minimumVersion
      : lastCheck?.minimumVersion;
    const needsUpdate =
      offered && (!installed || !releaseAtLeast(installed.version, offered));
    const action = updateRemedy(lastCheck?.code, this.auto);
    const remedy = this.round
      ? "wait"
      : action === "stop"
        ? "stop"
        : needsUpdate
          ? lastCheck?.offered === offered
            ? action
            : updateRemedy(undefined, this.auto)
          : !current || installed?.sha256 !== current.sha256
            ? "reinstall"
            : pending
              ? "new-conversation"
              : "none";
    return {
      ...base,
      ...(offered ? { offered } : {}),
      ...(minimumVersion ? { minimumVersion } : {}),
      remedy,
      ...(current ? { current } : {}),
      origin: launcher.origin,
      ...(installed ? { installed } : {}),
      ...(failed ? { failed } : {}),
      ...(next ? { next } : {}),
      ...(pending ? { staged: pending } : {}),
      ...(lastCheck ? { lastCheck } : {}),
      ...(shared ? { shared } : {}),
      ...(launcher.fallback
        ? {
            lastFallback: {
              from: launcher.fallback.from.version,
              reason: launcher.fallback.reason,
            },
          }
        : {}),
    };
  }

  /** Rounds in one process run one at a time; the lock covers other processes. */
  private run(
    explicit: boolean,
    onManifest?: (manifest: unknown) => void,
  ): Promise<AdapterUpdateResult> {
    const launcher = this.launcher;
    if (!launcher)
      return Promise.resolve({
        code: "LAUNCHER_ABSENT",
        message:
          "This adapter was not started by the Analog Canvas launcher, so it cannot switch versions; install with the manifest's command.",
      });
    const previous = this.round ?? Promise.resolve(undefined);
    const round = previous
      .catch(() => undefined)
      .then(() =>
        updateMcp(launcher, {
          mayDownload: explicit || this.mayDownload,
          ...(onManifest ? { onManifest } : {}),
        }),
      )
      .then(async (outcome) => {
        if (
          explicit ||
          outcome.code === "UPDATED" ||
          outcome.code === "REPAIR_REQUIRED"
        )
          await this.onUpdated?.().catch(() => undefined);
        return outcome;
      });
    this.round = round;
    const done = () => {
      if (this.round === round) this.round = undefined;
    };
    void round.then(done, done);
    return round;
  }
}
