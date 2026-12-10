import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdtemp,
  writeFile,
  readFile,
  readdir,
  mkdir,
  rm,
  symlink,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { codexMcpConfig } from "./installation-config.js";
import {
  installationOrigin,
  installationDeclaration,
  verifyInstallationBytes,
  installMcp,
  stableNodeExecutable,
} from "./install.js";
import { probeInstalledMcp } from "./installation-probe.js";
import { MCP_SERVER_VERSION } from "./server.js";
import { AGENT_MCP_VERSION, agentMcpServerName } from "@icm/agent-adapter";

const launch = {
  command: "C:\\node\\node.exe",
  args: ["C:\\local bundle\\mcp.mjs"],
  env: {
    ANALOG_CANVAS_API_URL: "https://analog-canvas-preview.tokenzhang.com",
  },
};
const LAUNCHER = fileURLToPath(
  new URL("../launcher/analog-canvas-launcher.mjs", import.meta.url),
);

/** A bundle that answers the MCP handshake as `version`. */
function handshake(version: string) {
  return `import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
const m=JSON.parse(line); if(!m.id)continue;
const result=m.method==='initialize'?{serverInfo:{name:'analog-canvas',version:${JSON.stringify(version)}}}:{tools:['connect','connection_status','get_context','simulation'].map(name=>({name}))};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
}`;
}

/** A release archive carrying the adapter and, unless replaced, the real launcher. */
async function releaseArchive(
  directory: string,
  version: string,
  launcher?: string,
) {
  const work = join(directory, `release-${version}-${Math.random()}`);
  const bin = join(work, "package", "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "analog-canvas-mcp.mjs"), handshake(version));
  if (launcher === undefined)
    await copyFile(LAUNCHER, join(bin, "analog-canvas-launcher.mjs"));
  else await writeFile(join(bin, "analog-canvas-launcher.mjs"), launcher);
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

/** Answers every origin's manifest and download with `release`. */
function serve(
  fetchMock: {
    mockImplementation(
      implementation: (url: RequestInfo | URL) => Promise<Response>,
    ): unknown;
  },
  release: Awaited<ReturnType<typeof releaseArchive>>,
) {
  fetchMock.mockImplementation(async (url) =>
    String(url).endsWith("mcp-manifest.json")
      ? Response.json({
          format: "analog-canvas-mcp-bootstrap-v1",
          version: release.version,
          requirements: { node: ">=24.0.0" },
          distribution: {
            downloadUrl: `${new URL(String(url)).origin}/downloads/mcp/analog-canvas-mcp-server-${release.version}.tgz`,
            sha256: release.sha256,
          },
        })
      : new Response(release.bytes),
  );
}

const pointer = (home: string, origin: string, name: string) =>
  readFile(
    join(
      home,
      ".analog-canvas",
      "mcp",
      "origins",
      agentMcpServerName(origin),
      `${name}.json`,
    ),
    "utf8",
  ).then(JSON.parse);
describe("verified offline MCP installation", () => {
  it.each([
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  ])(
    "preserves deterministic TLS failure %s without retrying",
    async (code) => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(
        new TypeError("fetch failed private host", {
          cause: Object.assign(new Error("private certificate details"), {
            code,
          }),
        }),
      );
      try {
        await expect(
          installMcp(["--origin", "https://editor.example"]),
        ).rejects.toMatchObject({
          diagnostic: {
            stage: "manifest",
            code: "MANIFEST_FETCH_FAILED",
            evidence: { systemCode: code },
          },
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        fetchMock.mockRestore();
      }
    },
  );
  it("reports extraction failure without forwarding subprocess output", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-extract-"));
    const bytes = Buffer.from("invalid archive");
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url) =>
        String(url).endsWith("mcp-manifest.json")
          ? Response.json({
              format: "analog-canvas-mcp-bootstrap-v1",
              version: "1.2.3",
              requirements: { node: ">=24.0.0" },
              distribution: {
                downloadUrl:
                  "https://github.com/cascode-ai/analog-canvas/releases/download/mcp-v1.2.3/analog-canvas-mcp-server-1.2.3.tgz",
                sha256: createHash("sha256").update(bytes).digest("hex"),
              },
            })
          : new Response(bytes),
      );
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await expect(
        installMcp(["--origin", "https://editor.example"], { home: directory }),
      ).rejects.toMatchObject({
        diagnostic: { stage: "extract", code: "PACKAGE_EXTRACTION_FAILED" },
      });
      expect(stderr.mock.calls.length).toBe(0);
    } finally {
      stderr.mockRestore();
      fetchMock.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("reports bounded manifest DNS failure without leaking raw error details or changing configuration", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-dns-"));
    const config = join(directory, "config.toml");
    await writeFile(config, 'model = "keep"\n');
    let requests = 0;
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => {
        requests++;
        throw new TypeError("fetch failed SECRET-CLAIM", {
          cause: Object.assign(new Error("private host/token"), {
            code: "ENOTFOUND",
          }),
        });
      });
    try {
      const error = await installMcp(
        ["--origin", "https://editor.example", "--host", "codex"],
        { home: directory, codex: directory },
      ).catch((failure: unknown) => failure);
      expect(error).toMatchObject({
        diagnostic: {
          ok: false,
          stage: "manifest",
          code: "MANIFEST_FETCH_FAILED",
          nextAction: "use-http-kit",
          evidence: { systemCode: "ENOTFOUND" },
        },
      });
      expect(requests).toBe(2);
      expect(JSON.stringify(error)).not.toMatch(/SECRET-CLAIM|private host/);
      expect(await readFile(config, "utf8")).toBe('model = "keep"\n');
    } finally {
      fetchMock.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("distinguishes invalid manifests and integrity failures from recoverable package download failures", async () => {
    const bytes = Buffer.from("not the declared archive");
    const declaration = {
      format: "analog-canvas-mcp-bootstrap-v1",
      version: "1.2.3",
      requirements: { node: ">=24.0.0" },
      distribution: {
        downloadUrl:
          "https://github.com/cascode-ai/analog-canvas/releases/download/mcp-v1.2.3/analog-canvas-mcp-server-1.2.3.tgz",
        sha256: createHash("sha256").update("expected").digest("hex"),
      },
    };
    const cases = [
      {
        manifest: null,
        status: 200,
        stage: "manifest",
        code: "MANIFEST_INVALID",
        nextAction: "stop",
      },
      {
        manifest: declaration,
        status: 404,
        stage: "download",
        code: "PACKAGE_DOWNLOAD_FAILED",
        nextAction: "use-http-kit",
      },
      {
        manifest: declaration,
        status: 200,
        stage: "integrity",
        code: "PACKAGE_INTEGRITY_FAILED",
        nextAction: "stop",
      },
    ];
    for (const scenario of cases) {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url) =>
          String(url).endsWith("mcp-manifest.json")
            ? Response.json(scenario.manifest)
            : new Response(bytes, { status: scenario.status }),
        );
      try {
        await expect(
          installMcp(["--origin", "https://editor.example"]),
        ).rejects.toMatchObject({
          diagnostic: {
            stage: scenario.stage,
            code: scenario.code,
            nextAction: scenario.nextAction,
          },
        });
      } finally {
        fetchMock.mockRestore();
      }
    }
  });
  it.each([
    ["https://editor.example", 302, "UNEXPECTED_REDIRECT"],
    ["https://editor.example", 200, "PACKAGE_INTEGRITY_FAILED"],
    ["https://other.example", 200, "MANIFEST_INVALID"],
  ])(
    "checks the regional archive from %s (%s)",
    async (origin, status, code) => {
      const downloadUrl = `${origin}/downloads/mcp/analog-canvas-mcp-server-1.2.3.tgz`;
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url) =>
          String(url).endsWith("mcp-manifest.json")
            ? Response.json({
                format: "analog-canvas-mcp-bootstrap-v1",
                version: "1.2.3",
                requirements: { node: ">=24.0.0" },
                distribution: { downloadUrl, sha256: "a".repeat(64) },
              })
            : new Response("unverified bytes", {
                status,
                headers: { location: "https://other.example/package.tgz" },
              }),
        );
      try {
        await expect(
          installMcp(["--origin", "https://editor.example"]),
        ).rejects.toMatchObject({
          diagnostic: { code, nextAction: "stop" },
        });
        if (code === "MANIFEST_INVALID")
          expect(fetchMock).toHaveBeenCalledTimes(1);
        else
          expect(fetchMock).toHaveBeenNthCalledWith(
            2,
            downloadUrl,
            expect.objectContaining({ redirect: "manual" }),
          );
      } finally {
        fetchMock.mockRestore();
      }
    },
  );
  it("installs verified bytes, backs up host settings, launches offline through Homebrew's opt link and leaves settings intact on failed update", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-install-"));
    const fetchMock = vi.spyOn(globalThis, "fetch");
    try {
      const source = join(directory, "package", "bin");
      const codex = join(directory, "host");
      await mkdir(source, { recursive: true });
      await mkdir(codex);
      await writeFile(
        join(source, "analog-canvas-mcp.mjs"),
        `import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
const m=JSON.parse(line); if(!m.id)continue;
const result=m.method==='initialize'?{serverInfo:{name:'analog-canvas',version:'1.2.3'}}:{tools:['connect','connection_status','get_context','simulation'].map(name=>({name}))};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
}`,
      );
      await writeFile(
        join(source, "analog-canvas-headless.mjs"),
        "export const headless = true;\n",
      );
      await copyFile(LAUNCHER, join(source, "analog-canvas-launcher.mjs"));
      const bundledSkill = join(
        directory,
        "package",
        "skills",
        "canvas-review",
      );
      await mkdir(join(bundledSkill, "agents"), { recursive: true });
      await writeFile(
        join(bundledSkill, "SKILL.md"),
        "Bundled review guidance\n",
      );
      await writeFile(
        join(bundledSkill, "agents", "openai.yaml"),
        "policy:\n  allow_implicit_invocation: false\n",
      );
      const archive = join(directory, "fixture.tgz");
      // Relative names: either Windows tar reads them, as it must the
      // archive the installer pipes to it.
      execFileSync("tar", ["-czf", "fixture.tgz", "package"], {
        cwd: directory,
        windowsHide: true,
      });
      const bytes = await readFile(archive);
      const manifest = {
        format: "analog-canvas-mcp-bootstrap-v1",
        version: "1.2.3",
        requirements: { node: ">=24.0.0" },
        distribution: {
          downloadUrl: `${launch.env.ANALOG_CANVAS_API_URL}/downloads/mcp/analog-canvas-mcp-server-1.2.3.tgz`,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      };
      fetchMock.mockImplementation(async (url) =>
        String(url).endsWith("mcp-manifest.json")
          ? Response.json({
              ...manifest,
              distribution: {
                ...manifest.distribution,
                downloadUrl: manifest.distribution.downloadUrl.replace(
                  launch.env.ANALOG_CANVAS_API_URL,
                  new URL(String(url)).origin,
                ),
              },
            })
          : new Response(bytes),
      );
      const original =
        'model = "keep"\n[mcp_servers.other]\ncommand = "unrelated"\n';
      const config = join(codex, "config.toml");
      await writeFile(config, original);
      // Homebrew runs Node from a versioned Cellar directory that the next
      // `brew upgrade` removes; the host launches it through the formula's
      // `opt` link, which follows upgrades.
      const brew = join(directory, "brew");
      const cellarNode = join(
        brew,
        "Cellar",
        "node",
        "25.8.1_1",
        "bin",
        "node",
      );
      await mkdir(dirname(cellarNode), { recursive: true });
      // The core offline installation contract also runs on Windows,
      // whose executable naming and symlink privileges differ from Homebrew.
      const node = process.platform === "win32" ? process.execPath : cellarNode;
      if (process.platform !== "win32") {
        await symlink(process.execPath, cellarNode);
        await mkdir(join(brew, "opt"));
        await symlink(
          join("..", "Cellar", "node", "25.8.1_1"),
          join(brew, "opt", "node"),
          "dir",
        );
      }
      const installed = await installMcp(
        [
          "--origin",
          launch.env.ANALOG_CANVAS_API_URL,
          "--host",
          "codex",
          "--archive",
          archive,
        ],
        { home: directory, codex, execPath: node },
      );
      expect(installed.launch.command).toBe(
        process.platform === "win32"
          ? process.execPath
          : join(brew, "opt", "node", "bin", "node"),
      );
      expect(installed.hostLoaded).toBe(false);
      expect(installed).toMatchObject({
        stage: "host-loading",
        nextAction: "verify-host-tools",
      });
      // Hosts launch the shared launcher, which follows this site's pointer.
      const root = join(directory, ".analog-canvas", "mcp");
      expect(installed.launch.args).toEqual([join(root, "launcher.mjs")]);
      expect(
        await pointer(directory, launch.env.ANALOG_CANVAS_API_URL, "current"),
      ).toEqual({ version: "1.2.3", sha256: manifest.distribution.sha256 });
      // Local mode's headless workspace lands beside the adapter it loads from.
      expect(
        await readFile(
          join(
            root,
            "store",
            `1.2.3-${manifest.distribution.sha256.slice(0, 12)}`,
            "analog-canvas-headless.mjs",
          ),
          "utf8",
        ),
      ).toBe("export const headless = true;\n");
      expect(await readFile(installed.backupPath!, "utf8")).toBe(original);
      let configured = await readFile(config, "utf8");
      expect(configured).toContain(original.trim());
      expect(configured).toContain(launch.env.ANALOG_CANVAS_API_URL);
      expect(configured).toContain(
        `command = ${JSON.stringify(installed.launch.command)}`,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // Installing a second Editor must preserve the first one's launch.
      const local = await installMcp(
        ["--origin", "http://localhost:18082", "--host", "codex"],
        { home: directory, codex },
      );
      const both = await readFile(config, "utf8");
      expect(both).toContain(configured.trim());
      expect(both).toContain("http://localhost:18082");
      // The name every host registers this site under, as its manifest does.
      expect(local.serverName).toBe(
        agentMcpServerName("http://localhost:18082"),
      );
      expect(local.serverName).not.toBe(installed.serverName);
      expect(both).toContain(local.serverName);
      expect(local.hosts.claudeCode.commands.at(-1)).toContain(
        `claude mcp add ${local.serverName} --scope user --env ANALOG_CANVAS_API_URL=http://localhost:18082 -- `,
      );
      expect(local.hosts.claudeCode.commands.at(-1)).toContain(
        local.launch.args[0],
      );
      const localBlock = both.slice(configured.trimEnd().length).trim();
      await installMcp(
        ["--origin", launch.env.ANALOG_CANVAS_API_URL + "/", "--host", "codex"],
        { home: directory, codex },
      );
      configured = await readFile(config, "utf8");
      expect(configured).toContain(localBlock);
      expect(configured.match(/ANALOG_CANVAS_API_URL =/gu)).toHaveLength(2);
      expect(configured).toContain(
        local.launch.args[0]!.replaceAll("\\", "\\\\"),
      );
      const skill = join(directory, ".agents", "skills", "canvas-review");
      const skillFile = join(skill, "SKILL.md");
      await expect(readFile(skillFile, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
      const reviewArgs = [
        "--origin",
        launch.env.ANALOG_CANVAS_API_URL,
        "--host",
        "codex",
        "--skill",
        "canvas-review",
      ];
      await expect(
        installMcp(reviewArgs, { home: directory, codex }),
      ).resolves.toMatchObject({ skill: { status: "installed", path: skill } });
      expect(await readFile(skillFile, "utf8")).toBe(
        "Bundled review guidance\n",
      );
      expect(
        await readFile(join(skill, "agents", "openai.yaml"), "utf8"),
      ).toContain("allow_implicit_invocation: false");
      await expect(
        installMcp(reviewArgs, { home: directory, codex }),
      ).resolves.toMatchObject({
        skill: { status: "already-current", path: skill },
      });
      // Claude Code (the generic installation) loads the same Skill from its
      // own profile. Each refusal case: install-skill.test.ts.
      const claudeSkill = join(directory, ".claude", "skills", "canvas-review");
      const claudeArgs = [
        "--origin",
        launch.env.ANALOG_CANVAS_API_URL,
        "--host",
        "config",
        "--skill",
        "canvas-review",
      ];
      await expect(
        installMcp(claudeArgs, { home: directory, codex }),
      ).resolves.toMatchObject({
        skill: { status: "installed", path: claudeSkill },
      });
      expect(await readFile(join(claudeSkill, "SKILL.md"), "utf8")).toBe(
        "Bundled review guidance\n",
      );
      // A copy the user edited stays, and the installation says why.
      await writeFile(join(claudeSkill, "SKILL.md"), "My review guidance\n");
      await expect(
        installMcp(claudeArgs, { home: directory, codex }),
      ).rejects.toMatchObject({
        diagnostic: { stage: "skill-config", code: "SKILL_PATH_OCCUPIED" },
      });
      expect(await readFile(join(claudeSkill, "SKILL.md"), "utf8")).toBe(
        "My review guidance\n",
      );
      configured = await readFile(config, "utf8");
      expect(configured).toContain(localBlock);
      expect(configured.match(/ANALOG_CANVAS_API_URL =/gu)).toHaveLength(2);
      fetchMock.mockRejectedValue(Error("offline"));
      await expect(
        probeInstalledMcp(
          installed.launch.command,
          installed.launch.args[0]!,
          "1.2.3",
          launch.env.ANALOG_CANVAS_API_URL,
        ),
      ).resolves.toMatchObject({ toolCount: 4 });
      await expect(
        installMcp(
          ["--origin", launch.env.ANALOG_CANVAS_API_URL, "--host", "codex"],
          { home: directory, codex },
        ),
      ).rejects.toMatchObject({
        diagnostic: { stage: "manifest", code: "MANIFEST_FETCH_FAILED" },
      });
      expect(await readFile(config, "utf8")).toBe(configured);
      fetchMock.mockImplementation(async (url) =>
        String(url).endsWith("mcp-manifest.json")
          ? Response.json(manifest)
          : new Response("tampered"),
      );
      await expect(
        installMcp(
          ["--origin", launch.env.ANALOG_CANVAS_API_URL, "--host", "codex"],
          { home: directory, codex },
        ),
      ).rejects.toThrow("integrity");
      expect(await readFile(config, "utf8")).toBe(configured);
      fetchMock.mockImplementation(async (url) =>
        String(url).endsWith("mcp-manifest.json")
          ? Response.json({
              ...manifest,
              version: "1.2.4",
              distribution: {
                ...manifest.distribution,
                downloadUrl: manifest.distribution.downloadUrl.replaceAll(
                  "1.2.3",
                  "1.2.4",
                ),
              },
            })
          : new Response(bytes),
      );
      await expect(
        installMcp(
          ["--origin", launch.env.ANALOG_CANVAS_API_URL, "--host", "codex"],
          { home: directory, codex },
        ),
      ).rejects.toThrow("identity");
      expect(await readFile(config, "utf8")).toBe(configured);
    } finally {
      fetchMock.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
  it("switches a later version through the launcher without touching host registrations", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-switch-"));
    const fetchMock = vi.spyOn(globalThis, "fetch");
    try {
      const origin = launch.env.ANALOG_CANVAS_API_URL;
      const codex = join(directory, "host");
      await mkdir(codex);
      const config = join(codex, "config.toml");
      await writeFile(config, 'model = "keep"\n');
      const locations = {
        home: directory,
        codex,
        claude: join(directory, ".claude.json"),
      };
      const args = ["--origin", origin, "--host", "codex"];
      const first = await releaseArchive(directory, "1.2.3");
      serve(fetchMock, first);
      const installed = await installMcp(args, locations);
      expect(installed.backupPath).toBeDefined();
      const configured = await readFile(config, "utf8");

      const second = await releaseArchive(directory, "1.2.4");
      serve(fetchMock, second);
      const updated = await installMcp(args, locations);
      expect(updated.launch).toEqual(installed.launch);
      expect(updated.backupPath).toBeUndefined();
      expect(await readFile(config, "utf8")).toBe(configured);
      expect(await pointer(directory, origin, "current")).toEqual({
        version: "1.2.4",
        sha256: second.sha256,
      });
      expect(await pointer(directory, origin, "previous")).toEqual({
        version: "1.2.3",
        sha256: first.sha256,
      });
      await expect(
        probeInstalledMcp(
          updated.launch.command,
          updated.launch.args[0]!,
          "1.2.4",
          origin,
        ),
      ).resolves.toMatchObject({ version: "1.2.4" });

      // The same archive again reuses its bundle and keeps the previous one.
      const again = await installMcp(args, locations);
      expect(again.bundle.reused).toBe(true);
      expect(await pointer(directory, origin, "previous")).toEqual({
        version: "1.2.3",
        sha256: first.sha256,
      });
      expect(
        (
          await readdir(join(directory, ".analog-canvas", "mcp", "store"))
        ).sort(),
      ).toEqual([
        `1.2.3-${first.sha256.slice(0, 12)}`,
        `1.2.4-${second.sha256.slice(0, 12)}`,
      ]);
    } finally {
      fetchMock.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("returns the Claude Code commands that replace this site's registration and never writes Claude Code's file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-claude-"));
    const fetchMock = vi.spyOn(globalThis, "fetch");
    try {
      const origin = launch.env.ANALOG_CANVAS_API_URL;
      const serverName = agentMcpServerName(origin);
      const claude = join(directory, ".claude.json");
      const locations = { home: directory, codex: directory, claude };
      const args = ["--origin", origin, "--host", "config"];
      serve(fetchMock, await releaseArchive(directory, "1.2.3"));

      const missing = await installMcp(args, locations);
      const add = `claude mcp add ${serverName} --scope user --env ANALOG_CANVAS_API_URL=${origin} -- `;
      expect(missing.hosts.claudeCode.registration).toBe("missing");
      expect(missing.hosts.claudeCode.commands).toHaveLength(1);
      expect(missing.hosts.claudeCode.commands[0]).toContain(add);
      expect(missing.hosts.claudeCode.commands[0]).toContain(
        missing.launch.args[0],
      );

      const outdated = `${JSON.stringify({
        mcpServers: {
          other: { type: "stdio", command: "other" },
          [serverName]: {
            type: "stdio",
            command: "node",
            args: ["C:\\old\\analog-canvas-mcp.mjs"],
            env: { ANALOG_CANVAS_API_URL: origin },
          },
        },
      })}\n`;
      await writeFile(claude, outdated);
      const replace = await installMcp(args, locations);
      expect(replace.hosts.claudeCode).toEqual({
        registration: "replace",
        commands: [
          `claude mcp remove ${serverName} --scope user`,
          missing.hosts.claudeCode.commands[0],
        ],
      });
      expect(await readFile(claude, "utf8")).toBe(outdated);

      await writeFile(
        claude,
        JSON.stringify({
          mcpServers: {
            [serverName]: {
              type: "stdio",
              command: replace.launch.command,
              args: replace.launch.args,
              env: { ANALOG_CANVAS_API_URL: origin },
            },
          },
        }),
      );
      await expect(installMcp(args, locations)).resolves.toMatchObject({
        hosts: { claudeCode: { registration: "current", commands: [] } },
      });
    } finally {
      fetchMock.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  /**
   * A machine from before the launcher (#2816): `<version>-<sha12>-<uuid>`
   * directories, a legacy `analog-canvas` and another site's registration in
   * Claude Code, and Codex still running a directory for this site.
   */
  async function legacyMachine(directory: string) {
    const origin = launch.env.ANALOG_CANVAS_API_URL;
    const other = "https://analog-canvas.tokenzhang.com";
    const root = join(directory, ".analog-canvas", "mcp");
    const dirs = {
      legacyName: "0.17.19-747203931efc-27c092d1-8f86-43cc-a3d8-fc04cb75b5d6",
      codex: "0.17.116-10a557c64191-28ff6d85-1ca4-493d-bb8b-ca33a47f01d2",
      otherOrigin: "0.17.138-05232e36796d-61c6d7c5-614d-452b-a71b-29c77c61337e",
      unreferenced:
        "0.17.100-0123456789ab-00000000-0000-4000-8000-000000000000",
      local: "0.15.10-f6a3db439516-local",
    };
    for (const name of Object.values(dirs)) {
      await mkdir(join(root, name), { recursive: true });
      await writeFile(
        join(root, name, "analog-canvas-mcp.mjs"),
        "x".repeat(100),
      );
    }
    await mkdir(join(root, dirs.unreferenced, "nested"));
    await writeFile(
      join(root, dirs.unreferenced, "nested", "package.tgz"),
      "y".repeat(400),
    );
    const entry = (name: string) => join(root, name, "analog-canvas-mcp.mjs");
    const claude = join(directory, ".claude.json");
    await writeFile(
      claude,
      `${JSON.stringify(
        {
          mcpServers: {
            other: { type: "stdio", command: "other" },
            "analog-canvas": {
              type: "stdio",
              command: "cmd",
              args: ["/c", "node", entry(dirs.legacyName)],
              env: { ANALOG_CANVAS_API_URL: other },
            },
            [agentMcpServerName(other)]: {
              type: "stdio",
              command: "node",
              args: [entry(dirs.otherOrigin)],
              env: { ANALOG_CANVAS_API_URL: other },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const codex = join(directory, "codex");
    await mkdir(codex);
    const name = agentMcpServerName(origin);
    await writeFile(
      join(codex, "config.toml"),
      [
        'model = "keep"',
        "",
        `[mcp_servers.${name}]`,
        'command = "node"',
        `args = [${JSON.stringify(entry(dirs.codex))}]`,
        "",
        `[mcp_servers.${name}.env]`,
        `ANALOG_CANVAS_API_URL = "${origin}"`,
        "",
      ].join("\n"),
    );
    return {
      origin,
      other,
      root,
      dirs,
      locations: { home: directory, codex, claude },
      configs: async () => [
        await readFile(claude, "utf8"),
        await readFile(join(codex, "config.toml"), "utf8"),
      ],
    };
  }

  it("lists legacy, other-site and pre-launcher registrations with their commands and sizes pre-launcher directories, changing nothing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-legacy-"));
    const fetchMock = vi.spyOn(globalThis, "fetch");
    try {
      const machine = await legacyMachine(directory);
      const { origin, other, root, dirs } = machine;
      const before = await machine.configs();
      serve(fetchMock, await releaseArchive(directory, "1.2.3"));
      const result = await installMcp(
        ["--origin", origin, "--host", "config"],
        machine.locations,
      );
      const name = agentMcpServerName(origin);
      expect(result.legacy.registrations).toEqual([
        {
          host: "claudeCode",
          name: "analog-canvas",
          kind: "legacy-name",
          origin: other,
          version: "0.17.19",
          launcher: false,
          commands: ["claude mcp remove analog-canvas --scope user"],
        },
        {
          host: "claudeCode",
          name: agentMcpServerName(other),
          kind: "other-origin",
          origin: other,
          version: "0.17.138",
          launcher: false,
          commands: [
            `claude mcp remove ${agentMcpServerName(other)} --scope user`,
          ],
        },
        {
          host: "codex",
          name,
          kind: "not-launcher",
          origin,
          version: "0.17.116",
          launcher: false,
          commands: [
            `codex mcp remove ${name}`,
            expect.stringContaining(
              `codex mcp add ${name} --env ANALOG_CANVAS_API_URL=${origin} -- `,
            ),
          ],
        },
      ]);
      expect(result.legacy.registrations[2]!.commands[1]).toContain(
        result.launch.args[0],
      );
      expect(result.legacy.directories).toEqual({
        count: 4,
        bytes: 800,
        referenced: [dirs.codex, dirs.otherOrigin, dirs.legacyName]
          .map((name) => join(root, name))
          .sort(),
      });
      expect(result.legacy).not.toHaveProperty("pruned");
      expect(await machine.configs()).toEqual(before);
      for (const name of Object.values(dirs))
        await expect(readdir(join(root, name))).resolves.toBeDefined();
    } finally {
      fetchMock.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("prunes only pre-launcher directories no host configuration references, after this site's registration moves", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-prune-"));
    const fetchMock = vi.spyOn(globalThis, "fetch");
    try {
      const machine = await legacyMachine(directory);
      const { origin, other, root, dirs } = machine;
      const [claudeBefore] = await machine.configs();
      serve(fetchMock, await releaseArchive(directory, "1.2.3"));
      const result = await installMcp(
        ["--origin", origin, "--prune-legacy", "--host", "codex"],
        machine.locations,
      );
      // Codex now runs the launcher, so its old directory is free.
      expect(result.legacy.registrations.map((entry) => entry.name)).toEqual([
        "analog-canvas",
        agentMcpServerName(other),
      ]);
      // It says what it read and what it deleted: another host's
      // registration of a deleted directory stops working.
      expect(result.legacy.hostsRead).toEqual(["claudeCode", "codex"]);
      expect(result.legacy.pruned).toEqual({
        count: 2,
        bytes: 600,
        deleted: [dirs.codex, dirs.unreferenced]
          .map((name) => join(root, name))
          .sort(),
        failed: [],
      });
      expect((await readdir(root)).sort()).toEqual(
        [
          dirs.legacyName,
          dirs.otherOrigin,
          dirs.local,
          "launcher.mjs",
          "origins",
          "store",
        ].sort(),
      );
      expect((await machine.configs())[0]).toBe(claudeBefore);

      // Nothing is left to prune; the referenced directories still stay.
      const again = await installMcp(
        ["--origin", origin, "--host", "codex", "--prune-legacy"],
        machine.locations,
      );
      expect(again.legacy.directories).toMatchObject({ count: 2 });
      expect(again.legacy.pruned).toEqual({
        count: 0,
        bytes: 0,
        deleted: [],
        failed: [],
      });
    } finally {
      fetchMock.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("prunes nothing when a host configuration exists but cannot be read", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-prune-unread-"));
    const fetchMock = vi.spyOn(globalThis, "fetch");
    try {
      const machine = await legacyMachine(directory);
      // A directory where Claude Code's file belongs fails every read.
      const claude = join(directory, "claude-unreadable");
      await mkdir(claude);
      serve(fetchMock, await releaseArchive(directory, "1.2.3"));
      const result = await installMcp(
        ["--origin", machine.origin, "--host", "config", "--prune-legacy"],
        { ...machine.locations, claude },
      );
      expect(result.hosts.claudeCode.registration).toBe("unknown");
      expect(result.legacy.pruned).toEqual({
        count: 0,
        bytes: 0,
        deleted: [],
        failed: [],
        skipped: "HOST_CONFIG_UNREADABLE",
      });
      expect(result.legacy.directories.count).toBe(4);
    } finally {
      fetchMock.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("reads every Codex string and env form, entries without an origin, Claude Code local scope and pass-through arguments", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-legacy-forms-"));
    const fetchMock = vi.spyOn(globalThis, "fetch");
    try {
      const machine = await legacyMachine(directory);
      const { origin, other, root, dirs } = machine;
      const name = agentMcpServerName(origin);
      const entry = (dir: string) => join(root, dir, "analog-canvas-mcp.mjs");
      await writeFile(
        join(machine.locations.codex, "config.toml"),
        [
          `[mcp_servers."analog-canvas"]`,
          `command = 'node'`,
          "args = [",
          `  '${entry(dirs.legacyName)}',`,
          "]",
          `env = { ANALOG_CANVAS_API_URL = "${other}" }`,
          "",
          // No variable: the adapter binds to the default (overseas) site.
          `[mcp_servers.${agentMcpServerName(other)}]`,
          `args = [${JSON.stringify(entry(dirs.otherOrigin))}]`,
          "",
          `[mcp_servers.'${name}']`,
          `args = [${JSON.stringify(entry(dirs.codex))}, "--local"]`,
          `[mcp_servers.'${name}'.env]`,
          `"ANALOG_CANVAS_API_URL" = "${origin}/"`,
          "",
        ].join("\n"),
      );
      const project = join(directory, "my project");
      await writeFile(
        machine.locations.claude,
        JSON.stringify({
          projects: {
            [project]: {
              mcpServers: {
                "analog-canvas": {
                  command: "node",
                  args: [entry(dirs.legacyName)],
                  env: { ANALOG_CANVAS_API_URL: other },
                },
              },
            },
          },
        }),
      );
      serve(fetchMock, await releaseArchive(directory, "1.2.3"));
      const result = await installMcp(
        ["--origin", origin, "--host", "config"],
        machine.locations,
      );
      expect(result.legacy.registrations).toEqual([
        {
          host: "claudeCode",
          name: "analog-canvas",
          project,
          kind: "legacy-name",
          origin: other,
          version: "0.17.19",
          launcher: false,
          commands: [
            `cd "${project}"`,
            "claude mcp remove analog-canvas --scope local",
          ],
        },
        {
          host: "codex",
          name: "analog-canvas",
          kind: "legacy-name",
          origin: other,
          version: "0.17.19",
          launcher: false,
          commands: ["codex mcp remove analog-canvas"],
        },
        {
          host: "codex",
          name: agentMcpServerName(other),
          kind: "other-origin",
          origin: other,
          version: "0.17.138",
          launcher: false,
          commands: [`codex mcp remove ${agentMcpServerName(other)}`],
        },
        {
          host: "codex",
          name,
          kind: "not-launcher",
          origin,
          version: "0.17.116",
          launcher: false,
          commands: [
            `codex mcp remove ${name}`,
            expect.stringMatching(/launcher\.mjs"? --local$/u),
          ],
        },
      ]);
    } finally {
      fetchMock.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses a repeated --prune-legacy before any download", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    try {
      await expect(
        installMcp([
          "--origin",
          "https://editor.example",
          "--prune-legacy",
          "--prune-legacy",
        ]),
      ).rejects.toMatchObject({
        diagnostic: { stage: "arguments", code: "INSTALL_ARGUMENTS_INVALID" },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("keeps the working launch when a new launcher fails, and never replaces a newer launcher with an older one", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-launcher-"));
    const fetchMock = vi.spyOn(globalThis, "fetch");
    try {
      const origin = launch.env.ANALOG_CANVAS_API_URL;
      const locations = {
        home: directory,
        codex: directory,
        claude: join(directory, ".claude.json"),
      };
      const args = ["--origin", origin, "--host", "codex"];
      const first = await releaseArchive(directory, "1.2.3");
      serve(fetchMock, first);
      const installed = await installMcp(args, locations);
      const launcher = installed.launch.args[0]!;
      const working = await readFile(launcher, "utf8");
      const config = await readFile(join(directory, "config.toml"), "utf8");

      serve(
        fetchMock,
        await releaseArchive(
          directory,
          "1.2.4",
          "export const LAUNCHER_REVISION = 9;\nthrow new Error('broken launcher');\n",
        ),
      );
      await expect(installMcp(args, locations)).rejects.toMatchObject({
        diagnostic: { stage: "launcher", code: "LAUNCHER_PROBE_FAILED" },
      });
      expect(await readFile(launcher, "utf8")).toBe(working);
      expect(await pointer(directory, origin, "current")).toEqual({
        version: "1.2.3",
        sha256: first.sha256,
      });
      expect(await readFile(join(directory, "config.toml"), "utf8")).toBe(
        config,
      );

      serve(
        fetchMock,
        await releaseArchive(
          directory,
          "1.2.5",
          working.replace("LAUNCHER_REVISION = 1;", "LAUNCHER_REVISION = 0;"),
        ),
      );
      await installMcp(args, locations);
      expect(await readFile(launcher, "utf8")).toBe(working);
      expect(await pointer(directory, origin, "current")).toMatchObject({
        version: "1.2.5",
      });
    } finally {
      fetchMock.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("reports an unsupported runtime before any download", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      process.versions,
      "node",
    )!;
    const fetchMock = vi.spyOn(globalThis, "fetch");
    Object.defineProperty(process.versions, "node", {
      ...descriptor,
      value: "22.16.0",
    });
    try {
      await expect(
        installMcp(["--origin", "https://editor.example"]),
      ).rejects.toMatchObject({
        diagnostic: {
          stage: "runtime",
          code: "NODE_VERSION_UNSUPPORTED",
          nextAction: "use-http-kit",
          evidence: { actual: "22.16.0", required: ">=24.0.0" },
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process.versions, "node", descriptor);
      fetchMock.mockRestore();
    }
  });
  it("keeps a Node path unless Homebrew's opt link names the same binary", async () => {
    for (const path of [
      "/usr/local/bin/node",
      "C:\\node\\node.exe",
      "/nonexistent/Cellar/node/1.0.0/bin/node",
    ])
      expect(stableNodeExecutable(path)).toBe(path);
    // An older Cellar Node still running after the formula moved on keeps
    // its own path: the host runs exactly the Node the probe checked.
    const brew = await mkdtemp(join(tmpdir(), "icm-mcp-brew-"));
    try {
      for (const version of ["24.1.0", "25.0.0"]) {
        await mkdir(join(brew, "Cellar", "node", version, "bin"), {
          recursive: true,
        });
        await writeFile(
          join(brew, "Cellar", "node", version, "bin", "node"),
          "",
        );
      }
      await mkdir(join(brew, "opt"));
      await symlink(
        process.platform === "win32"
          ? join(brew, "Cellar", "node", "25.0.0")
          : join("..", "Cellar", "node", "25.0.0"),
        join(brew, "opt", "node"),
        process.platform === "win32" ? "junction" : "dir",
      );
      // The resolver recognizes POSIX Homebrew paths; forward slashes also
      // let Windows execute the real filesystem-resolution contract.
      const older = join(
        brew,
        "Cellar",
        "node",
        "24.1.0",
        "bin",
        "node",
      ).replaceAll("\\", "/");
      expect(stableNodeExecutable(older)).toBe(older);
      expect(
        stableNodeExecutable(
          join(brew, "Cellar", "node", "25.0.0", "bin", "node").replaceAll(
            "\\",
            "/",
          ),
        ),
      ).toBe(join(brew, "opt", "node", "bin", "node"));
    } finally {
      await rm(brew, { recursive: true, force: true });
    }
  });
  it("preserves unrelated servers, host settings and env while replacing multiline npx args", () => {
    const original =
      'model = "keep"\n[mcp_servers.other]\ncommand = "keep"\n[mcp_servers."analog-canvas"]\ncommand = "npx"\nargs = [\n  "old",\n]\nstartup_timeout_sec = 50\n[mcp_servers."analog-canvas".env]\nCUSTOM = "keep"\nANALOG_CANVAS_API_URL = "https://old.example"\n';
    const result = codexMcpConfig(original, "analog-canvas", launch);
    expect(result).toContain(
      'model = "keep"\n[mcp_servers.other]\ncommand = "keep"',
    );
    expect(result).toContain('CUSTOM = "keep"');
    expect(result).toContain("startup_timeout_sec = 50");
    expect(result).toContain(`args = ${JSON.stringify(launch.args)}`);
    expect(result).not.toContain('"npx"');
    expect(codexMcpConfig(result, "analog-canvas", launch)).toBe(result);
  });
  it("refuses ambiguous duplicate config and preserves literal table names", () => {
    expect(() =>
      codexMcpConfig(
        '[mcp_servers.analog-canvas]\n[mcp_servers."analog-canvas"]',
        "analog-canvas",
        launch,
      ),
    ).toThrow("duplicate");
    expect(
      codexMcpConfig(
        "[mcp_servers.'analog-canvas']\ncommand = 'npx'\n",
        "analog-canvas",
        launch,
      ).match(/\[mcp_servers\.'analog-canvas'\]/gu),
    ).toHaveLength(1);
  });
  it("keeps the per-origin registration names Codex installs already use (#2020)", () => {
    for (const origin of [
      "https://analog-canvas.tokenzhang.com",
      "http://localhost:18082",
    ])
      expect(agentMcpServerName(installationOrigin(`${origin}/`))).toBe(
        `analog-canvas-${createHash("sha256").update(origin).digest("hex").slice(0, 16)}`,
      );
  });
  it("does not confuse environments or accept credentials in origins", () => {
    expect(
      installationOrigin("https://analog-canvas-preview.tokenzhang.com/"),
    ).toBe(launch.env.ANALOG_CANVAS_API_URL);
    for (const url of [
      "http://remote.example",
      "https://u:p@example.com",
      "https://example.com/path",
      "https://example.com/?token=secret",
    ])
      expect(() => installationOrigin(url)).toThrow(
        "Use an exact HTTPS server origin",
      );
    expect(installationOrigin("http://localhost:5173")).toBe(
      "http://localhost:5173",
    );
  });
  it("rejects digest tampering and arbitrary distribution URLs", () => {
    const bytes = Buffer.from("bundle");
    const sha = createHash("sha256").update(bytes).digest("hex");
    expect(() => verifyInstallationBytes(bytes, sha)).not.toThrow();
    expect(() => verifyInstallationBytes(Buffer.from("changed"), sha)).toThrow(
      "integrity",
    );
    expect(() =>
      installationDeclaration(
        {
          format: "analog-canvas-mcp-bootstrap-v1",
          version: "1.0.0",
          requirements: { node: ">=24.0.0" },
          distribution: {
            downloadUrl: "https://other.example/file",
            sha256: sha,
          },
        },
        "https://editor.example",
      ),
    ).toThrow("distribution");
    expect(MCP_SERVER_VERSION).toBe(AGENT_MCP_VERSION);
  });
  it("performs actual stdio handshake and tool listing without a server; rejects stale runtime version", async () => {
    const directory = await mkdtemp(join(tmpdir(), "icm-mcp-probe-"));
    try {
      const file = join(directory, "probe.mjs");
      await writeFile(
        file,
        `import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
 const m=JSON.parse(line); if(!m.id) continue;
 const result=m.method==='initialize'?{serverInfo:{name:'analog-canvas',version:'1.2.3'}}:{tools:['connect','connection_status','get_context','simulation'].map(name=>({name}))};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
}`,
      );
      await expect(
        probeInstalledMcp(process.execPath, file, "1.2.3"),
      ).resolves.toEqual({ version: "1.2.3", toolCount: 4 });
      await expect(
        probeInstalledMcp(process.execPath, file, "1.2.4"),
      ).rejects.toMatchObject({
        diagnostic: {
          stage: "local-probe",
          code: "MCP_IDENTITY_MISMATCH",
          nextAction: "stop",
        },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
