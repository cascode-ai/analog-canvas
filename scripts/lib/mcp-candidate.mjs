import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const digest = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
// Last public release before candidate evidence. The inventory hash covers
// sorted [asset name, SHA-256] pairs, including the sums and bootstrap.
export const legacyMcp = {
  version: "0.17.161",
  sha256: "d906c6f00b0e39e7fea9321c9059368b01a920791eb2457c49f8b0bc7790adb9",
  target: "d3a013dc97f6f434bb27a5b99d1fe0dfe09c0ac6",
  inventory: "19571bae43446b5c9cd6e81894007cb9f3db56e71eb45502955e173eb6e53f14",
  headless: "7d32b0fcda006773f9582be1f163e7c67e9464fd5aef56544bffad1f84beaef6",
};
export function isLegacyMcp({ version, release }) {
  return version === legacyMcp.version && release.sha256 === legacyMcp.sha256;
}

export function candidateFiles(dir) {
  return new Map(
    readdirSync(dir, { withFileTypes: true })
      .filter((file) => file.isFile())
      .map(({ name }) => [name, readFileSync(join(dir, name))]),
  );
}

// Derive the required set independently of the artifact's own checksums.
export function validateAssets(files, { version, release }) {
  const engine = "analog-canvas-headless-" + version + ".mjs";
  const names = [
    release.asset,
    engine,
    "interfaces.json",
    ...readdirSync("fixtures/eda-source"),
  ];
  const sums = new Set(
    files.get("SHA256SUMS.txt")?.toString().trimEnd().split("\n"),
  );
  for (const name of names) {
    assert(
      files.has(name) && sums.delete(digest(files.get(name)) + "  " + name),
      "Missing or altered " + name,
    );
  }
  assert(!sums.size, "Unexpected checksum");
  assert.deepEqual(
    JSON.parse(files.get("interfaces.json")),
    JSON.parse(readFileSync("apps/mcp-server/interfaces.json")),
    "Incompatible interfaces.json",
  );
  for (const name of readdirSync("fixtures/eda-source"))
    assert(
      files.get(name).equals(readFileSync(join("fixtures/eda-source", name))),
      "Incompatible " + name,
    );
  assert.deepEqual(
    JSON.parse(files.get("mcp-bootstrap-release.json")),
    {
      version,
      tag: release.tag,
      asset: release.asset,
      sha256: digest(files.get(release.asset)),
      headless: { asset: engine, sha256: digest(files.get(engine)) },
    },
    "Bootstrap mismatch",
  );
  names.push("SHA256SUMS.txt", "mcp-bootstrap-release.json");
  if (release.signature) {
    assert.deepEqual(
      JSON.parse(files.get("mcp-release-signature.json")),
      release.signature,
    );
    names.push("mcp-release-signature.json");
  }
  return Object.fromEntries(
    names.map((name) => [name, digest(files.get(name))]),
  );
}

// Include paths, executable bits, gitlinks and blob IDs from the committed tree.
// Only values produced after packing are excluded from the source identity.
export function sourceDigest(ref, distribution) {
  const tree = execFileSync("git", ["ls-tree", "-rz", ref], {
    maxBuffer: 32 * 1024 * 1024,
    encoding: "latin1",
  }).replace(
    /\bblob [\da-f]+\tconfig\/agent-mcp-distribution\.json\0/u,
    "distribution\0",
  );
  const policy = structuredClone(distribution);
  delete policy.release.sha256;
  delete policy.release.evidenceSha256;
  delete policy.release.signature;
  return createHash("sha256")
    .update(tree, "latin1")
    .update(JSON.stringify(policy))
    .digest("hex");
}

export function verifyCandidate(files, policy, run) {
  const { version, release } = policy;
  const bytes = files.get("mcp-candidate.json");
  assert.equal(
    digest(bytes),
    release.evidenceSha256,
    "Unapproved candidate evidence",
  );
  const record = JSON.parse(bytes);
  assert.equal(record.version, version);
  assert.equal(record.source, run.head_sha);
  assert.equal(record.run, run.id);
  assert.equal(record.attempt, run.run_attempt);
  assert.equal(
    record.sourceDigest,
    sourceDigest("HEAD", policy),
    "Accepted tree differs from candidate",
  );
  assert.equal(record.tools.platform, release.buildPlatform);
  assert.equal(record.tools.node, "24.20.0");
  assert.equal(record.tools.pnpm, "11.16.0");
  assert.match(record.tools.npm, /^\d+\.\d+\.\d+$/u);
  assert.equal(record.lockfile, digest(readFileSync("pnpm-lock.yaml")));
  assert.deepEqual(record.interfaces, JSON.parse(files.get("interfaces.json")));
  assert.deepEqual(record.assets, validateAssets(files, policy));
  assert.equal(
    record.assets[release.asset],
    release.sha256,
    "Archive differs from approved digest",
  );
  assert.deepEqual(
    [...files.keys()].sort(),
    [...Object.keys(record.assets), "mcp-candidate.json"].sort(),
  );
  return record;
}
