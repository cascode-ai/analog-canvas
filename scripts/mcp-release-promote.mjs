// Runs on protected main without installing dependencies or executing downloaded code.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  candidateFiles,
  sourceDigest,
  verifyCandidate,
} from "./lib/mcp-candidate.mjs";
import { promote, protectedTag } from "./lib/mcp-promotion.mjs";
import { githubTarget } from "./lib/mcp-github.mjs";

const env = process.env;
assert.equal(env.GITHUB_REF, "refs/heads/main");
assert.equal(env.GITHUB_REF_PROTECTED, "true");
const source = execFileSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
assert.equal(source, env.ACCEPTED_SHA);
const run = JSON.parse(readFileSync(process.argv[2]));
const config = "config/agent-mcp-distribution.json";
const policy = JSON.parse(readFileSync(config));
const { release, version, minimumVersion } = policy;
assert.equal(release.repository, env.GITHUB_REPOSITORY);
assert.equal(policy.packageName, "@analog-canvas/mcp-server");
const files = candidateFiles("output/mcp");
const record = verifyCandidate(files, policy, run);
assert.equal(
  record.tools.npm,
  execFileSync("npm", ["--version"], { encoding: "utf8" }).trim(),
  "Wrong pinned npm",
);
assert.match(record.source, /^[a-f0-9]{40}$/u);
const built = JSON.parse(
  execFileSync("git", ["show", record.source + ":" + config]),
);
assert.equal(
  sourceDigest(record.source, built),
  record.sourceDigest,
  "Candidate commit differs from recorded inputs",
);
const preview = env.PREVIEW === "true";
const authorizeNpm = env.AUTHORIZE_NPM === "true";
if (authorizeNpm) assert(env.NODE_AUTH_TOKEN, "npm token required");
assert(record.notes?.trim(), "Candidate needs reviewed release notes");
const tag = preview ? "mcp-preview-v" + version + "-" + run.id : release.tag;
const notes = [
  record.notes.trim(),
  "Minimum adapter: " +
    (minimumVersion ?? "none") +
    ". A rollback retains newer installations. Recover with a higher patch.",
  "Accepted source: " + source,
  "Validation: " + run.html_url + "/attempts/" + run.run_attempt,
  "Archive SHA-256: " + release.sha256,
  "Evidence SHA-256: " +
    release.evidenceSha256 +
    " (mcp-candidate.json, all asset digests and interfaces)",
].join("\n\n");
const spec = {
  tag,
  source,
  files,
  notes,
  preview,
  archive: release.asset,
  authorizeNpm,
  npmPublished: !preview && policy.npmPublished,
};
const target = githubTarget(spec, policy);
if (!preview)
  assert(
    (await target.rules()).some(protectedTag),
    "Protect mcp-v* against updates and deletion before promotion",
  );
await promote(spec, target);
console.log(
  JSON.stringify({
    tag,
    source,
    validation: run.html_url,
    published: true,
    activated: false,
  }),
);
