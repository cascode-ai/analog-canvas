import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_MCP_VERSION } from "@icm/agent-adapter";
import {
  originDirectory,
  parseRelease,
  readText,
  type Release,
} from "./install.js";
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

function currentPath(launcher: LauncherHandle) {
  return join(
    originDirectory(launcher.root, launcher.serverName),
    "current.json",
  );
}

/**
 * The origin's `current` when it is not the release running: downloaded, and
 * started by the next launch.
 */
function staged(launcher: LauncherHandle, current: Release | undefined) {
  return current && current.sha256 !== launcher.loaded.sha256
    ? current
    : undefined;
}

/** The staged release's version, read on each claim and resume. */
export function stagedAdapterVersion(): string | undefined {
  const launcher = launcherHandle();
  if (!launcher) return undefined;
  try {
    return staged(
      launcher,
      parseRelease(readFileSync(currentPath(launcher), "utf8")),
    )?.version;
  } catch {
    return undefined;
  }
}

export interface LastCheck {
  at: string;
  code: string;
  offered?: string;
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
): Promise<{ exitCode: number; result: AdapterUpdateResult }> {
  const result = await processUpdates(env, { mayDownload: true }).update();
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

  /** The one-click update: one full round now, whatever the off switch says. */
  update(): Promise<AdapterUpdateResult> {
    return this.run(true);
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

  async report(): Promise<RuntimeUpdate> {
    const launcher = this.launcher;
    const base: RuntimeUpdate = {
      auto: this.auto ? "on" : "off",
      launcher: launcher !== undefined,
      running: launcher
        ? { version: launcher.loaded.version, sha256: launcher.loaded.sha256 }
        : { version: this.running },
    };
    if (!launcher) return base;
    const directory = originDirectory(launcher.root, launcher.serverName);
    const current = parseRelease(await readText(currentPath(launcher)));
    const next = staged(launcher, current);
    const lastCheck = (
      await recorded<{ lastCheck?: LastCheck }>(join(directory, "update.json"))
    )?.lastCheck;
    const shared = await recorded<SharedOutcome>(
      join(launcher.root, "shared.json"),
    );
    return {
      ...base,
      ...(current ? { current } : {}),
      ...(next ? { staged: next } : {}),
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
  private run(explicit: boolean): Promise<AdapterUpdateResult> {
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
        }),
      );
    this.round = round;
    // Background failures stay quiet: the next round tries again.
    if (!explicit) round.catch(() => undefined);
    return round;
  }
}
