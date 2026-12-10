import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { agentMcpServerName } from "@icm/agent-adapter";
import { resolveConfig } from "./operation-session.js";

// What installations from before the launcher (#2813) left behind (#2816):
// registrations the installer reports but never edits, and the
// `<version>-<sha12>-<uuid>` directories only `--prune-legacy` deletes.
const LEGACY_DIRECTORY =
  /^\d+\.\d+\.\d+-[0-9a-f]{12}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CANVAS_NAME = /^analog-canvas(?:-[0-9a-f]{16})?$/u;
const BUNDLE_VERSION =
  /(?:^|[\\/])(\d+\.\d+\.\d+)-[0-9a-f]{12}(?:-[0-9a-f-]{36})?[\\/]/u;

export type Host = "claudeCode" | "codex";

/**
 * Double quotes keep a path with spaces whole in POSIX shells, cmd and
 * PowerShell; a path holding `"` or `$` still needs the user's own quoting.
 */
function shellArgument(value: string): string {
  return /^[\w./:=@%+-]+$/u.test(value) ? value : `"${value}"`;
}

/**
 * A registration's place: Codex's table, Claude Code's user scope, or its
 * local scope for one project, whose commands run in that directory.
 */
interface Target {
  host: Host;
  name: string;
  project?: string;
}

const claudeScope = (target: Target) =>
  target.host === "codex"
    ? []
    : ["--scope", target.project === undefined ? "user" : "local"];

/** The host CLI commands that remove a registration or register a launch. */
export const hostCommands = {
  remove: (target: Target) => [
    ...(target.project === undefined
      ? []
      : [`cd ${shellArgument(target.project)}`]),
    [
      target.host === "codex" ? "codex" : "claude",
      "mcp",
      "remove",
      target.name,
      ...claudeScope(target),
    ].join(" "),
  ],
  add: (
    target: Target,
    launch: { command: string; args: string[]; env: Record<string, string> },
  ) =>
    [
      target.host === "codex" ? "codex" : "claude",
      "mcp",
      "add",
      target.name,
      ...claudeScope(target),
      ...Object.entries(launch.env).flatMap(([key, value]) => [
        "--env",
        `${key}=${value}`,
      ]),
      "--",
      launch.command,
      ...launch.args,
    ]
      .map(shellArgument)
      .join(" "),
};

interface Registration extends Target {
  args: string[];
  origin?: string;
}

export interface LegacyRegistration {
  host: Host;
  name: string;
  project?: string;
  kind: "legacy-name" | "other-origin" | "not-launcher";
  origin: string;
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

type ClaudeServers = Record<
  string,
  { args?: unknown; env?: Record<string, unknown> } | null
>;

/** User-scope servers, then each project's local-scope servers. */
function claudeCodeRegistrations(text: string): Registration[] {
  let config: {
    mcpServers?: ClaudeServers;
    projects?: Record<string, { mcpServers?: ClaudeServers } | null>;
  };
  try {
    config = JSON.parse(text) as typeof config;
  } catch {
    return [];
  }
  const read = (servers: ClaudeServers | undefined, project?: string) =>
    Object.entries(servers ?? {}).map(([name, entry]): Registration => ({
      host: "claudeCode",
      name,
      ...(project === undefined ? {} : { project }),
      args: Array.isArray(entry?.args)
        ? entry.args.filter((arg): arg is string => typeof arg === "string")
        : [],
      ...(typeof entry?.env?.ANALOG_CANVAS_API_URL === "string"
        ? { origin: entry.env.ANALOG_CANVAS_API_URL }
        : {}),
    }));
  return [
    ...read(config?.mcpServers),
    ...Object.entries(config?.projects ?? {}).flatMap(([project, entry]) =>
      read(entry?.mcpServers, project),
    ),
  ];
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
    // In the env table, an inline `env = {…}` or a dotted `env.` key.
    const url =
      /(?:^|[\s{,.])["']?ANALOG_CANVAS_API_URL["']?\s*=\s*(.*)$/u.exec(line);
    if (url && (env || /^\s*env\s*[=.]/u.test(line))) {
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
 * origin's registrations changed. Host configurations are only read, and
 * only Codex's and Claude Code's (`hostsRead`): a directory only another
 * host's registration runs counts as unreferenced. With `prune`, deletes
 * legacy directories whose name neither configuration mentions and lists
 * them; an unreadable configuration deletes nothing.
 */
export async function legacyInstallation(options: {
  root: string;
  origin: string;
  /** This origin's launcher launch, which `not-launcher` entries move to. */
  launch: { command: string; args: string[]; env: Record<string, string> };
  configs: Record<Host, HostConfigText>;
  prune: boolean;
}) {
  const { root, origin, configs, launch } = options;
  const serverName = agentMcpServerName(origin);
  // Without the variable an adapter binds to the default site.
  const defaultOrigin = resolveConfig({}).apiBaseUrl;
  const originOf = (value = defaultOrigin) => {
    try {
      return new URL(value).origin;
    } catch {
      return value;
    }
  };
  // A name other than the origin's server name is legacy, like the
  // single-site `analog-canvas` every early installation used.
  const kindOf = (
    entry: Registration,
    entryOrigin: string,
    launcher: boolean,
  ) => {
    if (entry.name === "analog-canvas") return "legacy-name";
    if (entryOrigin !== origin) return "other-origin";
    if (entry.name !== serverName) return "legacy-name";
    return launcher ? undefined : "not-launcher";
  };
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
    const entryOrigin = originOf(entry.origin);
    // Arguments after the launcher or adapter script, such as `--local`,
    // pass through to the version it loads and survive migration.
    const script = entry.args.findLastIndex(
      (arg) =>
        samePath(arg, launch.args.at(-1)!) ||
        /analog-canvas-mcp\.mjs$/u.test(arg),
    );
    const launcher =
      script >= 0 && samePath(entry.args[script]!, launch.args.at(-1)!);
    const kind = kindOf(entry, entryOrigin, launcher);
    if (!kind) continue;
    const version = launcher
      ? await currentVersion(root, entryOrigin)
      : entry.args.map((arg) => BUNDLE_VERSION.exec(arg)?.[1]).find(Boolean);
    registrations.push({
      host: entry.host,
      name: entry.name,
      ...(entry.project === undefined ? {} : { project: entry.project }),
      kind,
      origin: entryOrigin,
      ...(version ? { version } : {}),
      launcher,
      commands: [
        ...hostCommands.remove(entry),
        ...(kind === "not-launcher"
          ? [
              hostCommands.add(
                { ...entry, name: serverName },
                {
                  ...launch,
                  args: [...launch.args, ...entry.args.slice(script + 1)],
                },
              ),
            ]
          : []),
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
  const hostsRead = (Object.keys(configs) as Host[]).sort();
  if (!options.prune) return { hostsRead, registrations, directories };

  const pruned = {
    count: 0,
    bytes: 0,
    deleted: [] as string[],
    failed: [] as string[],
  };
  if (Object.values(configs).some((text) => text === null))
    return {
      hostsRead,
      registrations,
      directories,
      pruned: { ...pruned, skipped: "HOST_CONFIG_UNREADABLE" as const },
    };
  for (const name of names.filter((name) => !mentioned(name))) {
    try {
      await rm(join(root, name), { recursive: true });
      pruned.count++;
      pruned.bytes += sizes.get(name)!;
      pruned.deleted.push(join(root, name));
    } catch {
      pruned.failed.push(join(root, name));
    }
  }
  return { hostsRead, registrations, directories, pruned };
}
