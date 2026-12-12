import { execFileSync } from "node:child_process";

import { resolveRange } from "./lib/validation-scope.mjs";
import {
  assessTestImpact,
  readTestImpactTrailers,
} from "./lib/test-impact.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });

function originalCommits(base, head) {
  return git("rev-list", "--reverse", `${base}..${head}`)
    .split("\n")
    .filter(Boolean);
}

// A queue squash can copy several decisions into a new commit message. Bind
// each candidate to its actual PR inputs before trusting those decisions.
function queuedCommits(base, head, ref) {
  const lastPr = /\/pr-(\d+)-[0-9a-f]+$/u.exec(ref)?.[1];
  if (!lastPr || base === head) throw new Error("Cannot identify merge group.");
  const commits = new Set();
  const candidates = git(
    "rev-list",
    "--first-parent",
    "--reverse",
    `${base}..${head}`,
  )
    .trim()
    .split("\n");
  let parent = base;
  for (const candidate of candidates) {
    const pr =
      candidate === head
        ? lastPr
        : /\(#(\d+)\)$/u.exec(
            git("show", "-s", "--format=%s", candidate).trim(),
          )?.[1];
    if (!pr)
      throw new Error(`Cannot identify PR for queued commit ${candidate}.`);
    git("fetch", "--quiet", "--no-tags", "origin", `refs/pull/${pr}/head`);
    const source = git("rev-parse", "FETCH_HEAD").trim();
    const tree = git("merge-tree", "--write-tree", parent, source).trim();
    if (tree !== git("rev-parse", `${candidate}^{tree}`).trim()) {
      throw new Error(
        `PR #${pr} does not reproduce queued commit ${candidate}.`,
      );
    }
    console.log(`Queued ${candidate}: PR #${pr} at ${source}`);
    for (const commit of originalCommits(parent, source)) commits.add(commit);
    parent = candidate;
  }
  return commits;
}

const args = process.argv.slice(2).filter((arg) => arg !== "--");
if (!args.includes("--base"))
  throw new Error("test:impact requires --base <git-ref>.");
const { base, head } = resolveRange(args);
console.log(`Test-Impact: ${base}..${head} (committed changes only)`);
const group = args.indexOf("--merge-group");
const commits =
  group >= 0
    ? queuedCommits(base, head, args[group + 1])
    : originalCommits(base, head);
for (const commit of commits) {
  const [parents, message] = git(
    "show",
    "-s",
    "--format=%P%x00%B",
    commit,
  ).split("\0");
  const parentCount = parents.split(" ").filter(Boolean).length;
  // Compare a two-parent merge to Git's automatic merge, not to either
  // parent. For an octopus merge inspect paths changed from every parent.
  const paths = git(
    "show",
    parentCount > 2 ? "--cc" : "--remerge-diff",
    "--format=",
    "--name-only",
    "--no-renames",
    "-z",
    commit,
  )
    .split("\0")
    .filter(Boolean);
  if (parentCount > 1 && paths.length === 0) continue;
  const result = assessTestImpact(paths, readTestImpactTrailers(message));
  console.log(`${commit} (${paths.length} paths): ${result.message}`);
  if (!result.ok) {
    console.error(
      `Test-impact check failed for ${commit}: ${JSON.stringify(paths)}`,
    );
    process.exitCode = 1;
  }
}
