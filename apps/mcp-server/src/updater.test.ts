import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentMcpBootstrapManifest,
  agentMcpServerName,
} from "@icm/agent-adapter";
import { AgentSessionClient } from "@icm/agent-client";
import { FakeAgentHttp } from "../../../packages/agent-client/src/test-support/fake-relay.js";
import {
  AdapterUpdates,
  processUpdates,
  updateCommand,
  type LauncherHandle,
} from "./adapter-updates.js";
import { assembleServer } from "./server.js";
import { installMcp } from "./install.js";
import { probeInstalledMcp } from "./installation-probe.js";
import { callTool, type ToolSessionState } from "./tools.js";
import { updateMcp, type UpdateTarget } from "./updater.js";

const LAUNCHER = fileURLToPath(
  new URL("../launcher/analog-canvas-launcher.mjs", import.meta.url),
);
const ORIGIN = "https://editor.example";

/** A bundle that answers the MCP handshake as `version`. */
function handshake(version: string) {
  return `import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
const m=JSON.parse(line); if(!m.id)continue;
const result=m.method==='initialize'?{serverInfo:{name:'analog-canvas',version:${JSON.stringify(version)}}}:{tools:['connect','connection_status','get_context','simulation'].map(name=>({name}))};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
}`;
}

/** A release archive carrying a handshake adapter and the real launcher. */
async function releaseArchive(directory: string, version: string) {
  const work = join(directory, `release-${version}-${Math.random()}`);
  const bin = join(work, "package", "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "analog-canvas-mcp.mjs"), handshake(version));
  await copyFile(LAUNCHER, join(bin, "analog-canvas-launcher.mjs"));
  execFileSync("tar", ["-czf", "release.tgz", "package"], {
    cwd: work,
    windowsHide: true,
  });
  const bytes = await readFile(join(work, "release.tgz"));
  return {
    version,
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}
type Release = Awaited<ReturnType<typeof releaseArchive>>;

/** The manifest an origin serves for `release`. */
function manifest(origin: string, release: Release, changes = {}) {
  return {
    format: "analog-canvas-mcp-bootstrap-v1",
    version: release.version,
    requirements: { node: ">=24.0.0" },
    distribution: {
      downloadUrl: `${origin}/downloads/mcp/analog-canvas-mcp-server-${release.version}.tgz`,
      sha256: release.sha256,
    },
    ...changes,
  };
}

/** Serves each origin's manifest and archive; counts archive downloads. */
function serve(sites: Record<string, { manifest: object; bytes: Buffer }>) {
  const downloads: string[] = [];
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input) => {
      const url = new URL(String(input));
      const site = sites[url.origin];
      if (!site) return new Response("missing", { status: 404 });
      if (url.pathname === "/api/agent/mcp-manifest.json")
        return Response.json(site.manifest);
      downloads.push(String(input));
      return new Response(new Uint8Array(site.bytes));
    });
  return { fetchMock, downloads };
}

/** A machine migrated to the launcher (#2813) with `release` installed for `origin`. */
async function installed(release: Release, origin = ORIGIN, home?: string) {
  home ??= await mkdtemp(join(tmpdir(), "icm-mcp-update-"));
  const { fetchMock } = serve({
    [origin]: { manifest: manifest(origin, release), bytes: release.bytes },
  });
  try {
    await installMcp(["--origin", origin], {
      home,
      claude: join(home, "claude.json"),
    });
  } finally {
    fetchMock.mockRestore();
  }
  const root = join(home, ".analog-canvas", "mcp");
  return {
    home,
    root,
    target: { root, origin, serverName: agentMcpServerName(origin) },
  };
}

const pointer = (root: string, origin: string, name: string) =>
  readFile(
    join(root, "origins", agentMcpServerName(origin), `${name}.json`),
    "utf8",
  ).then(JSON.parse);

/** A pid no process holds right now; Windows reuses pids quickly. */
function exitedPid(): number {
  for (;;) {
    const pid = spawnSync(process.execPath, ["-e", ""]).pid;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return pid;
    }
  }
}

/** The global a launcher sets before it loads `release` for `target`. */
function launcherFor(target: UpdateTarget, release: Release): LauncherHandle {
  return {
    ...target,
    revision: 1,
    loaded: {
      pointer: "current",
      version: release.version,
      sha256: release.sha256,
    },
    started: () => undefined,
  };
}

/** A tool session bound to ORIGIN whose relay serves `served` as its manifest. */
function statusSession(updates: AdapterUpdates, served?: () => unknown) {
  const http = new FakeAgentHttp({
    baseUrl: ORIGIN,
    ...(served ? { manifest: served } : {}),
  });
  return {
    client: new AgentSessionClient({ http }),
    updates,
  } as ToolSessionState;
}

async function status(session: ToolSessionState, args: object) {
  const result = await callTool("connection_status", args, session);
  return JSON.parse(result.content[0]!.text!) as {
    update?: Record<string, unknown>;
    runtime: { update: Record<string, unknown>; upgrade?: unknown };
  };
}

/** Sets the launcher global for this test, as a launched adapter sees it. */
function launched(handle: LauncherHandle) {
  (
    globalThis as { analogCanvasLauncher?: LauncherHandle }
  ).analogCanvasLauncher = handle;
}

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as { analogCanvasLauncher?: LauncherHandle })
    .analogCanvasLauncher;
});

// Each test installs real archives and probes them with Node: seconds each.
describe("MCP updater (#2814)", { timeout: 30_000 }, () => {
  it("switches to a newer signed release that the next launch loads", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-releases-"));
    const [older, newer] = await Promise.all([
      releaseArchive(directory, "1.2.3"),
      releaseArchive(directory, "1.2.4"),
    ]);
    const { root, target } = await installed(older);
    serve({
      [ORIGIN]: { manifest: manifest(ORIGIN, newer), bytes: newer.bytes },
    });
    await expect(updateMcp(target)).resolves.toMatchObject({
      code: "UPDATED",
      current: { version: "1.2.4", sha256: newer.sha256 },
    });
    await expect(pointer(root, ORIGIN, "current")).resolves.toEqual({
      version: "1.2.4",
      sha256: newer.sha256,
    });
    await expect(pointer(root, ORIGIN, "previous")).resolves.toEqual({
      version: "1.2.3",
      sha256: older.sha256,
    });
    vi.restoreAllMocks();
    // The next launch through the shared launcher starts the new version.
    await expect(
      probeInstalledMcp(
        process.execPath,
        join(root, "launcher.mjs"),
        "1.2.4",
        ORIGIN,
      ),
    ).resolves.toMatchObject({ version: "1.2.4" });
  });

  it("moves only its own origin's pointers, and downloads once when two processes update together", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-releases-"));
    const [older, newer] = await Promise.all([
      releaseArchive(directory, "1.2.3"),
      releaseArchive(directory, "1.2.4"),
    ]);
    const second = "https://second.example";
    const { home, root, target } = await installed(older);
    await installed(older, second, home);
    const { downloads } = serve({
      [ORIGIN]: { manifest: manifest(ORIGIN, newer), bytes: newer.bytes },
      [second]: { manifest: manifest(second, older), bytes: older.bytes },
    });
    const outcomes = await Promise.all([updateMcp(target), updateMcp(target)]);
    expect(outcomes.map((outcome) => outcome.code).sort()).toEqual([
      "UPDATED",
      "UPDATE_BUSY",
    ]);
    expect(downloads).toHaveLength(1);
    await expect(pointer(root, ORIGIN, "current")).resolves.toMatchObject({
      version: "1.2.4",
    });
    await expect(pointer(root, second, "current")).resolves.toMatchObject({
      version: "1.2.3",
    });
    const secondTarget = {
      ...target,
      origin: second,
      serverName: agentMcpServerName(second),
    };
    const lockPath = join(
      root,
      "origins",
      agentMcpServerName(second),
      "update.lock",
    );
    // A running holder keeps its lock.
    await writeFile(lockPath, JSON.stringify({ pid: process.pid }));
    await expect(updateMcp(secondTarget)).resolves.toMatchObject({
      code: "UPDATE_BUSY",
    });
    // A holder that has exited leaves its lock to be taken over at once.
    await writeFile(lockPath, JSON.stringify({ pid: exitedPid() }));
    await expect(updateMcp(secondTarget)).resolves.toMatchObject({
      code: "UP_TO_DATE",
    });
    // A lock naming no holder is taken over once it is stale.
    await writeFile(lockPath, "{}");
    await expect(updateMcp(secondTarget)).resolves.toMatchObject({
      code: "UPDATE_BUSY",
    });
    await expect(
      updateMcp(secondTarget, {
        now: () => new Date(Date.now() + 11 * 60_000),
      }),
    ).resolves.toMatchObject({ code: "UP_TO_DATE" });
  });

  it("keeps only pointed, leased and just-placed versions after a switch or a round (#2815)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-releases-"));
    const [first, other, older, newer] = await Promise.all([
      releaseArchive(directory, "1.2.1"),
      releaseArchive(directory, "1.2.2"),
      releaseArchive(directory, "1.2.3"),
      releaseArchive(directory, "1.2.4"),
    ]);
    const second = "https://second.example";
    const { home, root, target } = await installed(first);
    await installed(other, second, home);
    const store = join(root, "store");
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    const place = async (name: string, lease?: number, at = hourAgo) => {
      const path = join(store, name);
      await mkdir(join(path, lease ? "leases" : ""), { recursive: true });
      if (lease) await writeFile(join(path, "leases", `${lease}.json`), "{}");
      await utimes(path, at, at);
    };
    const bundle = (release: Release) =>
      `${release.version}-${release.sha256.slice(0, 12)}`;
    const touched = async (release: Release) =>
      (await stat(join(store, bundle(release)))).mtimeMs > Date.now() - 60_000;
    // An installation's switch removes what nothing uses any more.
    await place("0.1.0-111111111111");
    await installed(older, ORIGIN, home);
    expect(await readdir(store)).not.toContain("0.1.0-111111111111");
    // Reinstalling reuses the stored bundle and marks it as just placed.
    await place(bundle(older));
    await installed(older, ORIGIN, home);
    expect(await touched(older)).toBe(true);

    const later = new Date(Date.now() + 11 * 60_000);
    const deadLease = `${exitedPid()}.json`;
    await mkdir(join(store, bundle(older), "leases"), { recursive: true });
    await writeFile(join(store, bundle(older), "leases", deadLease), "{}");
    await place("1.0.0-aaaaaaaaaaaa");
    await place("1.0.1-bbbbbbbbbbbb", process.pid);
    await place("1.0.2-cccccccccccc", exitedPid());
    await place(
      "1.0.3-dddddddddddd",
      undefined,
      new Date(Date.now() + 9 * 60_000),
    );
    await place(".staging-crashed");
    await place("notes");
    const legacy = join(root, `0.9.0-eeeeeeeeeeee-${randomUUID()}`);
    await mkdir(legacy);
    serve({
      [ORIGIN]: { manifest: manifest(ORIGIN, newer), bytes: newer.bytes },
    });
    await expect(
      updateMcp(target, { now: () => later }),
    ).resolves.toMatchObject({
      code: "UPDATED",
    });
    expect((await readdir(store)).sort()).toEqual(
      [
        "1.0.1-bbbbbbbbbbbb",
        "1.0.3-dddddddddddd",
        bundle(other),
        bundle(older),
        bundle(newer),
        "notes",
      ].sort(),
    );
    expect(await readdir(root)).toContain(basename(legacy));
    // Dead leases go even from bundles a pointer keeps; live ones stay.
    expect(await readdir(join(store, bundle(older), "leases"))).not.toContain(
      deadLease,
    );
    expect(await readdir(join(store, "1.0.1-bbbbbbbbbbbb", "leases"))).toEqual([
      `${process.pid}.json`,
    ]);

    // A round with nothing to switch still removes what fell out of use.
    await place("1.0.4-ffffffffffff");
    await expect(
      updateMcp(target, { now: () => later }),
    ).resolves.toMatchObject({
      code: "UP_TO_DATE",
    });
    expect(await readdir(store)).not.toContain("1.0.4-ffffffffffff");
    // A process that only checks removes nothing.
    await place("1.0.5-121212121212");
    await updateMcp(target, { now: () => later, mayDownload: false });
    expect(await readdir(store)).toContain("1.0.5-121212121212");
    // The previous a switch drops stays long enough to be restored if the
    // installation's launcher probe fails.
    await place(bundle(older));
    await installed(other, ORIGIN, home);
    await expect(pointer(root, ORIGIN, "previous")).resolves.toMatchObject({
      version: newer.version,
    });
    expect(await touched(older)).toBe(true);
  });

  it("updates on connection_status({update:true}) and reports runtime.update", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-releases-"));
    const [older, newer] = await Promise.all([
      releaseArchive(directory, "1.2.3"),
      releaseArchive(directory, "1.2.4"),
    ]);
    const { root, target } = await installed(older);
    const session = statusSession(
      new AdapterUpdates({
        launcher: launcherFor(target, older),
        auto: false,
        mayDownload: true,
        running: "1.2.3",
      }),
    );
    const before = await status(session, {});
    expect(before.runtime.update).toEqual({
      auto: "off",
      launcher: true,
      running: { version: "1.2.3", sha256: older.sha256 },
      current: { version: "1.2.3", sha256: older.sha256 },
    });
    expect(before).not.toHaveProperty("update");
    serve({
      [ORIGIN]: { manifest: manifest(ORIGIN, newer), bytes: newer.bytes },
    });
    // Explicit, so the off switch does not stop it.
    const after = await status(session, { update: true });
    expect(after.update).toMatchObject({
      code: "UPDATED",
      current: { version: "1.2.4" },
    });
    expect(after.runtime.update).toMatchObject({
      running: { version: "1.2.3" },
      current: { version: "1.2.4", sha256: newer.sha256 },
      staged: { version: "1.2.4", sha256: newer.sha256 },
      lastCheck: { code: "UPDATED", offered: "1.2.4" },
    });
    await expect(pointer(root, ORIGIN, "current")).resolves.toMatchObject({
      version: "1.2.4",
    });
  });

  it("answers LAUNCHER_ABSENT with the install step when no launcher started the adapter", async () => {
    const { fetchMock } = serve({});
    const session = statusSession(
      new AdapterUpdates({
        auto: true,
        mayDownload: true,
        running: "1.2.3",
      }),
      () => ({ ...agentMcpBootstrapManifest(ORIGIN), version: "9.0.0" }),
    );
    const reply = await status(session, { update: true });
    expect(reply.update).toMatchObject({
      code: "LAUNCHER_ABSENT",
      upgrade: {
        hosts: { codex: expect.any(String), claudeCode: expect.any(String) },
      },
    });
    expect(reply.runtime.update).toEqual({
      auto: "on",
      launcher: false,
      running: { version: "1.2.3" },
    });
    // The outdated report's first step is the one-click update.
    expect(reply.runtime.upgrade).toMatchObject({
      update: { tool: "connection_status", arguments: { update: true } },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("checks after initialize and switches in the background", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-releases-"));
    const [older, newer] = await Promise.all([
      releaseArchive(directory, "1.2.3"),
      releaseArchive(directory, "1.2.4"),
    ]);
    const { root, target } = await installed(older);
    launched(launcherFor(target, older));
    const updates = processUpdates({}, { mayDownload: true });
    const { handler } = assembleServer(undefined, statusSession(updates));
    const { downloads } = serve({
      [ORIGIN]: { manifest: manifest(ORIGIN, newer), bytes: newer.bytes },
    });
    try {
      handler.onInitialized?.();
      await vi.waitFor(
        async () =>
          expect(await pointer(root, ORIGIN, "current")).toMatchObject({
            version: "1.2.4",
          }),
        { timeout: 15_000, interval: 100 },
      );
      expect(downloads).toHaveLength(1);
    } finally {
      updates.stop();
    }
  });

  it("makes no background request when turned off, yet updates on request; --http processes only check", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-releases-"));
    const [older, newer] = await Promise.all([
      releaseArchive(directory, "1.2.3"),
      releaseArchive(directory, "1.2.4"),
    ]);
    const { root, target } = await installed(older);
    launched(launcherFor(target, older));
    const offered = () => manifest(ORIGIN, newer);
    const { fetchMock, downloads } = serve({
      [ORIGIN]: { manifest: offered(), bytes: newer.bytes },
    });
    // A one-command process sees the newer release and only checks it.
    const http = processUpdates({}, { mayDownload: false });
    await status(statusSession(http, offered), {});
    await vi.waitFor(
      async () =>
        expect((await http.report()).lastCheck).toMatchObject({
          code: "UPDATE_AVAILABLE",
          offered: "1.2.4",
        }),
      { timeout: 10_000, interval: 50 },
    );
    expect(downloads).toHaveLength(0);
    // Turned off: neither initialize nor a newer manifest starts a request.
    fetchMock.mockClear();
    const off = processUpdates(
      { ANALOG_CANVAS_MCP_AUTO_UPDATE: "off" },
      { mayDownload: true },
    );
    const session = statusSession(off, offered);
    assembleServer(undefined, session).handler.onInitialized?.();
    await status(session, {});
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await off.report()).auto).toBe("off");
    // An explicit update still runs.
    expect((await status(session, { update: true })).update).toMatchObject({
      code: "UPDATED",
    });
    await expect(pointer(root, ORIGIN, "current")).resolves.toMatchObject({
      version: "1.2.4",
    });
  });

  it("checks in the background when connect reads a newer manifest", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-releases-"));
    const [older, newer] = await Promise.all([
      releaseArchive(directory, "1.2.3"),
      releaseArchive(directory, "1.2.4"),
    ]);
    const { target } = await installed(older);
    launched(launcherFor(target, older));
    const { downloads } = serve({
      [ORIGIN]: { manifest: manifest(ORIGIN, newer), bytes: newer.bytes },
    });
    const updates = processUpdates({}, { mayDownload: false });
    const session = statusSession(updates, () => manifest(ORIGIN, newer));
    vi.spyOn(session.client, "connect").mockResolvedValue({
      mode: "claimed",
      capabilities: { editKinds: [] },
      scopes: [],
      projectId: "project",
      documentIds: [],
    } as unknown as Awaited<ReturnType<typeof session.client.connect>>);
    await callTool("connect", { claimCode: "claim" }, session);
    await vi.waitFor(
      async () =>
        expect((await updates.report()).lastCheck).toMatchObject({
          code: "UPDATE_AVAILABLE",
          offered: "1.2.4",
        }),
      { timeout: 10_000, interval: 50 },
    );
    expect(downloads).toHaveLength(0);
  });

  it("runs one round from the launcher's --update and prints its result", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-releases-"));
    const [older, newer] = await Promise.all([
      releaseArchive(directory, "1.2.3"),
      releaseArchive(directory, "1.2.4"),
    ]);
    const { target } = await installed(older);
    serve({
      [ORIGIN]: { manifest: manifest(ORIGIN, newer), bytes: newer.bytes },
    });
    await expect(updateCommand({})).resolves.toMatchObject({
      exitCode: 1,
      result: { code: "LAUNCHER_ABSENT" },
    });
    launched(launcherFor(target, older));
    await expect(updateCommand({})).resolves.toMatchObject({
      exitCode: 0,
      result: { code: "UPDATED", current: { version: "1.2.4" } },
    });
    await expect(updateCommand({})).resolves.toMatchObject({
      exitCode: 0,
      result: { code: "UP_TO_DATE" },
    });
  });

  it("writes the off switch into registrations, keeps it on a rerun, and a rerun on the launcher only switches versions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-releases-"));
    const [older, newer] = await Promise.all([
      releaseArchive(directory, "1.2.3"),
      releaseArchive(directory, "1.2.4"),
    ]);
    const home = await mkdtemp(join(tmpdir(), "icm-mcp-update-"));
    const locations = {
      home,
      codex: join(home, "codex"),
      claude: join(home, "claude.json"),
    };
    serve({
      [ORIGIN]: { manifest: manifest(ORIGIN, older), bytes: older.bytes },
    });
    const off = await installMcp(
      ["--origin", ORIGIN, "--host", "codex", "--auto-update", "off"],
      locations,
    );
    expect(off.launch.env).toEqual({
      ANALOG_CANVAS_API_URL: ORIGIN,
      ANALOG_CANVAS_MCP_AUTO_UPDATE: "off",
    });
    const config = join(home, "codex", "config.toml");
    expect(await readFile(config, "utf8")).toContain(
      'ANALOG_CANVAS_MCP_AUTO_UPDATE = "off"',
    );
    expect(off.hosts.claudeCode.commands.at(-1)).toContain(
      "--env ANALOG_CANVAS_MCP_AUTO_UPDATE=off",
    );
    // The user ran the Claude Code command; a later rerun omits the flag.
    await writeFile(
      locations.claude,
      JSON.stringify({
        mcpServers: { [off.serverName]: { ...off.launch, type: "stdio" } },
      }),
    );
    const before = await readFile(config, "utf8");
    vi.restoreAllMocks();
    serve({
      [ORIGIN]: { manifest: manifest(ORIGIN, newer), bytes: newer.bytes },
    });
    const rerun = await installMcp(
      ["--origin", ORIGIN, "--host", "codex"],
      locations,
    );
    expect(rerun.pointer.current).toMatchObject({ version: "1.2.4" });
    expect(rerun.hosts.claudeCode).toEqual({
      registration: "current",
      commands: [],
    });
    expect(rerun.backupPath).toBeUndefined();
    expect(await readFile(config, "utf8")).toBe(before);
  });

  it("refuses each unsafe or pointless switch with its code, leaving the pointer as it was", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-releases-"));
    const [older, newer, other] = await Promise.all([
      releaseArchive(directory, "1.2.3"),
      releaseArchive(directory, "1.2.4"),
      releaseArchive(directory, "1.2.5"),
    ]);
    const { root, target } = await installed(older);
    const before = await pointer(root, ORIGIN, "current");
    const redirect = () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://elsewhere.example/" },
      });
    const cases: {
      name: string;
      code: string;
      manifest?: object | (() => Response);
      archive?: Buffer | (() => Response);
      failed?: true;
      downloads?: number;
    }[] = [
      {
        name: "an archive that is not the one the manifest pins",
        code: "PACKAGE_INTEGRITY_FAILED",
        archive: other.bytes,
        downloads: 1,
      },
      {
        name: "a redirected manifest",
        code: "UNEXPECTED_REDIRECT",
        manifest: redirect,
      },
      {
        name: "a redirected archive",
        code: "UNEXPECTED_REDIRECT",
        archive: redirect,
        downloads: 1,
      },
      {
        name: "the installed version",
        code: "UP_TO_DATE",
        manifest: manifest(ORIGIN, older),
      },
      {
        name: "a version that failed to load here",
        code: "UP_TO_DATE",
        failed: true,
      },
      {
        name: "a Node requirement this process misses",
        code: "NODE_VERSION_UNSUPPORTED",
        manifest: manifest(ORIGIN, newer, {
          requirements: { node: ">=99.0.0" },
        }),
      },
    ];
    for (const item of cases) {
      const failedPath = join(
        root,
        "origins",
        target.serverName,
        "failed.json",
      );
      await writeFile(
        failedPath,
        JSON.stringify(
          item.failed ? [{ ...newer, bytes: undefined, reason: "x" }] : [],
        ),
      );
      let downloads = 0;
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input) => {
          if (String(input).endsWith("/api/agent/mcp-manifest.json"))
            return typeof item.manifest === "function"
              ? item.manifest()
              : Response.json(item.manifest ?? manifest(ORIGIN, newer));
          downloads++;
          return typeof item.archive === "function"
            ? item.archive()
            : new Response(new Uint8Array(item.archive ?? newer.bytes));
        });
      const outcome = await updateMcp(target);
      fetchMock.mockRestore();
      expect(outcome, item.name).toMatchObject({
        code: item.code,
        current: before,
        ...(item.failed ? { failedBefore: true } : {}),
      });
      expect(downloads, item.name).toBe(item.downloads ?? 0);
      await expect(
        pointer(root, ORIGIN, "current"),
        item.name,
      ).resolves.toEqual(before);
    }
  });
});
