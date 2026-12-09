import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { releaseKeyId, signRelease } from "./lib/mcp-release-signature.mjs";

const script = join(import.meta.dirname, "check-mcp-distribution.mjs");
const signatures = join(import.meta.dirname, "lib/mcp-release-signature.mjs");
// A throwaway key for these fixtures; no real signing key reaches a test.
const testKey = generateKeyPairSync("ed25519");
const testPublicKey = testKey.publicKey.export({ type: "spki", format: "pem" });
const testPrivateKey = testKey.privateKey.export({
  type: "pkcs8",
  format: "pem",
});
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture({
  version = "0.15.6",
  packageVersion = version,
  minimumVersion,
  sha256 = "a".repeat(64),
  signed = {},
  signature = signRelease(
    { version: signed.version ?? version, sha256: signed.sha256 ?? sha256 },
    testPrivateKey,
  ),
  keys = [{ keyId: releaseKeyId(testPublicKey), publicKey: testPublicKey }],
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "icm-mcp-check-"));
  roots.push(root);
  mkdirSync(join(root, "scripts/lib"), { recursive: true });
  mkdirSync(join(root, "config"), { recursive: true });
  mkdirSync(join(root, "apps/mcp-server"), { recursive: true });
  copyFileSync(script, join(root, "scripts/check-mcp-distribution.mjs"));
  copyFileSync(signatures, join(root, "scripts/lib/mcp-release-signature.mjs"));
  writeFileSync(
    join(root, "config/mcp-release-keys.json"),
    `${JSON.stringify({ keys }, null, 2)}\n`,
  );
  writeFileSync(
    join(root, "config/agent-mcp-distribution.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        name: "analog-canvas",
        version,
        ...(minimumVersion === undefined ? {} : { minimumVersion }),
        node: ">=24.0.0",
        packageName: "@analog-canvas/mcp-server",
        binaryName: "analog-canvas-mcp",
        npmPublished: false,
        release: {
          buildPlatform: "linux",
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
    join(root, "apps/mcp-server/package.json"),
    `${JSON.stringify({ name: "@icm/mcp-server", version: packageVersion }, null, 2)}\n`,
  );
  return root;
}

function run(root) {
  try {
    return {
      code: 0,
      output: execFileSync(
        process.execPath,
        [join(root, "scripts/check-mcp-distribution.mjs")],
        {
          encoding: "utf8",
          stdio: "pipe",
        },
      ),
    };
  } catch (error) {
    return { code: error.status, output: String(error.stderr) };
  }
}

describe("check-mcp-distribution", () => {
  it("accepts a consistent declaration", () => {
    const root = fixture();
    const { code, output } = run(root);
    expect(code).toBe(0);
    expect(output).toContain("internally consistent");
  });

  it("fails when the workspace package version drifts from the declaration", () => {
    // The drift was real: the workspace package sat at 0.15.0 while the
    // declared release was 0.15.6, because nothing compared them.
    const root = fixture({ packageVersion: "0.15.0" });
    const { code, output } = run(root);
    expect(code).not.toBe(0);
    expect(output).toMatch(
      /version 0\.15\.0 must match the distribution version 0\.15\.6/su,
    );
  });

  it("accepts a minimum adapter release at or below the release", () => {
    expect(run(fixture({ minimumVersion: "0.15.2" })).code).toBe(0);
    expect(run(fixture({ minimumVersion: "0.15.6" })).code).toBe(0);
  });

  it("fails on a malformed minimum or one above the release", () => {
    const above = run(fixture({ minimumVersion: "0.16.0" }));
    expect(above.code).not.toBe(0);
    expect(above.output).toMatch(
      /minimumVersion 0\.16\.0 must not exceed the release 0\.15\.6/su,
    );
    const malformed = run(fixture({ minimumVersion: "0.15" }));
    expect(malformed.code).not.toBe(0);
    expect(malformed.output).toContain("minimumVersion must be plain semver");
  });

  it("fails when the signed version, SHA-256 or signature differs from the declaration", () => {
    for (const changed of [
      fixture({ signed: { version: "0.15.7" } }),
      fixture({ signed: { sha256: "b".repeat(64) } }),
      fixture({
        signature: {
          ...signRelease(
            { version: "0.15.6", sha256: "a".repeat(64) },
            testPrivateKey,
          ),
          value: Buffer.alloc(64).toString("base64"),
        },
      }),
    ]) {
      const { code, output } = run(changed);
      expect(code).not.toBe(0);
      expect(output).toContain("release.signature does not verify");
    }
  });

  it("fails on an unsigned declaration, as a local --stamp leaves it", () => {
    const { code, output } = run(fixture({ signature: null }));
    expect(code).not.toBe(0);
    expect(output).toContain("release.signature is missing");
  });

  it("fails without a listed key, or with a key ID its public key does not have", () => {
    const none = run(fixture({ keys: [] }));
    expect(none.code).not.toBe(0);
    expect(none.output).toContain("must list at least one Ed25519 public key");
    const misnamed = run(
      fixture({ keys: [{ keyId: "0".repeat(16), publicKey: testPublicKey }] }),
    );
    expect(misnamed.code).not.toBe(0);
    expect(misnamed.output).toContain(
      `key 0000000000000000 must be named ${releaseKeyId(testPublicKey)}`,
    );
  });
});
