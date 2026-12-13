import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentMcpServerName } from "@icm/agent-adapter";
import { probeInstalledMcp } from "./installation-probe.js";

const LAUNCHER = fileURLToPath(
  new URL("../launcher/analog-canvas-launcher.mjs", import.meta.url),
);

/** A bundle that answers the MCP handshake as `version`. */
function handshake(version: string) {
  return `import readline from 'node:readline';
globalThis.analogCanvasLauncher?.started();
for await (const line of readline.createInterface({input:process.stdin})) {
const m=JSON.parse(line); if(!m.id)continue;
const result=m.method==='initialize'?{serverInfo:{name:'analog-canvas',version:${JSON.stringify(version)}}}:{tools:['connect','connection_status','get_context','simulation'].map(name=>({name}))};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
}`;
}

/** A bundle that prints its arguments and what the launcher told it. */
const ECHO = `globalThis.analogCanvasLauncher?.started();
process.stdout.write(JSON.stringify({argv:process.argv.slice(2),launcher:globalThis.analogCanvasLauncher})+'\\n');`;

/** Runs the launcher to completion with stdin closed. */
function run(
  launcher: string,
  args: string[],
  env: Record<string, string | undefined>,
) {
  const environment = { ...process.env, ...env };
  for (const [key, value] of Object.entries(env))
    if (value === undefined) delete environment[key];
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [launcher, ...args], {
        env: environment,
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end();
    },
  );
}

const failures = (root: string, origin: string) =>
  readFile(
    join(root, "origins", agentMcpServerName(origin), "failed.json"),
    "utf8",
  ).then(JSON.parse, () => []);

/** An installation root holding the launcher, a store and pointers. */
async function installation() {
  const root = await mkdtemp(join(tmpdir(), "icm-mcp-launcher-"));
  const launcher = join(root, "launcher.mjs");
  await copyFile(LAUNCHER, launcher);
  return {
    root,
    launcher,
    async bundle(version: string, source = handshake(version)) {
      const sha256 = createHash("sha256").update(source).digest("hex");
      const directory = join(
        root,
        "store",
        `${version}-${sha256.slice(0, 12)}`,
      );
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "analog-canvas-mcp.mjs"), source);
      return { version, sha256 };
    },
    async point(
      origin: string,
      name: "current" | "previous",
      release: { version: string; sha256: string },
    ) {
      const directory = join(root, "origins", agentMcpServerName(origin));
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, `${name}.json`), JSON.stringify(release));
    },
  };
}

describe("MCP launcher", () => {
  it("runs the version its origin's current pointer names", async () => {
    const local = await installation();
    try {
      const overseas = "https://analog-canvas.example";
      const regional = "https://analog-canvas.example.cn";
      await local.point(overseas, "current", await local.bundle("1.2.3"));
      await local.point(regional, "current", await local.bundle("1.2.4"));
      await expect(
        probeInstalledMcp(process.execPath, local.launcher, "1.2.3", overseas),
      ).resolves.toEqual({ version: "1.2.3", toolCount: 4 });
      await expect(
        probeInstalledMcp(process.execPath, local.launcher, "1.2.4", regional),
      ).resolves.toEqual({ version: "1.2.4", toolCount: 4 });
    } finally {
      await rm(local.root, { recursive: true, force: true });
    }
  });

  it("falls back to the previous version when the current one fails to load, and records the failure; a probe does neither", async () => {
    const local = await installation();
    try {
      const origin = "https://analog-canvas.example";
      const broken = await local.bundle("1.2.4", "export const = ;\n");
      await local.point(origin, "current", broken);
      await local.point(origin, "previous", await local.bundle("1.2.3", ECHO));
      // A probe checks only the current version and leaves no record, so a
      // launcher being tried cannot mark a version as failed (#2815).
      const probe = await run(local.launcher, [], {
        ANALOG_CANVAS_API_URL: origin,
        ANALOG_CANVAS_MCP_PROBE: "1",
      });
      expect(probe.code).not.toBe(0);
      expect(probe.stdout).toBe("");
      expect(await failures(local.root, origin)).toEqual([]);
      const store = join(local.root, "store");
      expect(
        await readdir(join(store, `1.2.4-${broken.sha256.slice(0, 12)}`)),
      ).not.toContain("leases");
      // The adapter a launch falls back to learns which version failed.
      const { code, stdout } = await run(local.launcher, [], {
        ANALOG_CANVAS_API_URL: origin,
      });
      expect(code).toBe(0);
      expect(JSON.parse(stdout).launcher).toMatchObject({
        origin,
        serverName: agentMcpServerName(origin),
        loaded: { pointer: "previous", version: "1.2.3" },
        fallback: { from: { version: "1.2.4", sha256: broken.sha256 } },
      });
      expect(await failures(local.root, origin)).toEqual([
        expect.objectContaining({ version: "1.2.4", sha256: broken.sha256 }),
      ]);
    } finally {
      await rm(local.root, { recursive: true, force: true });
    }
  });

  it("passes every argument through and reads the overseas site's pointers when no origin is set", async () => {
    const local = await installation();
    try {
      await local.point(
        "https://analog-canvas.tokenzhang.com",
        "current",
        await local.bundle("1.2.3", ECHO),
      );
      const args = ["--local", "C:\\My Designs\\amp", "--http", "batch"];
      const { code, stdout } = await run(local.launcher, args, {
        ANALOG_CANVAS_API_URL: undefined,
      });
      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({
        argv: args,
        launcher: {
          origin: "https://analog-canvas.tokenzhang.com",
          loaded: { pointer: "current", version: "1.2.3" },
        },
      });
    } finally {
      await rm(local.root, { recursive: true, force: true });
    }
  });

  it("does not overwrite a repair transaction when startup fails", async () => {
    const local = await installation();
    try {
      const origin = "https://analog-canvas.example";
      const working = await local.bundle("1.2.3", ECHO);
      const candidate = await local.bundle(
        "1.2.4",
        'throw Error("startup failed")',
      );
      await local.point(origin, "previous", working);
      await local.point(origin, "current", candidate);
      const site = join(local.root, "origins", agentMcpServerName(origin));
      await writeFile(
        join(site, "update.lock"),
        JSON.stringify({ pid: process.pid }),
      );
      const result = await run(local.launcher, [], {
        ANALOG_CANVAS_API_URL: origin,
      });
      expect(JSON.parse(result.stdout).launcher.loaded.version).toBe(
        working.version,
      );
      expect(await failures(local.root, origin)).toEqual([]);
      expect(
        JSON.parse(await readFile(join(site, "current.json"), "utf8")),
      ).toEqual(candidate);
    } finally {
      await rm(local.root, { recursive: true, force: true });
    }
  });

  it("skips a missing entry on the next launch even if someone puts a file back", async () => {
    const local = await installation();
    try {
      const origin = "https://analog-canvas.example";
      const flaky = await local.bundle("1.2.4");
      await rm(
        join(
          local.root,
          "store",
          `1.2.4-${flaky.sha256.slice(0, 12)}`,
          "analog-canvas-mcp.mjs",
        ),
      );
      await local.point(origin, "current", flaky);
      await local.point(origin, "previous", await local.bundle("1.2.3", ECHO));
      await run(local.launcher, [], { ANALOG_CANVAS_API_URL: origin });
      const first = await failures(local.root, origin);
      expect(first).toHaveLength(1);
      await run(local.launcher, [], { ANALOG_CANVAS_API_URL: origin });
      expect(await failures(local.root, origin)).toEqual(first);
      // Even a pre-quarantine adapter reads the working current pointer.
      const current = JSON.parse(
        await readFile(
          join(
            local.root,
            "origins",
            agentMcpServerName(origin),
            "current.json",
          ),
          "utf8",
        ),
      );
      expect(current.version).toBe("1.2.3");
      await writeFile(
        join(
          local.root,
          "store",
          `1.2.4-${flaky.sha256.slice(0, 12)}`,
          "analog-canvas-mcp.mjs",
        ),
        ECHO,
      );
      const { stdout } = await run(local.launcher, [], {
        ANALOG_CANVAS_API_URL: origin,
      });
      expect(JSON.parse(stdout).launcher.loaded).toMatchObject({
        pointer: "current",
        version: "1.2.3",
      });
      expect(await failures(local.root, origin)).toEqual([
        expect.objectContaining({ version: "1.2.4", sha256: flaky.sha256 }),
      ]);
    } finally {
      await rm(local.root, { recursive: true, force: true });
    }
  });

  it("holds a lease on the version a running process uses", async () => {
    const local = await installation();
    try {
      const origin = "https://analog-canvas.example";
      const release = await local.bundle(
        "1.2.3",
        `import { readdirSync } from 'node:fs';
globalThis.analogCanvasLauncher?.started();
process.stdout.write(JSON.stringify({pid:process.pid,leases:readdirSync(new URL('./leases/', import.meta.url))})+'\\n');`,
      );
      await local.point(origin, "current", release);
      const { stdout } = await run(local.launcher, [], {
        ANALOG_CANVAS_API_URL: origin,
      });
      const { pid, leases } = JSON.parse(stdout);
      expect(leases).toEqual([`${pid}.json`]);
      expect(
        await readdir(
          join(
            local.root,
            "store",
            `1.2.3-${release.sha256.slice(0, 12)}`,
            "leases",
          ),
        ),
      ).toEqual([]);
    } finally {
      await rm(local.root, { recursive: true, force: true });
    }
  });

  it("keeps a version that started, so a later failure never hands the host to another one", async () => {
    const local = await installation();
    try {
      const origin = "https://analog-canvas.example";
      await local.point(
        origin,
        "current",
        await local.bundle(
          "1.2.4",
          `globalThis.analogCanvasLauncher?.started();\nprocess.stdout.write("committed");\nthrow new Error("workspace locked");\n`,
        ),
      );
      await local.point(origin, "previous", await local.bundle("1.2.3", ECHO));
      const { code, stdout, stderr } = await run(local.launcher, [], {
        ANALOG_CANVAS_API_URL: origin,
      });
      expect(code).not.toBe(0);
      expect(stdout).toBe("committed");
      expect(stderr).toContain("workspace locked");
      expect(await failures(local.root, origin)).toEqual([]);
    } finally {
      await rm(local.root, { recursive: true, force: true });
    }
  });

  it("tells the user to install when no version of its origin loads", async () => {
    const local = await installation();
    try {
      const origin = "https://analog-canvas.example";
      const missing = await run(local.launcher, [], {
        ANALOG_CANVAS_API_URL: origin,
      });
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain(`${origin}/api/agent/mcp-manifest.json`);
      await local.point(
        origin,
        "current",
        await local.bundle("1.2.4", "export const = ;\n"),
      );
      await local.point(
        origin,
        "previous",
        await local.bundle("1.2.3", "export let = ;\n"),
      );
      const broken = await run(local.launcher, [], {
        ANALOG_CANVAS_API_URL: origin,
      });
      expect(broken.code).toBe(1);
      expect(broken.stderr).toContain(`${origin}/api/agent/mcp-manifest.json`);
      expect(await failures(local.root, origin)).toHaveLength(2);
    } finally {
      await rm(local.root, { recursive: true, force: true });
    }
  });
});
