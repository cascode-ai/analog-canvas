import { appendFile } from "node:fs/promises";

import {
  planForPathsOrGit,
  formatGatePlan,
  formatGatePlanMarkdown,
  loadGateCatalog,
} from "./lib/validation-gates.mjs";

const args = process.argv.slice(2).filter((value) => value !== "--");
const json = args.includes("--json");
const githubSummary = args.includes("--github-summary");
const catalog = await loadGateCatalog();
const plan = planForPathsOrGit(args, catalog);

if (json) {
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
} else {
  process.stdout.write(formatGatePlan(plan));
}

if (githubSummary && process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    formatGatePlanMarkdown(plan),
  );
}
