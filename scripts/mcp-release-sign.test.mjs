import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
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

import {
  releaseKeyId,
  releaseSignatureProblem,
} from "./lib/mcp-release-signature.mjs";

const script = join(import.meta.dirname, "mcp-release-sign.mjs");
const roots = [];
const ASSET = "analog-canvas-mcp-server-0.17.142.tgz";

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** A throwaway Ed25519 key; no real signing key ever reaches a test. */
function testKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicPem = publicKey.export({ type: "spki", format: "pem" });
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }),
    key: { keyId: releaseKeyId(publicPem), publicKey: publicPem },
  };
}

/** A checkout plus the unsigned candidate the package job uploaded. */
function fixture({ keys, sums }) {
  const root = mkdtempSync(join(tmpdir(), "icm-mcp-sign-"));
  roots.push(root);
  mkdirSync(join(root, "config"));
  mkdirSync(join(root, "candidate"));
  writeFileSync(
    join(root, "config/agent-mcp-distribution.json"),
    `${JSON.stringify({ version: "0.17.142", release: { asset: ASSET } })}\n`,
  );
  writeFileSync(
    join(root, "config/mcp-release-keys.json"),
    `${JSON.stringify({ keys })}\n`,
  );
  const bytes = Buffer.from("packed by the package job");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(join(root, "candidate", ASSET), bytes);
  writeFileSync(
    join(root, "candidate/SHA256SUMS.txt"),
    `${sums ?? sha256}  ${ASSET}\n`,
  );
  return { root, sha256 };
}

function run(root, privatePem) {
  const env = { ...process.env };
  delete env.MCP_RELEASE_SIGNING_KEY;
  if (privatePem) env.MCP_RELEASE_SIGNING_KEY = privatePem;
  try {
    return {
      code: 0,
      output: execFileSync(
        process.execPath,
        [
          script,
          "--config",
          join(root, "config/agent-mcp-distribution.json"),
          "--keys",
          join(root, "config/mcp-release-keys.json"),
          "--build-dir",
          join(root, "candidate"),
        ],
        { encoding: "utf8", stdio: "pipe", env },
      ),
    };
  } catch (error) {
    return {
      code: error.status,
      output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
    };
  }
}

describe("mcp-release-sign (#2811)", () => {
  it("signs the candidate's checked digest beside it, printing only the key ID", () => {
    const { privatePem, key } = testKey();
    const { root, sha256 } = fixture({ keys: [key] });
    const { code, output } = run(root, privatePem);
    expect(code, output).toBe(0);
    expect(output).toContain(key.keyId);
    expect(output).not.toContain("PRIVATE KEY");
    const signed = JSON.parse(
      readFileSync(join(root, "candidate/mcp-release-signature.json"), "utf8"),
    );
    expect(signed).toMatchObject({ version: "0.17.142", sha256 });
    expect(releaseSignatureProblem(signed, [key])).toBe(undefined);
  });

  it("refuses to run without the key, on a tarball its sums disagree with, or with an unlisted key", () => {
    const { privatePem, key } = testKey();
    const missing = run(fixture({ keys: [key] }).root);
    expect(missing.code).not.toBe(0);
    expect(missing.output).toContain("MCP_RELEASE_SIGNING_KEY is not set");
    const altered = run(
      fixture({ keys: [key], sums: "b".repeat(64) }).root,
      privatePem,
    );
    expect(altered.code).not.toBe(0);
    expect(altered.output).toMatch(/hashes to [a-f0-9]{64}, not the b{64}/u);
    const unlisted = run(fixture({ keys: [testKey().key] }).root, privatePem);
    expect(unlisted.code).not.toBe(0);
    expect(unlisted.output).toContain(`signing key ${key.keyId} is not listed`);
  });
});
