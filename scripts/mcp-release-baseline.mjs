import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isLegacyMcp } from "./lib/mcp-candidate.mjs";
import { siteBaseline } from "./lib/mcp-guidance.mjs";

// A site can lag main during publication or recovery. Never select a tag
// or a download target from the HTTP response alone.
function* declarations() {
  const path = "config/agent-mcp-distribution.json";
  const commits = execFileSync(
    "git",
    ["log", "--first-parent", "--format=%H", "origin/main", "--", path],
    { encoding: "utf8" },
  );
  for (const commit of commits.trim().split("\n"))
    yield JSON.parse(execFileSync("git", ["show", commit + ":" + path]));
}

const root = process.env.MCP_BASELINE;
const manifest = JSON.parse(readFileSync(join(root, "mcp-manifest.json")));
const distribution = siteBaseline(manifest, declarations());
writeFileSync(join(root, "distribution.json"), JSON.stringify(distribution));
if (!isLegacyMcp(distribution)) process.stdout.write("mcp-candidate.json");
