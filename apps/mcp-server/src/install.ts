import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { AGENT_REVIEW_SKILL, agentMcpServerName } from "@icm/agent-adapter";
import { installReviewSkill } from "./install-skill.js";
import { codexMcpConfig } from "./installation-config.js";
import {
  legacyInstallation,
  readHostConfig,
  type HostConfigText,
} from "./installation-legacy.js";
import { probeInstalledMcp } from "./installation-probe.js";
import {
  InstallationFailure,
  installationFailureAt,
  installationSystemCode,
  type InstallationStage,
} from "./installation-diagnostics.js";

/**
 * Lists or extracts the verified archive from standard input. Given a path,
 * Git for Windows' tar, when it comes first on PATH, reads `C:\…` as a
 * remote host.
 */
function fromArchive(bytes: Uint8Array, args: string[], maxBuffer: number) {
  const [mode, ...members] = args;
  return execFileSync("tar", [`${mode}zf`, "-", ...members], {
    input: bytes,
    maxBuffer,
    timeout: 30_000,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export function installationOrigin(value: string): string {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ))
  )
    throw Error(
      "Use an exact HTTPS server origin (HTTP is allowed only for loopback)",
    );
  return url.origin;
}

export function installationDeclaration(value: unknown, origin: string) {
  const m = value as {
    format?: string;
    version?: string;
    requirements?: { node?: string };
    distribution?: { downloadUrl?: string; sha256?: string };
  };
  if (
    !m ||
    m.format !== "analog-canvas-mcp-bootstrap-v1" ||
    !/^\d+\.\d+\.\d+$/u.test(m.version ?? "") ||
    m.requirements?.node !== ">=24.0.0"
  )
    throw new InstallationFailure(
      "manifest",
      "MANIFEST_INVALID",
      "Unsupported MCP manifest or runtime requirement",
      "stop",
    );
  const version = m.version!;
  const asset = `analog-canvas-mcp-server-${version}.tgz`;
  const githubUrl = `https://github.com/cascode-ai/analog-canvas/releases/download/mcp-v${version}/${asset}`;
  const localUrl = `${origin}/downloads/mcp/${asset}`;
  const url = m.distribution?.downloadUrl;
  const sha256 = m.distribution?.sha256 ?? "";
  if (
    (url !== githubUrl && url !== localUrl) ||
    !/^[a-f0-9]{64}$/u.test(sha256)
  )
    throw new InstallationFailure(
      "manifest",
      "MANIFEST_INVALID",
      "Invalid pinned MCP distribution",
      "stop",
    );
  return { version, url, sha256, sameOrigin: url === localUrl };
}

export function verifyInstallationBytes(bytes: Uint8Array, sha256: string) {
  if (createHash("sha256").update(bytes).digest("hex") !== sha256)
    throw new InstallationFailure(
      "integrity",
      "PACKAGE_INTEGRITY_FAILED",
      "MCP package integrity check failed; configuration unchanged",
      "stop",
    );
}

/**
 * The Node a host launches: the one running the installer, but through
 * Homebrew's per-formula `opt` link when it runs from a versioned Cellar
 * directory, which the next `brew upgrade` removes. The link follows the
 * formula's upgrades; any other path is kept as it is.
 */
export function stableNodeExecutable(execPath: string): string {
  const cellar =
    /^(?<prefix>.+)\/Cellar\/(?<formula>[^/]+)\/[^/]+\/bin\/node$/u.exec(
      execPath,
    )?.groups;
  if (!cellar) return execPath;
  const linked = join(cellar.prefix!, "opt", cellar.formula!, "bin", "node");
  try {
    return realpathSync(linked) === realpathSync(execPath) ? linked : execPath;
  } catch {
    return execPath;
  }
}

/**
 * Double quotes keep a path with spaces whole in POSIX shells, cmd and
 * PowerShell; a path holding `"` or `$` still needs the user's own quoting.
 */
function shellArgument(value: string): string {
  return /^[\w./:=@%+-]+$/u.test(value) ? value : `"${value}"`;
}

const PACKAGE_LIMIT = 24_000_000;

async function readBytes(
  stream: AsyncIterable<Uint8Array>,
  limit: number,
  stage: "manifest" | "download",
) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit)
      throw new InstallationFailure(
        stage,
        "DOWNLOAD_TOO_LARGE",
        "MCP download exceeds installation limit",
        "stop",
      );
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function download(
  url: string,
  limit: number,
  stage: "manifest" | "download",
  redirect: RequestRedirect,
) {
  for (let attempt = 0; ; attempt++) {
    let status: number | undefined;
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(30_000),
        cache: "no-store",
        redirect,
      });
      status = response.status;
      if (redirect === "manual" && status >= 300 && status < 400) {
        await response.body?.cancel();
        throw new InstallationFailure(
          stage,
          "UNEXPECTED_REDIRECT",
          "MCP download must stay on the editor origin",
          "stop",
          { httpStatus: status },
        );
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw Error("HTTP failure");
      }
      return await readBytes(response.body, limit, stage);
    } catch (error) {
      if (error instanceof InstallationFailure) throw error;
      const systemCode = installationSystemCode(error);
      const transient =
        status === undefined
          ? systemCode === undefined ||
            [
              "ENOTFOUND",
              "EAI_AGAIN",
              "ECONNRESET",
              "ECONNREFUSED",
              "ETIMEDOUT",
              "ENETUNREACH",
              "EHOSTUNREACH",
              "UND_ERR_CONNECT_TIMEOUT",
              "UND_ERR_SOCKET",
            ].includes(systemCode)
          : status === 429 || status >= 500 || status === 200;
      if (attempt === 0 && transient) continue;
      throw new InstallationFailure(
        stage,
        stage === "manifest"
          ? "MANIFEST_FETCH_FAILED"
          : "PACKAGE_DOWNLOAD_FAILED",
        `MCP ${stage} failed; the Editor HTTP Kit may still be reachable`,
        "use-http-kit",
        {
          ...(status === undefined ? {} : { httpStatus: status }),
          ...(systemCode ? { systemCode } : {}),
        },
      );
    }
  }
}

// One installation (#2813): a launcher every registration runs, a store of
// bundles named `<version>-<sha12>`, and each origin's `current`/`previous`
// pointers under its server name, which the launcher follows.
const LAUNCHER_FILE = "analog-canvas-launcher.mjs";

interface Release {
  version: string;
  sha256: string;
}

function launcherRevision(text: string): number {
  return Number(/\bLAUNCHER_REVISION = (\d+);/u.exec(text)?.[1] ?? -1);
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Replaces a file in one step, so a reader sees the old or the new whole. */
async function replaceFile(path: string, content: string) {
  const temporary = `${path}.${randomUUID()}`;
  await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}

function parseRelease(text: string | undefined): Release | undefined {
  try {
    const value = JSON.parse(text ?? "") as Partial<Release>;
    return /^\d+\.\d+\.\d+$/u.test(value.version ?? "") &&
      /^[a-f0-9]{64}$/u.test(value.sha256 ?? "")
      ? { version: value.version!, sha256: value.sha256! }
      : undefined;
  } catch {
    return undefined;
  }
}

async function bundleComplete(directory: string, sha256: string) {
  try {
    const [archive] = await Promise.all([
      readFile(join(directory, "package.tgz")),
      stat(join(directory, "analog-canvas-mcp.mjs")),
      stat(join(directory, LAUNCHER_FILE)),
    ]);
    return createHash("sha256").update(archive).digest("hex") === sha256;
  } catch {
    return false;
  }
}

/**
 * The verified archive's files under the store, extracted once per archive.
 * A staging directory renamed into place leaves no half-made bundle.
 */
async function storeBundle(root: string, release: Release, bytes: Buffer) {
  const store = join(root, "store");
  const directory = join(
    store,
    `${release.version}-${release.sha256.slice(0, 12)}`,
  );
  if (await bundleComplete(directory, release.sha256))
    return { directory, reused: true };
  const staging = join(store, `.staging-${randomUUID()}`);
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    const extract = async (member: string, file: string, limit: number) =>
      writeFile(
        join(staging, file),
        fromArchive(bytes, ["-xO", `package/bin/${member}`], limit),
        { mode: 0o600, flag: "wx" },
      );
    // The verified package stays beside the bundle it came from.
    await writeFile(join(staging, "package.tgz"), bytes, {
      mode: 0o600,
      flag: "wx",
    });
    await extract("analog-canvas-mcp.mjs", "analog-canvas-mcp.mjs", 16_000_000);
    await extract(LAUNCHER_FILE, LAUNCHER_FILE, 1_000_000);
    // Local mode (#1498) loads the headless workspace from beside the
    // adapter; a package that ships one installs it there too.
    const headlessEntry = "package/bin/analog-canvas-headless.mjs";
    const entries = fromArchive(bytes, ["-t"], 4_000_000)
      .toString("utf8")
      .split(/\r?\n/u);
    if (entries.includes(headlessEntry))
      await extract(
        "analog-canvas-headless.mjs",
        "analog-canvas-headless.mjs",
        24_000_000,
      );
    // A directory left without its files is replaced.
    await rm(directory, { recursive: true, force: true });
    try {
      await rename(staging, directory);
    } catch (error) {
      // Another installation placed the same bundle first.
      if (!(await bundleComplete(directory, release.sha256))) throw error;
      await rm(staging, { recursive: true, force: true });
      return { directory, reused: true };
    }
    return { directory, reused: false };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Puts the bundle's launcher in place unless the installed one is newer, and
 * returns how to restore what was there.
 */
async function installLauncher(root: string, bundle: string) {
  const path = join(root, "launcher.mjs");
  const offered = await readFile(join(bundle, LAUNCHER_FILE), "utf8");
  const existing = await readText(path);
  if (
    existing !== undefined &&
    (existing === offered ||
      launcherRevision(offered) < launcherRevision(existing))
  )
    return {
      path,
      revision: launcherRevision(existing),
      replaced: false,
      restore: async () => undefined,
    };
  await replaceFile(path, offered);
  return {
    path,
    revision: launcherRevision(offered),
    replaced: true,
    restore: () =>
      existing === undefined
        ? rm(path, { force: true })
        : replaceFile(path, existing),
  };
}

/**
 * Makes `release` this origin's current version; the one it replaces becomes
 * the previous. An explicit installation that passed its probe also clears
 * that version's earlier load failure.
 */
async function setCurrentRelease(
  root: string,
  serverName: string,
  release: Release,
) {
  const directory = join(root, "origins", serverName);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const files = ["current.json", "previous.json", "failed.json"] as const;
  const before = new Map<string, string | undefined>();
  for (const file of files)
    before.set(file, await readText(join(directory, file)));
  const restore = async () => {
    for (const [file, text] of before)
      if (text === undefined) await rm(join(directory, file), { force: true });
      else await replaceFile(join(directory, file), text);
  };
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const current = parseRelease(before.get("current.json"));
  let previous = parseRelease(before.get("previous.json"));
  try {
    if (current?.sha256 !== release.sha256) {
      if (current) {
        await replaceFile(join(directory, "previous.json"), json(current));
        previous = current;
      }
      await replaceFile(
        join(directory, "current.json"),
        json({ version: release.version, sha256: release.sha256 }),
      );
    }
    let failed: unknown[] = [];
    try {
      failed = JSON.parse(before.get("failed.json") ?? "[]") as unknown[];
    } catch {
      // An unreadable record is rewritten below only if it names this release.
    }
    const kept = Array.isArray(failed)
      ? failed.filter(
          (entry) => (entry as Partial<Release>)?.sha256 !== release.sha256,
        )
      : [];
    if (Array.isArray(failed) && kept.length !== failed.length)
      await replaceFile(join(directory, "failed.json"), json(kept));
  } catch (error) {
    await restore();
    throw error;
  }
  return {
    current: { version: release.version, sha256: release.sha256 },
    ...(previous ? { previous } : {}),
    restore,
  };
}

/** How Claude Code's user configuration registers this origin. */
function claudeCodeRegistration(
  text: HostConfigText,
  serverName: string,
  launch: { command: string; args: string[]; env: Record<string, string> },
): "missing" | "current" | "replace" | "unknown" {
  if (text === null) return "unknown";
  if (text === undefined) return "missing";
  let entry:
    | { command?: unknown; args?: unknown; env?: Record<string, unknown> }
    | undefined;
  try {
    entry = (JSON.parse(text) as { mcpServers?: Record<string, typeof entry> })
      .mcpServers?.[serverName];
  } catch {
    return "unknown";
  }
  if (!entry) return "missing";
  return entry.command === launch.command &&
    JSON.stringify(entry.args ?? []) === JSON.stringify(launch.args) &&
    entry.env?.ANALOG_CANVAS_API_URL === launch.env.ANALOG_CANVAS_API_URL
    ? "current"
    : "replace";
}

/** Network is used only here. Steady-state launch is absolute Node + the shared launcher. */
export async function installMcp(
  args: string[],
  locations: {
    home?: string;
    codex?: string;
    claude?: string;
    execPath?: string;
  } = {},
) {
  let stage: InstallationStage = "arguments";
  try {
    if (Number(process.versions.node.split(".")[0]) < 24)
      throw new InstallationFailure(
        "runtime",
        "NODE_VERSION_UNSUPPORTED",
        "Node.js 24 or newer is required",
        "use-http-kit",
        { actual: process.versions.node, required: ">=24.0.0" },
      );
    const options = new Map<string, string>();
    // A flag without a value may stand anywhere, even before the `--archive`
    // the regional bootstrap appends.
    const pruneLegacy = args.includes("--prune-legacy");
    const valued = args.filter((arg) => arg !== "--prune-legacy");
    if (valued.length !== args.length - Number(pruneLegacy))
      throw Error("Pass --prune-legacy once");
    for (let i = 0; i < valued.length; i += 2) {
      const key = valued[i];
      const value = valued[i + 1];
      if (
        !key ||
        !["--origin", "--host", "--archive", "--skill"].includes(key) ||
        !value ||
        options.has(key)
      )
        throw Error(
          "Usage: --install --origin <server origin> --host codex|config",
        );
      options.set(key, value);
    }
    const origin = installationOrigin(options.get("--origin") ?? "");
    const serverName = agentMcpServerName(origin);
    const host = options.get("--host") ?? "config";
    if (host !== "codex" && host !== "config")
      throw Error("Supported installation hosts: codex, config");
    // Codex loads it from ~/.agents/skills, Claude Code (config) from ~/.claude/skills.
    const skillOption = options.get("--skill");
    if (skillOption && skillOption !== AGENT_REVIEW_SKILL.name)
      throw Error(`Use --skill ${AGENT_REVIEW_SKILL.name}`);
    stage = "manifest";
    const declaration = installationDeclaration(
      JSON.parse(
        (
          await download(
            `${origin}/api/agent/mcp-manifest.json`,
            128_000,
            "manifest",
            "manual",
          )
        ).toString("utf8"),
      ),
      origin,
    );
    const localArchive = options.get("--archive");
    if (localArchive && !declaration.sameOrigin)
      throw new InstallationFailure(
        "manifest",
        "MANIFEST_INVALID",
        "The regional MCP manifest no longer serves this archive",
        "stop",
      );
    stage = "download";
    // The regional launcher passes the same file it verified before loading
    // this code. The current manifest must still agree with those bytes.
    const bytes = localArchive
      ? await readBytes(
          createReadStream(localArchive),
          PACKAGE_LIMIT,
          "download",
        )
      : await download(
          declaration.url,
          PACKAGE_LIMIT,
          "download",
          declaration.sameOrigin ? "manual" : "follow",
        );
    verifyInstallationBytes(bytes, declaration.sha256);
    stage = "extract";
    const home = locations.home ?? homedir();
    const root = join(home, ".analog-canvas", "mcp");
    const bundle = await storeBundle(root, declaration, bytes);
    const skillFiles = skillOption
      ? Object.fromEntries(
          AGENT_REVIEW_SKILL.files.map((file) => [
            file,
            fromArchive(
              bytes,
              ["-xO", `package/skills/${AGENT_REVIEW_SKILL.name}/${file}`],
              64_000,
            ),
          ]),
        )
      : undefined;
    const node = stableNodeExecutable(locations.execPath ?? process.execPath);
    stage = "local-probe";
    let readiness: Awaited<ReturnType<typeof probeInstalledMcp>>;
    try {
      readiness = await probeInstalledMcp(
        node,
        join(bundle.directory, "analog-canvas-mcp.mjs"),
        declaration.version,
      );
    } catch (error) {
      // A bundle that fails its probe does not stay in the store.
      if (!bundle.reused)
        await rm(bundle.directory, { recursive: true, force: true });
      throw error;
    }
    // Hosts run the shared launcher; probing it with this origin proves it
    // now starts this version. A failure puts the previous launch back.
    stage = "launcher";
    let launcher: Awaited<ReturnType<typeof installLauncher>> | undefined;
    let pointer: Awaited<ReturnType<typeof setCurrentRelease>> | undefined;
    try {
      launcher = await installLauncher(root, bundle.directory);
      pointer = await setCurrentRelease(root, serverName, declaration);
      await probeInstalledMcp(
        node,
        launcher.path,
        declaration.version,
        origin,
      ).catch((error: unknown) => {
        throw new InstallationFailure(
          "launcher",
          "LAUNCHER_PROBE_FAILED",
          "The MCP launcher did not start the installed version; the previous launch is unchanged",
          "use-http-kit",
          error instanceof InstallationFailure ? { probeCode: error.code } : {},
        );
      });
    } catch (error) {
      await pointer?.restore().catch(() => undefined);
      await launcher?.restore().catch(() => undefined);
      throw error;
    }
    const launch = {
      command: node,
      args: [launcher.path],
      env: { ANALOG_CANVAS_API_URL: origin },
    };
    const codexConfig = join(
      locations.codex ??
        (process.env.CODEX_HOME
          ? resolve(process.env.CODEX_HOME)
          : join(homedir(), ".codex")),
      "config.toml",
    );
    let configPath: string | undefined;
    let backupPath: string | undefined;
    stage = "host-config";
    if (host === "codex") {
      configPath = codexConfig;
      let previous: string | undefined;
      try {
        previous = await readFile(configPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const next = codexMcpConfig(previous ?? "", serverName, launch);
      // A registration already on the launcher needs no edit to switch versions.
      if (next !== previous) {
        await mkdir(resolve(configPath, ".."), { recursive: true });
        if (previous !== undefined) {
          backupPath = `${configPath}.mcp-backup-${randomUUID()}`;
          await writeFile(backupPath, previous, { mode: 0o600, flag: "wx" });
        }
        const temporary = `${configPath}.mcp-${randomUUID()}`;
        await writeFile(temporary, next, { mode: 0o600, flag: "wx" });
        // Do not overwrite a concurrent host/user configuration edit.
        let current: string | undefined;
        try {
          current = await readFile(configPath, "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (current !== previous)
          throw new InstallationFailure(
            "host-config",
            "HOST_CONFIG_CHANGED",
            "Host configuration changed during installation; configuration not replaced",
            "stop",
          );
        await rename(temporary, configPath);
      }
    }
    // Claude Code owns its configuration: read it, register through its CLI.
    const configs = {
      claudeCode: await readHostConfig(
        locations.claude ??
          join(
            process.env.CLAUDE_CONFIG_DIR
              ? resolve(process.env.CLAUDE_CONFIG_DIR)
              : home,
            ".claude.json",
          ),
      ),
      codex: await readHostConfig(codexConfig),
    };
    const registration = claudeCodeRegistration(
      configs.claudeCode,
      serverName,
      launch,
    );
    const addCommand = (cli: "claude" | "codex") =>
      [
        cli,
        "mcp",
        "add",
        serverName,
        ...(cli === "claude" ? ["--scope", "user"] : []),
        "--env",
        `ANALOG_CANVAS_API_URL=${origin}`,
        "--",
        launch.command,
        ...launch.args,
      ]
        .map(shellArgument)
        .join(" ");
    const add = addCommand("claude");
    const remove = `claude mcp remove ${serverName} --scope user`;
    const claudeCodeCommands =
      registration === "current"
        ? []
        : registration === "replace"
          ? [remove, add]
          : [add];
    const legacy = await legacyInstallation({
      root,
      origin,
      launcherPath: launcher.path,
      migrate: {
        claudeCode: claudeCodeCommands,
        codex: [`codex mcp remove ${serverName}`, addCommand("codex")],
      },
      configs,
      prune: pruneLegacy,
    });
    stage = "skill-config";
    const skill = skillFiles
      ? await installReviewSkill(home, host, skillFiles)
      : undefined;
    return {
      installed: true,
      hostLoaded: false,
      stage: "host-loading" as const,
      nextAction: "verify-host-tools" as const,
      origin,
      serverName,
      ...readiness,
      bundle: { path: bundle.directory, reused: bundle.reused },
      launcher: {
        path: launcher.path,
        revision: launcher.revision,
        replaced: launcher.replaced,
      },
      pointer: {
        current: pointer.current,
        ...(pointer.previous ? { previous: pointer.previous } : {}),
      },
      configPath,
      backupPath,
      ...(skill ? { skill } : {}),
      launch,
      hosts: {
        claudeCode: {
          registration,
          // Run in order; none when this origin already runs the launcher.
          commands: claudeCodeCommands,
        },
      },
      legacy,
      message:
        "Local MCP initialize/tools/list passed directly and through the launcher; host loading is unverified. Registrations that run the launcher start this version at their next launch. For Claude Code, run hosts.claudeCode.commands in order (none when it is already registered). Verify callable tools in this conversation. If a reload is needed, preserve this installation and use the raw HTTP Kit only when the connection request authorizes fallback. Pair and read the Editor circuit before reporting connection success. legacy lists registrations from older installations and other sites with the commands that remove or migrate them, and pre-launcher directories; nothing there was changed, and rerunning with --prune-legacy deletes the directories no Codex or Claude Code configuration references.",
    };
  } catch (error) {
    throw installationFailureAt(stage, error);
  }
}
