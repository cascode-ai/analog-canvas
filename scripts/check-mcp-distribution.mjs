import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  releaseKeyId,
  releaseSignatureProblem,
} from "./lib/mcp-release-signature.mjs";

const root = resolve(import.meta.dirname, "..");
const distribution = JSON.parse(
  await readFile(resolve(root, "config/agent-mcp-distribution.json"), "utf8"),
);

const expectedTag = `mcp-v${distribution.version}`;
const expectedAsset = `analog-canvas-mcp-server-${distribution.version}.tgz`;
const failures = [];

if (distribution.schemaVersion !== 1) failures.push("schemaVersion must be 1");
if (distribution.release.tag !== expectedTag)
  failures.push(`release.tag must be ${expectedTag}`);
if (distribution.release.asset !== expectedAsset)
  failures.push(`release.asset must be ${expectedAsset}`);
if (distribution.release.buildPlatform !== "linux")
  failures.push("release.buildPlatform must be linux for GitHub Actions");
if (!/^\d+\.\d+\.\d+$/u.test(distribution.version))
  failures.push("version must be plain semver");
if (!/^[a-f0-9]{64}$/u.test(distribution.release.sha256))
  failures.push("release.sha256 must contain the packaged tarball SHA-256");
if (distribution.npmPublished !== false && distribution.npmPublished !== true)
  failures.push("npmPublished must be boolean");
// The relay refuses adapters below the minimum; one above the release would
// refuse every adapter this site serves.
if (distribution.minimumVersion !== undefined) {
  const parts = (version) => version.split(".").map(Number);
  const above = (left, right) => {
    const [a, b] = [parts(left), parts(right)];
    const index = a.findIndex((part, at) => part !== b[at]);
    return index >= 0 && a[index] > b[index];
  };
  if (!/^\d+\.\d+\.\d+$/u.test(distribution.minimumVersion))
    failures.push("minimumVersion must be plain semver");
  else if (above(distribution.minimumVersion, distribution.version))
    failures.push(
      `minimumVersion ${distribution.minimumVersion} must not exceed the ` +
        `release ${distribution.version}`,
    );
}

// Every release is signed in Publish MCP (#2811); bundles embed these keys.
const { keys } = JSON.parse(
  await readFile(resolve(root, "config/mcp-release-keys.json"), "utf8"),
);
if (!Array.isArray(keys) || keys.length === 0)
  failures.push(
    "config/mcp-release-keys.json must list at least one Ed25519 public key",
  );
else {
  for (const key of keys) {
    let keyId;
    try {
      keyId = releaseKeyId(key.publicKey);
    } catch {
      failures.push(`key ${key.keyId} has an unreadable public key`);
      continue;
    }
    if (key.keyId !== keyId)
      failures.push(`key ${key.keyId} must be named ${keyId}`);
  }
  const problem = releaseSignatureProblem(
    {
      version: distribution.version,
      sha256: distribution.release.sha256,
      signature: distribution.release.signature,
    },
    keys,
  );
  if (problem) failures.push(problem);
}

// The declared version is the single source of truth; the workspace package
// version is decorative and drifts silently when bumps skip it.
const workspacePackage = JSON.parse(
  await readFile(resolve(root, "apps/mcp-server/package.json"), "utf8"),
);
if (workspacePackage.version !== distribution.version)
  failures.push(
    `apps/mcp-server/package.json version ${workspacePackage.version} must ` +
      `match the distribution version ${distribution.version}`,
  );

if (failures.length > 0) {
  throw new Error(`Invalid MCP distribution:\n- ${failures.join("\n- ")}`);
}

process.stdout.write(
  `MCP distribution ${distribution.version} is internally consistent.\n`,
);
