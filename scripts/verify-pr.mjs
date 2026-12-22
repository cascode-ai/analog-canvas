#!/usr/bin/env node
/**
 * The local check before a pull request, in one command:
 *
 *   pnpm verify:pr [-- --base origin/main] [--no-browser | --mapped] [--gallery-full]
 *
 * 1. the Test-Impact trailer of each commit already made, typecheck, then
 *    unused files and exports (`pnpm deadcode`, Knip, a few seconds;
 *    config/knip.config.js says what counts);
 * 2. Prettier on the changed files it formats;
 * 3. the type-aware lint (`pnpm lint`) on the changed code: its errors fail,
 *    and it prints the warnings on the lines the change touched;
 * 4. related units for ordinary changes; full units for shared, deleted or
 *    untraceable inputs. Explicit build boundaries run independently of imports;
 * 5. the browser cases the change adds or edits, by `file:line`, on the built
 *    editor with the local one-worker default, so the run leaves the machine
 *    usable (a change a spec file's tests share runs that file). `--mapped`
 *    runs every spec the merge queue maps instead.
 *
 * The merge queue qualifies the candidate merged with main. Local validation
 * timing and full-suite triggers live in docs/testing/README.md. This stops
 * at the first failure, ends with each step's time, and names the Gallery
 * census groups the change needs (docs/testing/README.md#gallery-census).
 * It warns, without failing, about each changed product file past 1,000
 * lines (#1537), so a reviewer decides whether to split it.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import { planGalleryValidation } from "./lib/gallery-validation-plan.mjs";
import { planCiValidation } from "./lib/ci-validation-plan.mjs";
import {
  formatGatePlan,
  reportPendingGates,
  runValidationSteps,
  loadGateCatalog,
  planGitValidation,
} from "./lib/validation-gates.mjs";
import {
  browserSpecPaths,
  changedBrowserCases,
  changedLines,
  formattedPaths,
  lintPaths,
  oversizedProductFiles,
  PRODUCT_FILE_LINE_LIMIT,
  unitTestCommand,
  buildBoundaryGates,
} from "./lib/verify-pr-selection.mjs";

const args = process.argv.slice(2).filter((value) => value !== "--");
const withBrowser = !args.includes("--no-browser");
const mapped = args.includes("--mapped");

const catalog = await loadGateCatalog();
const gatePlan = planGitValidation(args, catalog);
const { paths: changed, base } = gatePlan;
const gallery = planGalleryValidation(changed, {
  full: args.includes("--gallery-full"),
});
process.stdout.write(formatGatePlan(gatePlan));
const present = changed.filter((path) => existsSync(path));
const oversized = oversizedProductFiles(present, (path) =>
  readFileSync(path, "utf8"),
);
const ciPlan = planCiValidation(gatePlan);

const steps = [];
function step(id, command, args, env) {
  steps.push({ id, command: [command, ...args], env });
}
function skip(id, skipped) {
  steps.push({ id, skipped });
}
function finish() {
  runValidationSteps("verify:pr", steps, base);
  if (oversized.length)
    process.stdout.write(
      `\n⚠ Changed product files past the soft limit of ${PRODUCT_FILE_LINE_LIMIT} lines (#1537); a reviewer decides whether to split them:\n` +
        oversized
          .map((file) => `  ${file.path}: ${file.lines} lines`)
          .join("\n") +
        "\n",
    );
  reportPendingGates(
    gatePlan.gates.filter(
      (gate) =>
        !gate.localBuild &&
        !gate.ci?.e2eArgs?.length &&
        gate.id !== "workspace-unit" &&
        gate.id !== "test-impact",
    ),
    base,
  );
  if (gatePlan.requiresFull || gatePlan.groupPaths.highRisk?.length)
    process.stdout.write(
      "\nFull browser evidence required before review: pnpm test:e2e:local (reuse an unchanged candidate's completed run).\n",
    );
  else {
    // A local gate can select specs even when the queue maps no browser job.
    const local = gatePlan.gates.flatMap((gate) =>
      gate.ci?.e2eArgs?.length ? gate.command.slice(2) : [],
    );
    const required = new Set([...local, ...queuedArgs, ...editedCases]);
    const passed = new Set(process.exitCode ? [] : selectedCases);
    const pending = [...required].filter((arg) => {
      const file = arg.split(":")[0];
      return (
        !passed.has(arg) &&
        !passed.has(file) &&
        (arg === file || !required.has(file))
      );
    });
    if (pending.length)
      console.log(`Pending browser: pnpm test:e2e:local ${pending.join(" ")}`);
  }
  for (const check of gatePlan.manualChecks)
    console.log(
      `Pending manual evidence: ${check.id} — ${check.command.join(" ")}`,
    );
  process.stdout.write(
    "\nMerge-candidate Core contracts and Browser tests remain separate queue obligations.\n",
  );
  function showReasons(check, reasons) {
    for (const { reason, paths } of reasons)
      console.log(
        "  " +
          check +
          ": " +
          reason +
          " (" +
          paths[0] +
          (paths.length > 1 ? " and " + (paths.length - 1) + " more" : "") +
          ")",
      );
  }
  if (gallery.focused.length) {
    console.log("\nFocused drawing contracts:");
    for (const { check, reasons } of gallery.focused)
      showReasons(check, reasons);
  }
  if (gallery.census) {
    const { scope, checks, reasons } = gallery.census;
    console.log(
      "\nGallery census required before delivery (" + scope + " scope):",
    );
    for (const { check, reasons: why } of reasons) showReasons(check, why);
    console.log(
      "  pnpm gallery:census -- --base " +
        base +
        " --scope " +
        scope +
        " --checks " +
        checks.join(","),
    );
  }
}

if (changed.length === 0) {
  process.stdout.write(
    args.includes("--working-copy")
      ? "Clean working copy, no checks ran. Committed changes are outside this comparison.\n"
      : "No changed paths in this comparison, no checks ran. Check the base and head above.\n",
  );
  process.exit(0);
}

const testImpact = gatePlan.gates.find((gate) => gate.id === "test-impact");
if (testImpact)
  step("test-impact", testImpact.command[0], testImpact.command.slice(1));
else skip("test-impact", "no commit yet; run verify:pr again once committed");
step("typecheck", "pnpm", ["typecheck"]);
step("deadcode", "pnpm", ["deadcode"]);

const formatted = formattedPaths(present);
if (formatted.length)
  step("format", "pnpm", ["exec", "prettier", "--check", ...formatted]);
else skip("format", "no changed file Prettier formats");

const linted = lintPaths(present);
if (linted.length)
  step("lint", "node", ["scripts/lint.mjs", "--base", base, ...linted]);
else skip("lint", "no changed file the lint checks");

const unit = unitTestCommand(gatePlan, present);
const changedSymbols = gallery.focused.flatMap(
  ({ componentDefinitions = [] }) =>
    componentDefinitions
      .filter((path) => existsSync(path))
      .map((path) => JSON.parse(readFileSync(path, "utf8")).symbol.id),
);
const drawingEnv = changedSymbols.length
  ? { ICM_GALLERY_COPY_SYMBOLS: [...new Set(changedSymbols)].join(",") }
  : undefined;
if (unit) step("unit", unit[0], unit.slice(1), drawingEnv);
else skip("unit", "no changed source or test file");

const focused = [...new Set(gallery.focused.flatMap(({ tests }) => tests))];
if (focused.length && unit?.[1] !== "test:local")
  step("drawing-contracts", "pnpm", ["test:local", ...focused], drawingEnv);

for (const gate of buildBoundaryGates(gatePlan))
  step(gate.id, gate.command[0], gate.command.slice(1));

/** The browser cases this change adds or edits, as `file:line` arguments. */
function changedCases() {
  const mergeBase = base;
  const manual = new Set(gatePlan.manualChecks.flatMap((check) => check.specs));
  return browserSpecPaths(present)
    .filter((file) => !manual.has(file))
    .flatMap((file) => {
      const known =
        spawnSync("git", ["cat-file", "-e", `${mergeBase}:${file}`]).status ===
        0;
      if (!known) return [file];
      const diff = execFileSync("git", ["diff", "-U0", mergeBase, "--", file], {
        encoding: "utf8",
      });
      return changedBrowserCases(
        file,
        readFileSync(file, "utf8"),
        changedLines(diff),
      );
    });
}

// test:e2e:local builds the workspace packages the specs' Node side loads
// first (a second or two when nothing changed), as ci:e2e does.
const browserEnv = {
  ICM_E2E_ISOLATED: "1",
  ICM_E2E_PORT: process.env.ICM_E2E_PORT ?? "4191",
};
const queuedArgs = ciPlan.browser ? ciPlan.e2eArgs : [];
const queuedFiles = queuedArgs.filter((arg) => arg.endsWith(".spec.ts")).length;
// The fallback names single cases by file and line.
const queuedCases = queuedArgs.filter((arg) =>
  /\.spec\.ts:\d+$/u.test(arg),
).length;
const queued = [
  `${queuedFiles} mapped spec file${queuedFiles === 1 ? "" : "s"}`,
  ...(queuedCases
    ? [`${queuedCases} single case${queuedCases === 1 ? "" : "s"}`]
    : []),
].join(" and ");
const editedCases = changedCases();
const selectedCases = !withBrowser ? [] : mapped ? queuedArgs : editedCases;
if (!withBrowser) skip("browser", "--no-browser");
else if (mapped && !ciPlan.browser)
  skip("browser", `the merge queue maps none (${ciPlan.mode})`);
else if (!mapped && !selectedCases.length)
  skip("browser", `no browser case changed; the merge queue runs ${queued}`);
else step("browser", "pnpm", ["test:e2e:local", ...selectedCases], browserEnv);

finish();
