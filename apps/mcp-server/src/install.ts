import { lockInstallation, processExited } from "./installation-lock.js";
import {
  bundleName,
  failedReleases,
  installationState,
  originDirectory,
  parseRelease,
  type Release,
} from "./installation-state.js";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, realpathSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  writeFile,
  rename,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  AGENT_REVIEW_SKILL,
  agentMcpServerName,
  releaseAtLeast,
} from "@icm/agent-adapter";
import { installReviewSkill } from "./install-skill.js";
import { AUTO_UPDATE_VARIABLE, codexMcpConfig } from "./installation-config.js";
import {
  hostCommands,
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

/**
 * The release a manifest declares: its version, an archive pinned on GitHub
 * or on this origin and its Node requirement; or which part is
 * unusable. The installer and the updater (#2814) read manifests through it.
 */
export function manifestRelease(
  value: unknown,
  origin: string,
):
  | {
      version: string;
      url: string;
      sha256: string;
      sameOrigin: boolean;
      node: string;
      minimumVersion?: string;
    }
  | { unusable: "manifest" | "distribution" } {
  const m = value as {
    format?: string;
    version?: string;
    minimumVersion?: string;
    requirements?: { node?: string };
    distribution?: { downloadUrl?: string; sha256?: string };
  } | null;
  if (
    !m ||
    m.format !== "analog-canvas-mcp-bootstrap-v1" ||
    typeof m.version !== "string" ||
    !/^\d+\.\d+\.\d+$/u.test(m.version) ||
    (m.minimumVersion !== undefined &&
      (typeof m.minimumVersion !== "string" ||
        !/^\d+\.\d+\.\d+$/u.test(m.minimumVersion) ||
        !releaseAtLeast(m.version, m.minimumVersion))) ||
    typeof m.requirements?.node !== "string"
  )
    return { unusable: "manifest" };
  const version = m.version;
  const asset = `analog-canvas-mcp-server-${version}.tgz`;
  const githubUrl = `https://github.com/cascode-ai/analog-canvas/releases/download/mcp-v${version}/${asset}`;
  const localUrl = `${origin}/downloads/mcp/${asset}`;
  const url = m.distribution?.downloadUrl ?? "";
  const sha256 = m.distribution?.sha256 ?? "";
  if (
    (url !== githubUrl && url !== localUrl) ||
    !/^[a-f0-9]{64}$/u.test(sha256)
  )
    return { unusable: "distribution" };
  return {
    version,
    url,
    sha256,
    sameOrigin: url === localUrl,
    node: m.requirements.node,
    ...(m.minimumVersion ? { minimumVersion: m.minimumVersion } : {}),
  };
}

export function installationDeclaration(value: unknown, origin: string) {
  const release = manifestRelease(value, origin);
  if (
    "unusable" in release
      ? release.unusable === "manifest"
      : release.node !== ">=24.0.0"
  )
    throw new InstallationFailure(
      "manifest",
      "MANIFEST_INVALID",
      "Unsupported MCP manifest or runtime requirement",
      "stop",
    );
  if ("unusable" in release)
    throw new InstallationFailure(
      "manifest",
      "MANIFEST_INVALID",
      "Invalid pinned MCP distribution",
      "stop",
    );
  const { version, url, sha256, sameOrigin } = release;
  return { version, url, sha256, sameOrigin };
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

export const PACKAGE_LIMIT = 24_000_000;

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

export async function download(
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

/** An installation's root in a home folder, and the home a root is in. */
const installationRoot = (home: string) => join(home, ".analog-canvas", "mcp");
export const installationHome = (root: string) => resolve(root, "..", "..");

function launcherRevision(text: string): number {
  return Number(/\bLAUNCHER_REVISION = (\d+);/u.exec(text)?.[1] ?? -1);
}

export async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Replaces a file in one step, so a reader sees the old or the new whole. */
export async function replaceFile(path: string, content: string) {
  const temporary = `${path}.${randomUUID()}`;
  await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}

/** Reuse and repair check the same executables, including optional Local mode. */
function bundleExecutables(bytes: Buffer) {
  const files = [
    { name: "analog-canvas-mcp.mjs", limit: 16_000_000 },
    { name: LAUNCHER_FILE, limit: 1_000_000 },
  ];
  const headless = "analog-canvas-headless.mjs";
  if (
    fromArchive(bytes, ["-t"], 4_000_000)
      .toString("utf8")
      .split(/\r?\n/u)
      .includes("package/bin/" + headless)
  )
    files.push({ name: headless, limit: 24_000_000 });
  return files.map(({ name, limit }) => ({
    name,
    read: () => fromArchive(bytes, ["-xO", "package/bin/" + name], limit),
  }));
}

async function bundleComplete(
  directory: string,
  bytes: Buffer,
  files: ReturnType<typeof bundleExecutables>,
) {
  try {
    const archive = await readFile(join(directory, "package.tgz"));
    if (!archive.equals(bytes)) return false;
    for (const file of files) {
      const actual = await readFile(join(directory, file.name));
      if (!actual.equals(file.read())) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The verified archive's files under the store, extracted once per archive.
 * A staging directory renamed into place leaves no half-made bundle.
 */
export async function storeBundle(
  root: string,
  release: Release,
  bytes: Buffer,
) {
  const store = join(root, "store");
  const directory = join(store, bundleName(release));
  // A reused bundle counts as just placed, so a cleanup in another process
  // does not remove it before this one points at it.
  const reuse = async () => {
    await touchBundle(root, release);
    return { directory, reused: true };
  };
  const files = bundleExecutables(bytes);
  if (await bundleComplete(directory, bytes, files)) return reuse();
  const staging = join(store, `.staging-${randomUUID()}`);
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    // The verified package stays beside the bundle it came from.
    await writeFile(join(staging, "package.tgz"), bytes, {
      mode: 0o600,
      flag: "wx",
    });
    for (const file of files)
      await writeFile(join(staging, file.name), file.read(), {
        mode: 0o600,
        flag: "wx",
      });
    if (await leased(directory))
      throw new InstallationFailure(
        "extract",
        "BUNDLE_IN_USE",
        "Close processes using the damaged bundle before repairing it.",
        "stop",
      );
    // A directory left without its files is replaced.
    await rm(directory, { recursive: true, force: true });
    try {
      await rename(staging, directory);
    } catch (error) {
      // Another installation placed the same bundle first.
      if (!(await bundleComplete(directory, bytes, files))) throw error;
      await rm(staging, { recursive: true, force: true });
      return reuse();
    }
    return { directory, reused: false };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/** A bundle touched more recently may be one another process is about to use. */
const BUNDLE_SETTLE_MS = 10 * 60_000;
const BUNDLE_NAME = /^\d+\.\d+\.\d+-[a-f0-9]{12}$/u;

/** Restarts the bundle's BUNDLE_SETTLE_MS, as if it had just been placed. */
async function touchBundle(root: string, release: Release) {
  const at = new Date();
  await utimes(join(root, "store", bundleName(release)), at, at).catch(
    () => undefined,
  );
}

/**
 * Whether a running process may hold a lease in `directory`. Leases of
 * processes that exited are removed: a host that kills its adapter leaves
 * one behind, and a later process given the same pid would keep the bundle.
 * Other files are not leases.
 */
async function leased(directory: string): Promise<boolean> {
  const leases = join(directory, "leases");
  let names: string[];
  try {
    names = await readdir(leases);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  let held = false;
  for (const name of names) {
    const pid = Number(/^(\d+)\.json$/u.exec(name)?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    if (!processExited(pid)) held = true;
    else await rm(join(leases, name), { force: true }).catch(() => undefined);
  }
  return held;
}

/**
 * Removes the store's bundles that no origin's `current` or `previous`
 * names, no running process leases and nothing touched within
 * BUNDLE_SETTLE_MS, staging an unfinished extraction left, and the leases of
 * exited processes. A pointer file it cannot read stops it; one that names
 * no release protects nothing, since the launcher cannot load it either. A
 * bundle it cannot remove stays for the next cleanup. Returns the names it
 * removed.
 */
export async function removeUnusedBundles(
  root: string,
  now = new Date(),
): Promise<string[]> {
  const store = join(root, "store");
  const pointed = new Set<string>();
  let names: string[];
  try {
    const origins = await readdir(join(root, "origins"), {
      withFileTypes: true,
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const origin of origins.filter((entry) => entry.isDirectory()))
      for (const file of ["current.json", "previous.json"]) {
        const release = parseRelease(
          await readText(join(originDirectory(root, origin.name), file)),
        );
        if (release) pointed.add(bundleName(release));
      }
    names = await readdir(store);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const staging = name.startsWith(".staging-");
    if (!staging && !BUNDLE_NAME.test(name)) continue;
    const directory = join(store, name);
    // Read in pointed bundles too, which removes their dead leases.
    if ((!staging && (await leased(directory))) || pointed.has(name)) continue;
    const placed = await stat(directory).catch(() => undefined);
    if (
      !placed?.isDirectory() ||
      now.getTime() - placed.mtimeMs <= BUNDLE_SETTLE_MS
    )
      continue;
    try {
      await rm(directory, { recursive: true });
      removed.push(name);
    } catch {
      // Still in use or locked; the next cleanup tries again.
    }
  }
  return removed;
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
 * Puts `release`'s launcher in place when its revision is higher than the
 * installed one's (#2815), once a copy beside it has started that release
 * for `origin`. Undefined when the bundle offers no higher revision. Two
 * origins upgrading at once can at worst leave the lower of two newer
 * revisions, which a later round of the other origin replaces.
 */
export async function upgradeLauncher(
  root: string,
  origin: string,
  release: Release,
  node: string,
): Promise<{ revision: number; replaced: boolean } | undefined> {
  const path = join(root, "launcher.mjs");
  const [offered, existing] = await Promise.all([
    readText(join(root, "store", bundleName(release), LAUNCHER_FILE)),
    readText(path),
  ]);
  if (offered === undefined || existing === undefined) return undefined;
  const revision = launcherRevision(offered);
  if (revision <= launcherRevision(existing)) return undefined;
  // Beside the installed launcher, so it reads the same pointers and store.
  const candidate = join(root, `.launcher-${randomUUID()}.mjs`);
  try {
    await writeFile(candidate, offered, { mode: 0o600, flag: "wx" });
    try {
      await probeInstalledMcp(node, candidate, release.version, origin);
    } catch {
      return { revision, replaced: false };
    }
    if (launcherRevision((await readText(path)) ?? "") >= revision)
      return undefined;
    // Windows refuses while a host is opening the launcher; a later round
    // tries again.
    const replaced = await rename(candidate, path).then(
      () => true,
      () => false,
    );
    return { revision, replaced };
  } finally {
    await rm(candidate, { force: true });
  }
}

/** The review Skill's files in a release archive. */
function reviewSkillFiles(bytes: Uint8Array): Record<string, Buffer> {
  const prefix = `package/skills/${AGENT_REVIEW_SKILL.name}/`;
  const members = fromArchive(bytes, ["-t"], 4_000_000)
    .toString("utf8")
    .split(/\r?\n/u)
    .filter((member) => member.startsWith(prefix) && !member.endsWith("/"));
  if (!members.length)
    throw Error(`The release carries no ${AGENT_REVIEW_SKILL.name} Skill`);
  return Object.fromEntries(
    members.map((member) => [
      member.slice(prefix.length),
      fromArchive(bytes, ["-xO", member], 64_000),
    ]),
  );
}

/** The review Skill's files in a stored release's archive (#2815). */
export async function bundleSkillFiles(root: string, release: Release) {
  return reviewSkillFiles(
    await readFile(join(root, "store", bundleName(release), "package.tgz")),
  );
}

/**
 * Makes `release` this origin's current version; the one it replaces becomes
 * the previous. An explicit installation that passed its probe also clears
 * that version's earlier load failure; an update (#2814) never does.
 */
export async function setCurrentRelease(
  root: string,
  serverName: string,
  release: Release,
) {
  const directory = originDirectory(root, serverName);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const files = ["current.json", "previous.json"] as const;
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
      // The previous this drops keeps its bundle long enough for a failed
      // launcher probe to restore it.
      if (previous) await touchBundle(root, previous);
      if (current && installationState({ root, serverName }).current) {
        await replaceFile(join(directory, "previous.json"), json(current));
        previous = current;
      }
      await replaceFile(
        join(directory, "current.json"),
        json({ version: release.version, sha256: release.sha256 }),
      );
    }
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

/**
 * How Claude Code's user configuration registers this origin, and the off
 * switch (#2814) it holds. Without `--auto-update` the switch is the
 * registration's own and never makes it out of date.
 */
function claudeCodeRegistration(
  text: HostConfigText,
  serverName: string,
  launch: { command: string; args: string[]; env: Record<string, string> },
): {
  registration: "missing" | "current" | "replace" | "unknown";
  autoUpdate?: string;
} {
  if (text === null) return { registration: "unknown" };
  if (text === undefined) return { registration: "missing" };
  let entry:
    | { command?: unknown; args?: unknown; env?: Record<string, unknown> }
    | undefined;
  try {
    entry = (JSON.parse(text) as { mcpServers?: Record<string, typeof entry> })
      .mcpServers?.[serverName];
  } catch {
    return { registration: "unknown" };
  }
  if (!entry) return { registration: "missing" };
  const autoUpdate = entry.env?.[AUTO_UPDATE_VARIABLE];
  return {
    registration:
      entry.command === launch.command &&
      JSON.stringify(entry.args ?? []) === JSON.stringify(launch.args) &&
      entry.env?.ANALOG_CANVAS_API_URL === launch.env.ANALOG_CANVAS_API_URL &&
      (!(AUTO_UPDATE_VARIABLE in launch.env) ||
        autoUpdate === launch.env[AUTO_UPDATE_VARIABLE])
        ? "current"
        : "replace",
    ...(typeof autoUpdate === "string" ? { autoUpdate } : {}),
  };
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
  let unlock: Awaited<ReturnType<typeof lockInstallation>>;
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
        ![
          "--origin",
          "--host",
          "--archive",
          "--skill",
          "--auto-update",
        ].includes(key) ||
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
    // Omitted, a registration keeps the switch it already has (#2814).
    const autoUpdate = options.get("--auto-update");
    if (autoUpdate !== undefined && autoUpdate !== "on" && autoUpdate !== "off")
      throw Error("Use --auto-update on|off");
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
    const home = locations.home ?? homedir();
    const root = installationRoot(home);
    stage = "launcher";
    unlock = await lockInstallation(root, serverName);
    if (!unlock)
      throw new InstallationFailure(
        "launcher",
        "UPDATE_BUSY",
        "Another installation is in progress. Wait for it to finish.",
        "stop",
      );
    const { installed } = installationState({ root, serverName });
    if (installed && !releaseAtLeast(declaration.version, installed.version))
      throw new InstallationFailure(
        "manifest",
        "DOWNGRADE_REFUSED",
        "The site offers an older package. Keep this installation and wait for a compatible higher patch.",
        "stop",
      );
    stage = "extract";
    const bundle = await storeBundle(root, declaration, bytes);
    const skillFiles = skillOption ? reviewSkillFiles(bytes) : undefined;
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
      // Only a successful launcher probe may release this exact archive.
      const failedPath = join(originDirectory(root, serverName), "failed.json");
      const failed = failedReleases(await readText(failedPath));
      const kept = failed?.filter(
        (entry) => (entry as Partial<Release>)?.sha256 !== declaration.sha256,
      );
      if (failed && kept && kept.length !== failed.length)
        await replaceFile(failedPath, JSON.stringify(kept));
    } catch (error) {
      await pointer?.restore().catch(() => undefined);
      await launcher?.restore().catch(() => undefined);
      throw error;
    }
    // Only once nothing can restore the pointers it replaced.
    await removeUnusedBundles(root);
    const launch = {
      command: node,
      args: [launcher.path],
      env: {
        ANALOG_CANVAS_API_URL: origin,
        ...(autoUpdate ? { [AUTO_UPDATE_VARIABLE]: autoUpdate } : {}),
      } as Record<string, string>,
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
    const { registration, autoUpdate: registeredAutoUpdate } =
      claudeCodeRegistration(configs.claudeCode, serverName, launch);
    // A replaced registration keeps the off switch it had.
    const registered =
      registeredAutoUpdate === undefined || AUTO_UPDATE_VARIABLE in launch.env
        ? launch
        : {
            ...launch,
            env: {
              ...launch.env,
              [AUTO_UPDATE_VARIABLE]: registeredAutoUpdate,
            },
          };
    const claudeCodeCommands =
      registration === "current"
        ? []
        : [
            ...(registration === "replace"
              ? hostCommands.remove({ host: "claudeCode", name: serverName })
              : []),
            hostCommands.add(
              { host: "claudeCode", name: serverName },
              registered,
            ),
          ];
    const legacy = await legacyInstallation({
      root,
      origin,
      launch,
      configs,
      prune: pruneLegacy,
    });
    stage = "skill-config";
    const skill = skillFiles
      ? await installReviewSkill(home, host, skillFiles, declaration.version)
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
        "Local MCP initialize/tools/list passed directly and through the launcher; host loading is unverified. Registrations that run the launcher start this version at their next launch. For Claude Code, run hosts.claudeCode.commands in order (none when it is already registered). Verify callable tools in this conversation. If tools are unloaded, preserve this installation. Before Claim dispatch use this package's CLI or raw HTTP only as explicitly authorized. Pair and read the Editor circuit before reporting connection success. legacy lists registrations from older installations and other sites with the commands that remove or migrate them, and pre-launcher directories; nothing there was changed. Rerunning with --prune-legacy deletes the directories no Codex or Claude Code configuration references (legacy.hostsRead), so move another host's registration of one to the launcher first.",
    };
  } catch (error) {
    throw installationFailureAt(stage, error);
  } finally {
    await unlock?.().catch(() => undefined);
  }
}
