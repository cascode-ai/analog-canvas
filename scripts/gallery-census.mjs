#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_COLLECTION_PATH,
  fingerprintSnapshot,
  readCollection,
  selectCensusDrawings,
  snapshotInput,
  membershipDigest,
} from "./lib/gallery-census-inputs.mjs";
import {
  blockingFindings,
  CHECK_GROUPS,
  compareReports,
  formatComparison,
  INSERT_TARGET,
  REPORT_FORMAT,
  REPORT_VERSION,
  reusableReport,
  summarizeReport,
  validateCensusReport,
} from "./lib/gallery-census-report.mjs";

import {
  galleryOutputDirectory,
  galleryOutputPath,
} from "./lib/gallery-private-output.mjs";

const CENSUS_CONFIG = "apps/editor/census/vitest.config.ts";
const HARNESS_FILES = [
  CENSUS_CONFIG,
  "apps/editor/census/gallery.census.ts",
  "apps/editor/census/gallery-entry.ts",
  "apps/editor/census/gallery-measurement.ts",
];
const USAGE = [
  "Usage:",
  "  pnpm gallery:census [--base REF | --ref REF] [--backup PATH]",
  "                      [--scope representative|full] [--collection PATH]",
  "                      [--checks load,netlist,insert] [--source SOURCE]",
  "                      [--status public|all] [--only ID,ID] [--limit N]",
  "                      [--out plan/gallery/REPORT.json] [--plan]",
  "  pnpm gallery:census --compare BASE.json HEAD.json",
  "",
  "The default scope is the approved Community collection (roughly 100 drawings).",
  "Its private manifest lives at " + DEFAULT_COLLECTION_PATH,
  "The full scope reads all eligible drawings. Default status is public.",
  "Use --source for an explicit backup (community or dataset:KEY).",
  "--only and --limit make a diagnostic report. --plan resolves counts without running checks.",
  "--base compares the current checkout and a ref on identical inputs with this harness.",
  "An identical complete measurement in ignored plan/gallery/ can be reused.",
  "Exit codes for comparisons: 0 compatible, 1 regression, 2 missing or incompatible evidence.",
].join("\n");

function parseCensusArguments(argv) {
  const args = argv.filter((value) => value !== "--");
  if (args.includes("--help") || args.includes("-h")) return { help: true };
  if (args[0] === "--compare") {
    if (
      args.length !== 3 ||
      args.slice(1).some((value) => value.startsWith("--"))
    )
      throw new Error("--compare takes exactly two report paths.");
    return { compare: args.slice(1) };
  }
  const options = { scope: "representative", status: "public", only: [] };
  const values = new Set([
    "backup",
    "out",
    "base",
    "ref",
    "scope",
    "status",
    "collection",
    "source",
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--plan") {
      options.plan = true;
      continue;
    }
    const key = flag.slice(2);
    if (
      !flag.startsWith("--") ||
      (!values.has(key) && !["checks", "only", "limit"].includes(key))
    )
      throw new Error("Unknown option " + flag + ". Use --help.");
    const value = args[++index];
    if (!value || value.startsWith("--"))
      throw new Error(flag + " needs a value.");
    if (key === "checks" || key === "only") {
      const list = value.split(",");
      if (
        !list.every((item) => item.length) ||
        new Set(list).size !== list.length
      )
        throw new Error(flag + " needs a unique, nonempty list.");
      options[key] = list;
    } else if (key === "limit") {
      options.limit = Number(value);
      if (!Number.isSafeInteger(options.limit) || options.limit < 1)
        throw new Error("--limit needs a positive integer.");
    } else {
      options[key] = value;
    }
  }
  if (!["representative", "full"].includes(options.scope))
    throw new Error("--scope is representative or full.");
  if (!["public", "all"].includes(options.status))
    throw new Error("--status is public or all.");
  if (options.scope === "representative" && options.status !== "public")
    throw new Error("The representative collection requires public status.");
  if (options.scope === "full" && options.collection)
    throw new Error("--collection applies to representative scope.");
  if (
    options.source &&
    !/^(?:community|dataset:[a-z0-9][a-z0-9_-]*)$/u.test(options.source)
  )
    throw new Error("--source is community or dataset:KEY.");
  if (options.base && options.ref)
    throw new Error("--base and --ref do not combine.");
  if (options.base && (options.only.length || options.limit !== undefined))
    throw new Error(
      "--only and --limit produce diagnostic reports and cannot be compared with --base.",
    );
  if (options.checks?.some((check) => !CHECK_GROUPS.includes(check)))
    throw new Error("--checks takes load, netlist and insert.");
  return options;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function checkoutIdentity(root, ref) {
  const [commit, tree] = git(
    root,
    "rev-parse",
    (ref ?? "HEAD") + "^{commit}",
    (ref ?? "HEAD") + "^{tree}",
  ).split(/\r?\n/u);
  if (!ref && git(root, "status", "--porcelain"))
    return { commit: commit + "+dirty", tree: null };
  return { commit, tree };
}

function harnessHash(root) {
  const hash = createHash("sha256");
  for (const file of [
    ...HARNESS_FILES,
    "scripts/gallery-census.mjs",
    "scripts/lib/gallery-census-inputs.mjs",
    "scripts/lib/gallery-census-report.mjs",
    "scripts/lib/gallery-private-output.mjs",
  ]) {
    hash
      .update(file)
      .update("\0")
      .update(readFileSync(join(root, file)))
      .update("\0");
  }
  return hash.digest("hex");
}

function savedReports(plan) {
  if (!existsSync(plan)) return [];
  return readdirSync(plan, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && /^gallery-census-.*\.json$/u.test(entry.name),
    )
    .flatMap(({ name }) => {
      const path = join(plan, name);
      try {
        return [{ ...JSON.parse(readFileSync(path, "utf8")), path }];
      } catch {
        return [];
      }
    });
}

function pnpm(cwd, args, env = process.env) {
  // Only fixed command arguments go through cmd. Paths and drawing inputs use files or env.
  return spawnSync(
    process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "pnpm",
    process.platform === "win32"
      ? ["/d", "/v:off", "/s", "/c", "pnpm " + args.join(" ")]
      : args,
    { cwd, stdio: "inherit", env },
  );
}

function writePrivateJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const staging = mkdtempSync(join(dirname(path), ".gallery-write-"));
  const temporary = join(staging, "report.json");
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 1) + "\n", {
      mode: 0o600,
    });
    renameSync(temporary, path);
  } finally {
    rmSync(staging, { force: true, recursive: true });
  }
}

function reportPath(plan, request, explicit) {
  if (explicit) return galleryOutputPath(plan, explicit);
  const key = createHash("sha256")
    .update(JSON.stringify(request))
    .digest("hex")
    .slice(0, 16);
  return join(
    plan,
    ["gallery-census", request.commit, request.scope, key].join("-") + ".json",
  );
}

function measure(plan, cwd, output, request, inputs) {
  const stage = mkdtempSync(join(plan, ".gallery-measure-"));
  try {
    const input = join(stage, "input.json");
    const resultFile = join(stage, "entries.json");
    writeFileSync(
      input,
      JSON.stringify({
        backup: inputs.backup,
        ids: inputs.ids,
        checks: request.checkGroups,
        status: request.statuses[0],
      }),
      { mode: 0o600 },
    );
    inputs.checkInputs();
    const start = performance.now();
    const result = pnpm(
      cwd,
      ["exec", "vitest", "run", "--config", CENSUS_CONFIG],
      {
        ...process.env,
        ICM_GALLERY_CENSUS_INPUT: input,
        ICM_GALLERY_CENSUS_OUTPUT: resultFile,
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error("Gallery measurement failed in " + cwd);
    inputs.checkInputs();
    const { entries, netlistMarkRuleVersion } = JSON.parse(
      readFileSync(resultFile, "utf8"),
    );
    const report = {
      ...request,
      format: REPORT_FORMAT,
      version: REPORT_VERSION,
      netlistMarkRuleVersion,
      elapsedMs: Math.round(performance.now() - start),
      entries,
    };
    if (report.complete) validateCensusReport(report);
    writePrivateJson(output, report);
    return { ...report, path: output };
  } finally {
    rmSync(stage, { force: true, recursive: true });
  }
}

function measureRevision(root, plan, ref, output, request, inputs) {
  if (!ref) return measure(plan, root, output, request, inputs);
  const stage = realpathSync(mkdtempSync(join(plan, ".gallery-ref-")));
  const checkout = join(stage, "checkout");
  let added = false;
  let failed = false;
  try {
    git(
      root,
      "-c",
      "core.longpaths=true",
      "worktree",
      "add",
      "--detach",
      checkout,
      request.commit,
    );
    added = true;
    for (const file of HARNESS_FILES) {
      mkdirSync(dirname(join(checkout, file)), { recursive: true });
      copyFileSync(join(root, file), join(checkout, file));
    }
    const install = pnpm(checkout, [
      "install",
      "--frozen-lockfile",
      "--prefer-offline",
    ]);
    if (install.error) throw install.error;
    if (install.status !== 0)
      throw new Error("Could not install dependencies for " + ref);
    return measure(plan, checkout, output, request, inputs);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // Native removal handles pnpm junctions. Deregister this exact worktree
    // even if the filesystem could not remove every file.
    const errors = [];
    try {
      rmSync(stage, {
        force: true,
        recursive: true,
        maxRetries: 6,
        retryDelay: 150,
      });
    } catch (error) {
      errors.push(error);
    }
    if (added) {
      try {
        git(
          root,
          "-c",
          "core.longpaths=true",
          "worktree",
          "remove",
          "--force",
          checkout,
        );
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      const summary =
        "Could not clean the private measurement checkout: " +
        errors
          .map((error) =>
            error instanceof Error ? error.message : String(error),
          )
          .join("\n");
      if (failed) console.error(summary);
      else throw new Error(summary);
    }
  }
}

function runRevision(root, plan, ref, request, inputs, explicit) {
  const start = performance.now();
  const wanted = { ...request, ...checkoutIdentity(root, ref) };
  const output = reportPath(plan, wanted, explicit);
  const saved = reusableReport(savedReports(plan), wanted);
  const checkInputs = () => {
    inputs.checkSnapshot();
    if (harnessHash(root) !== wanted.harness)
      throw new Error("The census harness changed during measurement.");
    if (!ref && wanted.tree) {
      const current = checkoutIdentity(root);
      if (current.commit !== wanted.commit || current.tree !== wanted.tree)
        throw new Error("The checkout changed during measurement.");
    }
  };
  const report =
    saved ??
    measureRevision(root, plan, ref, output, wanted, {
      ...inputs,
      checkInputs,
    });
  if (saved && explicit) {
    const { path: savedPath, ...payload } = saved;
    if (savedPath !== output) writePrivateJson(output, payload);
    report.path = output;
  }
  checkInputs();
  console.log(
    saved
      ? "Reused matching measurement."
      : "Measured in " +
          ((performance.now() - start) / 1000).toFixed(1) +
          " s including preparation.",
  );
  console.log(summarizeReport(report));
  console.log("Report: " + report.path);
  return report;
}

function compare(plan, base, head) {
  const findings = compareReports(base, head);
  const key = createHash("sha256")
    .update(JSON.stringify([base.path, head.path]))
    .digest("hex")
    .slice(0, 16);
  const path = join(plan, "gallery-comparison-" + key + ".json");
  writePrivateJson(path, { base: base.path, head: head.path, findings });
  console.log(formatComparison(findings));
  console.log("Comparison details: " + path);
  return blockingFindings(findings) ? 1 : 0;
}

async function main(argv) {
  const options = parseCensusArguments(argv);
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (process.env.CI) throw new Error("Private Gallery census is local only.");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  if (options.compare) {
    const [base, head] = options.compare.map((path) => ({
      ...JSON.parse(readFileSync(path, "utf8")),
      path: resolve(path),
    }));
    return compare(galleryOutputDirectory(root), base, head);
  }

  const snapshot = snapshotInput(options.backup);
  if (
    snapshot.source === "community" &&
    options.source &&
    options.source !== snapshot.source
  )
    throw new Error("The cached Gallery snapshot belongs to Community.");
  const source = options.source ?? snapshot.source;
  const collection =
    options.scope === "representative"
      ? readCollection(options.collection ?? DEFAULT_COLLECTION_PATH)
      : null;
  if (collection && source !== collection.source)
    throw new Error(
      "The collection uses Community drawings. Declare --source community for a supplied Community snapshot.",
    );
  const fingerprint = options.plan
    ? null
    : await fingerprintSnapshot(snapshot.backup);
  const { ids, ...selection } = selectCensusDrawings(snapshot.backup, {
    ...options,
    collection,
  });
  const checkGroups = CHECK_GROUPS.filter(
    (group) => !options.checks || options.checks.includes(group),
  );
  console.log(
    "Gallery census plan (" +
      selection.scope +
      (selection.collectionVersion ? " " + selection.collectionVersion : "") +
      ", " +
      source +
      "): " +
      ids.length +
      "/" +
      selection.expectedCount +
      " selected drawings, checks " +
      checkGroups.join(", ") +
      (selection.complete ? "" : " (diagnostic)"),
  );
  if (options.plan) return 0;

  const request = {
    ...selection,
    ...(selection.complete
      ? {}
      : { diagnosticMembershipDigest: membershipDigest(ids) }),
    source,
    capturedAt: snapshot.capturedAt,
    snapshotHash: fingerprint.hash,
    statuses: [options.status],
    checkGroups,
    target: INSERT_TARGET,
    runtime: [
      process.platform,
      process.arch,
      process.version,
      process.env.npm_config_user_agent?.split(" ")[0] ?? "direct",
    ].join("/"),
    harness: harnessHash(root),
  };
  const inputs = {
    ids,
    backup: snapshot.backup,
    checkSnapshot: fingerprint.check,
  };
  const plan = galleryOutputDirectory(root);
  const head = runRevision(
    root,
    plan,
    options.ref,
    request,
    inputs,
    options.out,
  );
  if (!options.base) return 0;
  const base = runRevision(root, plan, options.base, request, inputs);
  return compare(plan, base, head);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  }
}
