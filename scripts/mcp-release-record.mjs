import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import {
  candidateFiles,
  digest,
  sourceDigest,
  validateAssets,
} from "./lib/mcp-candidate.mjs";

const policy = JSON.parse(readFileSync("config/agent-mcp-distribution.json"));
const files = candidateFiles("output/mcp");
const toolVersion = (name) =>
  execFileSync(name, ["--version"], { encoding: "utf8" }).trim();
const evidence = {
  version: policy.version,
  source: process.env.GITHUB_SHA,
  sourceDigest: sourceDigest("HEAD", policy),
  lockfile: digest(readFileSync("pnpm-lock.yaml")),
  tools: {
    platform: process.platform,
    node: process.versions.node,
    pnpm: toolVersion("pnpm"),
    npm: toolVersion("npm"),
  },
  run: Number(process.env.GITHUB_RUN_ID),
  attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
  interfaces: JSON.parse(files.get("interfaces.json")),
  assets: validateAssets(files, policy),
  guidance: JSON.parse(readFileSync("output/mcp-guidance.json")),
  notes: process.env.RELEASE_NOTES,
};
writeFileSync(
  "output/mcp/mcp-candidate.json",
  JSON.stringify(evidence, null, 2) + "\n",
);
