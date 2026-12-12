import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import {
  verifyCandidate,
  sourceDigest,
  validateAssets,
} from "./lib/mcp-candidate.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const distribution = JSON.parse(
  readFileSync("config/agent-mcp-distribution.json"),
);
const engine = "analog-canvas-headless-" + distribution.version + ".mjs";
const interfaces = readFileSync("apps/mcp-server/interfaces.json");
const inventory = () => {
  const files = new Map([
    [distribution.release.asset, Buffer.from("tarball")],
    [engine, Buffer.from("headless")],
    ["interfaces.json", interfaces],
    ...readdirSync("fixtures/eda-source").map((name) => [
      name,
      readFileSync("fixtures/eda-source/" + name),
    ]),
  ]);
  files.set(
    "SHA256SUMS.txt",
    Buffer.from(
      [...files]
        .map(([name, bytes]) => digest(bytes) + "  " + name + "\n")
        .join(""),
    ),
  );
  files.set(
    "mcp-bootstrap-release.json",
    Buffer.from(
      JSON.stringify({
        version: distribution.version,
        tag: distribution.release.tag,
        asset: distribution.release.asset,
        sha256: digest(files.get(distribution.release.asset)),
        headless: { asset: engine, sha256: digest(files.get(engine)) },
      }),
    ),
  );
  return files;
};
it("accepts only a complete, compatible package and matching Headless", () => {
  const files = inventory();
  expect(validateAssets(files, distribution)[engine]).toBe(
    digest(files.get(engine)),
  );
  files.delete(engine);
  expect(() => validateAssets(files, distribution)).toThrow(/headless/iu);
  files.set(engine, Buffer.from("other version"));
  expect(() => validateAssets(files, distribution)).toThrow(/headless/iu);
  files.set(
    "SHA256SUMS.txt",
    Buffer.from(
      files
        .get("SHA256SUMS.txt")
        .toString()
        .replace(digest("headless"), digest("other version")),
    ),
  );
  expect(() => validateAssets(files, distribution)).toThrow(/Bootstrap/u);
  const incompatible = inventory();
  const wrong = Buffer.from("{}");
  incompatible.set("interfaces.json", wrong);
  incompatible.set(
    "SHA256SUMS.txt",
    Buffer.from(
      incompatible
        .get("SHA256SUMS.txt")
        .toString()
        .replace(digest(interfaces), digest(wrong)),
    ),
  );
  expect(() => validateAssets(incompatible, distribution)).toThrow(
    /interfaces/u,
  );
});

it("accepts only the self-referential stamps across candidate and accepted source", () => {
  const digestFor = (policy) => sourceDigest("HEAD", policy);
  const changed = structuredClone(distribution);
  changed.release.sha256 = "";
  changed.release.evidenceSha256 = "1".repeat(64);
  expect(digestFor(changed)).toBe(digestFor(distribution));
  changed.npmPublished = true;
  expect(digestFor(changed)).not.toBe(digestFor(distribution));
});

it("binds every asset, the successful job and accepted inputs including the lockfile", () => {
  const files = inventory();
  const policy = structuredClone(distribution);
  const run = { head_sha: "2".repeat(40), id: 42, run_attempt: 2 };
  const record = {
    assets: validateAssets(files, policy),
    version: policy.version,
    source: run.head_sha,
    run: run.id,
    attempt: run.run_attempt,
    sourceDigest: sourceDigest("HEAD", policy),
    interfaces: JSON.parse(interfaces),
    tools: {
      platform: "linux",
      node: "24.20.0",
      pnpm: "11.16.0",
      npm: "11.1.0",
    },
    lockfile: digest(readFileSync("pnpm-lock.yaml")),
  };
  policy.release.sha256 = digest(files.get(policy.release.asset));
  const pin = () => {
    const bytes = Buffer.from(JSON.stringify(record));
    files.set("mcp-candidate.json", bytes);
    policy.release.evidenceSha256 = digest(bytes);
  };
  pin();
  expect(verifyCandidate(files, policy, run)).toEqual(record);
  expect(() => verifyCandidate(files, policy, { ...run, id: 43 })).toThrow();
  record.tools.node = "25";
  pin();
  expect(() => verifyCandidate(files, policy, run)).toThrow();
  record.tools.node = "24.20.0";
  record.assets[engine] = "0".repeat(64);
  pin();
  expect(() => verifyCandidate(files, policy, run)).toThrow();
});
