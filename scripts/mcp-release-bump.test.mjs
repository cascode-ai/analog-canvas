import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = join(import.meta.dirname, "mcp-release-bump.mjs");
const roots = [];
// What a Publish MCP signature looks like; these tests never verify it.
const SIGNATURE = {
  algorithm: "ed25519",
  keyId: "0123456789abcdef",
  value: "c2ln",
};

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/**
 * Fixture layout mirrors the repository: the distribution declaration owns
 * the release identity and the workspace package version follows it.
 */
function fixture({
  version = "0.15.6",
  buildPlatform = process.platform,
  sha256 = "a".repeat(64),
  signature,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "icm-mcp-bump-"));
  roots.push(root);
  const configPath = join(root, "config/agent-mcp-distribution.json");
  const workspacePath = join(root, "apps/mcp-server/package.json");
  mkdirSync(join(root, "config"), { recursive: true });
  mkdirSync(join(root, "apps/mcp-server"), { recursive: true });
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        name: "analog-canvas",
        version,
        node: ">=24.0.0",
        packageName: "@analog-canvas/mcp-server",
        binaryName: "analog-canvas-mcp",
        npmPublished: false,
        release: {
          buildPlatform,
          repository: "cascode-ai/analog-canvas",
          tag: `mcp-v${version}`,
          asset: `analog-canvas-mcp-server-${version}.tgz`,
          sha256,
          ...(signature ? { signature } : {}),
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    workspacePath,
    `${JSON.stringify({ name: "@icm/mcp-server", version: "0.15.0" }, null, 2)}\n`,
  );
  return { root, configPath, workspacePath };
}

function run(root, args) {
  try {
    return {
      code: 0,
      output: execFileSync(
        process.execPath,
        [
          script,
          ...args,
          // The script resolves its defaults from its own location, so point
          // it at the fixture explicitly instead of trusting cwd.
          "--config",
          join(root, "config/agent-mcp-distribution.json"),
          "--workspace-package",
          join(root, "apps/mcp-server/package.json"),
        ],
        { cwd: root, encoding: "utf8", stdio: "pipe" },
      ),
    };
  } catch (error) {
    return { code: error.status, output: String(error.stderr) };
  }
}

function writeBuild(root, assetName, digest) {
  const buildDir = join(root, "output/mcp");
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(join(buildDir, "SHA256SUMS.txt"), `${digest}  ${assetName}\n`);
  return buildDir;
}

describe("mcp-release-bump --version", () => {
  it("accepts the argument separator forwarded by pnpm scripts", () => {
    const { root, configPath } = fixture();
    expect(run(root, ["--", "--version", "0.15.7"]).code).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).version).toBe("0.15.7");
  });
  it("rewrites the release identity, clears the digest, and syncs the workspace package", () => {
    const { root, configPath, workspacePath } = fixture({
      signature: SIGNATURE,
    });
    const { code, output } = run(root, ["--version", "0.15.7"]);
    expect(code).toBe(0);
    const distribution = JSON.parse(readFileSync(configPath, "utf8"));
    expect(distribution.version).toBe("0.15.7");
    expect(distribution.release.tag).toBe("mcp-v0.15.7");
    expect(distribution.release.asset).toBe(
      "analog-canvas-mcp-server-0.15.7.tgz",
    );
    // An unstamped declaration must stay red in the distribution check.
    expect(distribution.release.sha256).toBe("");
    expect(distribution.release.signature).toBe(undefined);
    expect(JSON.parse(readFileSync(workspacePath, "utf8")).version).toBe(
      "0.15.7",
    );
    expect(output).toContain("--from-ci-artifact");
    // The file formatting stays stable.
    const text = readFileSync(configPath, "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text).toContain('  "release": {');
  });

  it.each([
    [
      "the current version",
      "0.15.7",
      ["--version", "0.15.7"],
      /already declares/su,
    ],
    ["a non-semver version", "0.15.6", ["--version", "next"], /plain semver/su],
    ["no mode", "0.15.6", [], /exactly one mode/su],
    [
      "two modes",
      "0.15.6",
      ["--version", "0.15.7", "--stamp"],
      /exactly one mode/su,
    ],
  ])("refuses %s", (_, version, args, message) => {
    const { root } = fixture({ version });
    expect(run(root, args).output).toMatch(message);
  });
});

describe("mcp-release-bump --stamp", () => {
  it("writes the built digest for the declared asset, unsigned", () => {
    const { root, configPath } = fixture({ sha256: "", signature: SIGNATURE });
    const digest = "b".repeat(64);
    const buildDir = writeBuild(
      root,
      "analog-canvas-mcp-server-0.15.6.tgz",
      digest,
    );
    const { code, output } = run(root, ["--stamp", "--build-dir", buildDir]);
    expect(code).toBe(0);
    const { release } = JSON.parse(readFileSync(configPath, "utf8"));
    expect(release.sha256).toBe(digest);
    // Only Publish MCP signs; the distribution check refuses this candidate.
    expect(release.signature).toBe(undefined);
    expect(output).toContain(digest);
  });

  it("refuses a build output naming another asset", () => {
    const { root } = fixture({ sha256: "" });
    const buildDir = writeBuild(
      root,
      "analog-canvas-mcp-server-0.15.5.tgz",
      "b".repeat(64),
    );
    expect(run(root, ["--stamp", "--build-dir", buildDir]).output).toMatch(
      /was not built/su,
    );
  });

  it("stamps a downloaded workflow artifact off the build platform once its tarball checks out", () => {
    // 2026-10-01: the Linux artifact was downloaded on macOS and its digest
    // copied by hand, because --stamp refused to run there.
    const otherPlatform = process.platform === "linux" ? "darwin" : "linux";
    const { root, configPath } = fixture({
      buildPlatform: otherPlatform,
      sha256: "",
    });
    const asset = "analog-canvas-mcp-server-0.15.6.tgz";
    const bytes = Buffer.from("packed on the declared platform");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const artifact = writeBuild(root, asset, digest);
    writeFileSync(join(artifact, asset), bytes);
    const signed = (identity) =>
      writeFileSync(
        join(artifact, "mcp-release-signature.json"),
        JSON.stringify({ signature: SIGNATURE, ...identity }),
      );

    // An artifact signed for another identity, or not signed, is refused.
    signed({ version: "0.15.6", sha256: "d".repeat(64) });
    expect(run(root, ["--from-ci-artifact", artifact]).output).toMatch(
      /signs 0.15.6 with SHA-256 d{64}, not/su,
    );
    rmSync(join(artifact, "mcp-release-signature.json"));
    expect(run(root, ["--from-ci-artifact", artifact]).output).toMatch(
      /holds no mcp-release-signature.json/su,
    );

    signed({ version: "0.15.6", sha256: digest });
    const { code, output } = run(root, ["--from-ci-artifact", artifact]);
    expect(code, output).toBe(0);
    const { release } = JSON.parse(readFileSync(configPath, "utf8"));
    expect(release.sha256).toBe(digest);
    expect(release.signature).toEqual(SIGNATURE);

    // A tarball that does not hash to its sums is refused, whatever the sums say.
    writeFileSync(join(artifact, asset), Buffer.from("something else"));
    const { root: other } = fixture({
      buildPlatform: otherPlatform,
      sha256: "",
    });
    expect(run(other, ["--from-ci-artifact", artifact]).output).toMatch(
      /hashes to [a-f0-9]{64}, not the/su,
    );
  });

  it("refuses to stamp off the declared build platform", () => {
    const otherPlatform = process.platform === "linux" ? "darwin" : "linux";
    const { root } = fixture({ buildPlatform: otherPlatform, sha256: "" });
    const buildDir = writeBuild(
      root,
      "analog-canvas-mcp-server-0.15.6.tgz",
      "b".repeat(64),
    );
    expect(run(root, ["--stamp", "--build-dir", buildDir]).output).toMatch(
      /declared digest comes from a/su,
    );
  });
});
