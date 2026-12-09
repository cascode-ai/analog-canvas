import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { agentMcpServerName } from "@icm/agent-adapter";

// What installations from before the launcher (#2813) left behind (#2816):
// registrations the installer reports but never edits, and the
// `<version>-<sha12>-<uuid>` directories only `--prune-legacy` deletes.
const LEGACY_DIRECTORY =
  /^\d+\.\d+\.\d+-[0-9a-f]{12}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CANVAS_NAME = /^analog-canvas(?:-[0-9a-f]{16})?$/u;
const BUNDLE_VERSION =
  /(?:^|[\\/])(\d+\.\d+\.\d+)-[0-9a-f]{12}(?:-[0-9a-f-]{36})?[\\/]/u;

type Host = "claudeCode" | "codex";

interface Registration {
  host: Host;
  name: string;
  args: string[];
  origin?: string;
}

export interface LegacyRegistration {
  host: Host;
  name: string;
  kind: "legacy-name" | "other-origin" | "not-launcher";
  origin?: string;
  version?: string;
  launcher: boolean;
  commands: string[];
}

/** One host configuration's text: absent, unreadable, or its contents. */
export type HostConfigText = string | undefined | null;

export async function readHostConfig(path: string): Promise<HostConfigText> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? undefined
      : null;
  }
}

function claudeCodeRegistrations(text: string): Registration[] {
  let servers: Record<
    string,
    { args?: unknown; env?: Record<string, unknown> }
  > = {};
  try {
    servers =
      (JSON.parse(text) as { mcpServers?: typeof servers }).mcpServers ?? {};
  } catch {
    return [];
  }
  return Object.entries(servers).map(([name, entry]) => ({
    host: "claudeCode",
    name,
    args: Array.isArray(entry?.args)
      ? entry.args.filter((arg): arg is string => typeof arg === "string")
      : [],
    ...(typeof entry?.env?.ANALOG_CANVAS_API_URL === "string"
      ? { origin: entry.env.ANALOG_CANVAS_API_URL }
      : {}),
  }));
}

/** TOML basic and literal strings, the forms Codex and the installer write. */
function tomlStrings(value: string): string[] {
  return [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/gu)].map(
    ([, basic, literal]) => {
      if (literal !== undefined) return literal;
      try {
        return JSON.parse(`"${basic}"`) as string;
      } catch {
        return basic!;
      }
    },
  );
}

/** Reads `[mcp_servers.<name>]` tables and their env, never more. */
function codexRegistrations(text: string): Registration[] {
  const found = new Map<string, { args: string[]; origin?: string }>();
  let current: { args: string[]; origin?: string } | undefined;
  let env = false;
  let pendingArgs: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    if (pendingArgs !== undefined) {
      pendingArgs += line;
      if (!line.includes("]")) continue;
      current!.args = tomlStrings(pendingArgs);
      pendingArgs = undefined;
      continue;
    }
    const header =
      /^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([\w-]+))\s*(\.\s*env\s*)?\]/u.exec(
        line,
      );
    if (header) {
      const name = header[1] ?? header[2] ?? header[3]!;
      current = found.get(name) ?? { args: [] };
      found.set(name, current);
      env = Boolean(header[4]);
      continue;
    }
    if (/^\s*\[/u.test(line)) {
      current = undefined;
      continue;
    }
    if (!current) continue;
    const url =
      /^\s*(?:env\s*=\s*\{.*)?\bANALOG_CANVAS_API_URL\s*=\s*(.*)$/u.exec(line);
    if (url && (env || /^\s*env\s*=/u.test(line))) {
      const [value] = tomlStrings(url[1]!);
      if (value !== undefined) current.origin = value;
    } else if (!env && /^\s*args\s*=/u.test(line)) {
      const value = line.slice(line.indexOf("=") + 1);
      if (value.includes("[") && !value.includes("]")) pendingArgs = value;
      else current.args = tomlStrings(value);
    }
  }
  return [...found].map(([name, entry]) => ({
    host: "codex",
    name,
    ...entry,
  }));
}

async function directorySize(path: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(path, {
    recursive: true,
    withFileTypes: true,
  }))
    if (entry.isFile())
      bytes += (await stat(join(entry.parentPath, entry.name))).size;
  return bytes;
}

async function currentVersion(root: string, origin: string) {
  try {
    const pointer = JSON.parse(
      await readFile(
        join(root, "origins", agentMcpServerName(origin), "current.json"),
        "utf8",
      ),
    ) as { version?: unknown };
    return typeof pointer.version === "string" ? pointer.version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reports what an installation from before the launcher left, after this
 * origin's registrations changed. Host configurations are only read. With
 * `prune`, deletes legacy directories whose name neither configuration
 * mentions; an unreadable configuration deletes nothing.
 */
export async function legacyInstallation(options: {
  root: string;
  origin: string;
  launcherPath: string;
  /** Commands that register this origin's launcher in each host. */
  migrate: Record<Host, string[]>;
  configs: Record<Host, HostConfigText>;
  prune: boolean;
}) {
  const { root, origin, configs } = options;
  const serverName = agentMcpServerName(origin);
  const samePath = (a: string, b: string) =>
    process.platform === "win32"
      ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
      : resolve(a) === resolve(b);
  const registrations: LegacyRegistration[] = [];
  for (const entry of [
    ...(configs.claudeCode ? claudeCodeRegistrations(configs.claudeCode) : []),
    ...(configs.codex ? codexRegistrations(configs.codex) : []),
  ]) {
    if (!CANVAS_NAME.test(entry.name) && entry.origin === undefined) continue;
    const launcher = samePath(entry.args.at(-1) ?? "", options.launcherPath);
    // A name other than the origin's server name is legacy, like the
    // single-site `analog-canvas` every early installation used.
    const kind =
      entry.name === "analog-canvas"
        ? "legacy-name"
        : entry.origin !== origin
          ? "other-origin"
          : entry.name !== serverName
            ? "legacy-name"
            : launcher
              ? undefined
              : "not-launcher";
    if (!kind) continue;
    const version = launcher
      ? entry.origin && (await currentVersion(root, entry.origin))
      : entry.args.map((arg) => BUNDLE_VERSION.exec(arg)?.[1]).find(Boolean);
    registrations.push({
      host: entry.host,
      name: entry.name,
      kind,
      ...(entry.origin ? { origin: entry.origin } : {}),
      ...(version ? { version } : {}),
      launcher,
      commands:
        kind === "not-launcher"
          ? options.migrate[entry.host]
          : [
              entry.host === "codex"
                ? `codex mcp remove ${entry.name}`
                : `claude mcp remove ${entry.name} --scope user`,
            ],
    });
  }

  let names: string[] = [];
  try {
    names = (await readdir(root, { withFileTypes: true }))
      .filter(
        (entry) => entry.isDirectory() && LEGACY_DIRECTORY.test(entry.name),
      )
      .map((entry) => entry.name)
      .sort();
  } catch {
    // No installation directory yet: nothing to report.
  }
  // A directory counts as referenced when its unique name appears anywhere in
  // a configuration, whatever scope or quoting holds it.
  const mentioned = (name: string) =>
    Object.values(configs).some((text) => text?.includes(name));
  const sizes = new Map<string, number>();
  for (const name of names)
    sizes.set(name, await directorySize(join(root, name)).catch(() => 0));
  const directories = {
    count: names.length,
    bytes: [...sizes.values()].reduce((sum, size) => sum + size, 0),
    referenced: names.filter(mentioned).map((name) => join(root, name)),
  };
  if (!options.prune) return { registrations, directories };

  const pruned = { count: 0, bytes: 0, failed: [] as string[] };
  if (Object.values(configs).some((text) => text === null))
    return {
      registrations,
      directories,
      pruned: { ...pruned, skipped: "HOST_CONFIG_UNREADABLE" as const },
    };
  for (const name of names.filter((name) => !mentioned(name))) {
    try {
      await rm(join(root, name), { recursive: true });
      pruned.count++;
      pruned.bytes += sizes.get(name)!;
    } catch {
      pruned.failed.push(join(root, name));
    }
  }
  return { registrations, directories, pruned };
}
