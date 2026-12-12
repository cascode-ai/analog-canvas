import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  browserFixtureRoutes,
  browserSpecPath,
} from "./browser-fixture-routes.mjs";

import { collectChangedPaths, resolveRange } from "./validation-scope.mjs";
import { environmentTestLanes } from "./environment-test-lanes.mjs";

const root = resolve(import.meta.dirname, "../..");
const defaultCatalogPath = resolve(root, "config/validation-gates.json");
const distributionPath = "docs/agent/distribution.json";

// The plan runs before pnpm install. Read the source registry directly so a
// stale generated manifest cannot hide the very inputs it should describe.
async function agentInputGroups() {
  const registry = JSON.parse(
    await readFile(resolve(root, distributionPath), "utf8"),
  );
  const skills = registry.skills.flatMap(({ source, files }) =>
    files.map((file) => `${source}/${file}`),
  );
  return {
    agentDistribution: [
      distributionPath,
      "docs/agent/distribution.generated.json",
      "docs/agent/mcp/rnl-review-versions.md.tmpl",
      ...registry.documents
        .map(({ source }) => source)
        .filter((path) => path.startsWith("docs/")),
      ...Object.values(registry.templates),
      ...skills,
    ],
    agentApiHelp: [distributionPath, registry.templates.apiHelp],
    agentSkills: [distributionPath, ...skills],
  };
}

function normalized(path) {
  return path.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function escaped(value) {
  return value.replace(/[|\\{}()[\]^$+?.]/gu, "\\$&");
}

export function globPattern(pattern) {
  const tokens = escaped(normalized(pattern))
    .replaceAll("**", "\u0000")
    .replaceAll("*", "[^/]*")
    .replaceAll("\u0000/", "(?:.*/)?")
    .replaceAll("\u0000", ".*");
  return new RegExp(`^${tokens}$`, "u");
}

export function matchesAny(path, patterns) {
  const value = normalized(path);
  return patterns.some((pattern) => globPattern(pattern).test(value));
}

export async function loadGateCatalog(path = defaultCatalogPath) {
  const catalog = JSON.parse(await readFile(path, "utf8"));
  if (catalog.schemaVersion !== 1) {
    throw new Error("validation gate catalog schemaVersion must be 1");
  }
  if (!catalog.pathGroups || !catalog.gates || !catalog.fullFallback) {
    throw new Error("validation gate catalog is missing required sections");
  }
  Object.assign(catalog.pathGroups, await agentInputGroups());
  const ids = catalog.gates.map((gate) => gate.id);
  if (new Set(ids).size !== ids.length) {
    throw new Error("validation gate ids must be unique");
  }
  catalog.manualChecks = (catalog.manualChecks ?? []).map(({ id, groups }) => {
    const lane = environmentTestLanes[id];
    if (lane?.runner !== "playwright")
      throw new Error(`Unknown manual browser lane: ${id}`);
    return {
      id,
      groups,
      workflow: lane.workflow,
      job: lane.job,
      specs: lane.checks.map((check) => check.file),
      command: ["node", "scripts/run-environment-tests.mjs", id],
      requires: [
        lane.preparation,
        ...lane.files,
        ...Object.entries(lane.values).map(([key, value]) => `${key}=${value}`),
      ].join(" "),
    };
  });
  const manualSpecs = new Set(
    catalog.manualChecks.flatMap((check) => check.specs),
  );
  for (const gate of catalog.gates) {
    if (!Array.isArray(gate.command) || gate.command.length === 0) {
      throw new Error(`${gate.id}: command must be a non-empty array`);
    }
    if (!["preflight", "affected", "final"].includes(gate.stage)) {
      throw new Error(`${gate.id}: unsupported stage ${gate.stage}`);
    }
    for (const argument of [...gate.command, ...(gate.ci?.e2eArgs ?? [])]) {
      if (manualSpecs.has(argument))
        throw new Error(
          `${gate.id}: manual spec in ordinary gate: ${argument}`,
        );
    }
    for (const group of gate.groups ?? []) {
      if (!catalog.pathGroups[group]) {
        throw new Error(`${gate.id}: unknown path group ${group}`);
      }
    }
    for (const argument of gate.ci?.e2eArgs ?? []) {
      if (typeof argument !== "string" || !browserSpecPath.test(argument)) {
        throw new Error(`${gate.id}: unsafe CI browser argument ${argument}`);
      }
    }
  }
  return catalog;
}

/** A path is in a group when one pattern names it and no `!pattern` removes it. */
export function inPathGroup(path, patterns) {
  const removed = patterns
    .filter((pattern) => pattern.startsWith("!"))
    .map((pattern) => pattern.slice(1));
  return (
    matchesAny(
      path,
      patterns.filter((pattern) => !pattern.startsWith("!")),
    ) && !matchesAny(path, removed)
  );
}

function groupMatches(paths, catalog) {
  const groups = Object.fromEntries(
    Object.entries(catalog.pathGroups).map(([name, patterns]) => [
      name,
      paths.filter((path) => inPathGroup(path, patterns)),
    ]),
  );
  const distributed = new Set(groups.agentDistribution);
  groups.documentation = (groups.documentation ?? []).filter(
    (path) => !distributed.has(path),
  );
  return groups;
}

function applies(gate, context) {
  if (gate.when === "docs-only") return context.docsOnly;
  if (gate.when === "non-doc") return !context.docsOnly;
  return (gate.groups ?? []).some(
    (group) => context.groupPaths[group]?.length > 0,
  );
}

function matchedReasons(gate, context) {
  if (gate.when === "docs-only") return ["all changed paths are documentation"];
  if (gate.when === "non-doc")
    return ["the change contains non-documentation paths"];
  return (gate.groups ?? []).flatMap((group) =>
    context.groupPaths[group].map((path) => `${group}: ${path}`),
  );
}

function browserFixtureGate({ byFixture, specs }, manualChecks) {
  if (!byFixture.size) return null;
  const manualSpecs = new Set(manualChecks.flatMap((check) => check.specs));
  // Keep any catalog route for a fixture used only by a named environment lane.
  const ordinaryRoutes = [...byFixture].filter(
    ([, users]) =>
      !users.length || users.some((spec) => !manualSpecs.has(spec)),
  );
  if (!ordinaryRoutes.length) return null;
  const selected = ordinaryRoutes.some(([, users]) => !users.length)
    ? specs
    : ordinaryRoutes.flatMap(([, users]) => users);
  const e2eArgs = [...new Set(selected)]
    .filter((spec) => !manualSpecs.has(spec))
    .sort();
  if (!e2eArgs.length) return null;
  return {
    id: "browser-fixtures",
    stage: "affected",
    command: ["pnpm", "test:e2e:local", ...e2eArgs],
    ci: { e2eArgs },
    matchedPaths: ordinaryRoutes.map(([path]) => path),
    reasons: ordinaryRoutes.map(([path, users]) =>
      users.length
        ? `browser fixture: ${path}`
        : `unresolved browser fixture: ${path}`,
    ),
  };
}

export function planValidation(paths, catalog, scope) {
  const uniquePaths = [
    ...new Set(
      paths
        .map(normalized)
        .filter(Boolean)
        .filter((path) => !matchesAny(path, catalog.ignoredPaths ?? [])),
    ),
  ].sort();
  const groupPaths = groupMatches(uniquePaths, catalog);
  const documentation = new Set(groupPaths.documentation ?? []);
  const nonDocumentationPaths = uniquePaths.filter(
    (path) => !documentation.has(path),
  );
  const docsOnly = uniquePaths.length > 0 && nonDocumentationPaths.length === 0;
  const context = { docsOnly, groupPaths };
  const fixtures = browserFixtureRoutes(root, nonDocumentationPaths);
  const manualChecks = catalog.manualChecks ?? [];
  const fixtureGate = browserFixtureGate(fixtures, manualChecks);
  const matchedFixtures = new Set(fixtureGate?.matchedPaths);
  const browserContext = {
    docsOnly,
    groupPaths: Object.fromEntries(
      Object.entries(groupPaths).map(([group, paths]) => [
        group,
        paths.filter((path) => !matchedFixtures.has(path)),
      ]),
    ),
  };
  const knownPaths = new Set(
    Object.values(groupPaths)
      .flat()
      .filter((path) => !documentation.has(path)),
  );
  const unknownPaths = nonDocumentationPaths.filter(
    (path) => !knownPaths.has(path),
  );
  const gateContractPaths = (
    catalog.fullFallback.gateContractGroups ?? []
  ).flatMap((group) => groupPaths[group] ?? []);
  const fullReasons = [
    ...gateContractPaths.map((path) => `gate contract changed: ${path}`),
    ...unknownPaths.map(
      (path) => `unclassified non-documentation path: ${path}`,
    ),
  ];

  const selected = catalog.gates.flatMap((gate) => {
    if (gate.id === "test-impact" && scope) {
      if (scope.base === scope.head) return [];
      return [
        { ...gate, reasons: ["check each committed change in the range"] },
      ];
    }
    const browser = Boolean(gate.ci?.e2eArgs?.length);
    const gateContext = browser ? browserContext : context;
    if (!uniquePaths.length || !applies(gate, gateContext)) return [];
    const matched = { ...gate, reasons: matchedReasons(gate, gateContext) };
    if (browser)
      matched.matchedPaths = (gate.groups ?? []).flatMap(
        (group) => gateContext.groupPaths[group],
      );
    return [matched];
  });

  if (fixtureGate) {
    const firstBrowser = selected.findIndex((gate) => gate.ci?.e2eArgs?.length);
    selected.splice(
      firstBrowser < 0 ? selected.length : firstBrowser,
      0,
      fixtureGate,
    );
  }

  if (fullReasons.length > 0) {
    for (const id of [
      catalog.fullFallback.preflightGate,
      catalog.fullFallback.affectedGate,
      catalog.fullFallback.finalGate,
    ].filter(Boolean)) {
      if (!selected.some((gate) => gate.id === id)) {
        const gate = catalog.gates.find((candidate) => candidate.id === id);
        if (!gate)
          throw new Error(`full fallback references unknown gate ${id}`);
        selected.push({ ...gate, reasons: fullReasons });
      }
    }
  }

  const superseded = new Set(selected.flatMap((gate) => gate.supersedes ?? []));
  if (
    fixtureGate &&
    selected.some((gate) => gate.id === catalog.fullFallback.finalGate)
  )
    superseded.add(fixtureGate.id);
  const gates = selected.filter((gate) => !superseded.has(gate.id));

  return {
    ...scope,
    paths: uniquePaths,
    docsOnly,
    groupPaths,
    unknownPaths,
    requiresFull: fullReasons.length > 0,
    fullReasons,
    selectedGates: selected,
    manualChecks: manualChecks.flatMap((check) => {
      const reasons = applies(check, context)
        ? matchedReasons(check, context)
        : [];
      for (const [path, users] of fixtures.byFixture)
        if (check.specs.some((spec) => users.includes(spec)))
          reasons.push(`browser fixture: ${path}`);
      return uniquePaths.length && reasons.length
        ? [{ ...check, reasons }]
        : [];
    }),
    gates,
  };
}

/** Batch compatible browser selections; flags and other commands keep their order. */
export function executionGates(plan, stage) {
  const runs = [];
  let browser;
  for (const gate of plan.gates.filter((item) => item.stage === stage)) {
    const [program, script, ...specs] = gate.command;
    if (
      program !== "pnpm" ||
      script !== "test:e2e:local" ||
      !specs.length ||
      !specs.every((spec) => browserSpecPath.test(spec))
    ) {
      runs.push(gate);
      browser = undefined;
      continue;
    }
    if (!browser) {
      browser = {
        ...gate,
        id: "browser-workflows",
        command: [program, script],
        reasons: [],
      };
      runs.push(browser);
    }
    browser.command = [...new Set([...browser.command, ...specs])];
    browser.reasons = [...new Set([...browser.reasons, ...gate.reasons])];
  }
  return runs;
}

/** Only the two planning commands support a hypothetical set of paths. */
export function planForPathsOrGit(args, catalog) {
  if (!args.includes("--path")) return planGitValidation(args, catalog);
  if (args.includes("--base") || args.includes("--working-copy")) {
    throw new Error("Choose --path or a Git comparison, not both.");
  }
  const paths = args.flatMap((value, index) => {
    if (value !== "--path") return [];
    const path = args[index + 1];
    if (!path || path.startsWith("--"))
      throw new Error("--path requires a file.");
    return [path];
  });
  return planValidation(paths, catalog);
}

export function planGitValidation(args, catalog) {
  const range = resolveRange(args);
  const changes = collectChangedPaths(range, {
    ignoredPaths: catalog.ignoredPaths,
  });
  return planValidation(
    [...changes.committedPaths, ...changes.workingPaths],
    catalog,
    { ...range, ...changes },
  );
}

export function formatScope(plan) {
  const working = new Set(plan.workingPaths);
  const committed = new Set(plan.committedPaths);
  return (
    [
      ...(plan.head ? [`Base: ${plan.base}  Head: ${plan.head}`] : []),
      `Changed paths: ${plan.paths.length}`,
      ...plan.paths.map((path) => {
        const source = [
          committed.has(path) && "committed",
          working.has(path) && "working copy",
        ].filter(Boolean);
        return `  ${JSON.stringify(path)} (${source.join(", ") || "explicit"})`;
      }),
    ].join("\n") + "\n"
  );
}

export function renderCommand(command, base) {
  return command.map((part) => part.replaceAll("{base}", base));
}

export function windowsCommandLine(command) {
  const unsafe = command.find(
    (part) => !/^[A-Za-z0-9_./:@=,+*{}~-]+$/u.test(part),
  );
  if (unsafe) {
    throw new Error(
      `Refusing to pass an unsafe validation-gate argument to cmd.exe: ${unsafe}`,
    );
  }
  return command.join(" ");
}

function manualEvidenceLines(plan) {
  if (!plan.manualChecks?.length) return [];
  return [
    "",
    "Manual evidence (separate from automatic / required merge checks):",
    ...plan.manualChecks.flatMap((check) => [
      `  - ${check.id}: ${check.workflow} / ${check.job}${check.workflowInputs ? ` ${JSON.stringify(check.workflowInputs)}` : ""}`,
      `    Local command after preparation: ${check.command.join(" ")}`,
      `    Requires: ${check.requires}`,
      `    Selected by: ${check.reasons.join(", ")}`,
    ]),
  ];
}

function planMode(plan) {
  if (!plan.paths.length) return "no changed paths";
  return plan.docsOnly ? "documentation-only" : "implementation";
}

export function formatGatePlan(
  plan,
  { base = plan.base ?? "origin/main" } = {},
) {
  const lines = [
    "Validation gate plan",
    formatScope(plan).trimEnd(),
    `Mode: ${planMode(plan)}`,
    `Full fallback: ${plan.requiresFull ? "required" : "not required"}`,
  ];
  if (plan.fullReasons.length > 0) {
    lines.push(...plan.fullReasons.map((reason) => `  - ${reason}`));
  }
  for (const stage of ["preflight", "affected", "final"]) {
    const gates = executionGates(plan, stage);
    lines.push(`${stage}:`);
    if (gates.length === 0) lines.push("  - (none)");
    for (const gate of gates) {
      lines.push(
        `  - ${gate.id}: ${renderCommand(gate.command, base).join(" ")}`,
      );
      for (const reason of gate.reasons.slice(0, 3)) {
        lines.push(`      ${reason}`);
      }
      if (gate.reasons.length > 3) {
        lines.push(`      +${gate.reasons.length - 3} more matching paths`);
      }
    }
  }
  return `${[...lines, ...manualEvidenceLines(plan)].join("\n")}\n`;
}

export function formatGatePlanMarkdown(
  plan,
  { base = plan.base ?? "origin/main" } = {},
) {
  const lines = [
    "## Advisory validation gate plan",
    "",
    `- Base: \`${base}\``,
    ...(plan.head ? [`- Head: \`${plan.head}\``] : []),
    `- Changed paths: ${plan.paths.length}`,
    `- Mode: ${planMode(plan)}`,
    `- Full fallback: ${plan.requiresFull ? "required" : "not required"}`,
    "",
    "| Stage | Gate | Command |",
    "| --- | --- | --- |",
  ];
  for (const gate of ["preflight", "affected", "final"].flatMap((stage) =>
    executionGates(plan, stage),
  )) {
    lines.push(
      `| ${gate.stage} | \`${gate.id}\` | \`${renderCommand(gate.command, base).join(" ")}\` |`,
    );
  }
  if (plan.gates.length === 0) lines.push("| - | - | No changed paths |\n");
  if (plan.fullReasons.length > 0) {
    lines.push("", "Full-fallback reasons:", "");
    lines.push(...plan.fullReasons.map((reason) => `- ${reason}`));
  }
  return `${[...lines, ...manualEvidenceLines(plan)].join("\n")}\n`;
}

export function runGateCommand(gate, { base = "origin/main" } = {}) {
  const [program, ...args] = renderCommand(gate.command, base);
  const windows = process.platform === "win32";
  const executable = windows ? (process.env.ComSpec ?? "cmd.exe") : program;
  const spawnArgs = windows
    ? ["/d", "/s", "/c", windowsCommandLine([program, ...args])]
    : args;
  process.stdout.write(`\n[gate:${gate.id}] ${[program, ...args].join(" ")}\n`);
  const result = spawnSync(executable, spawnArgs, {
    env: { ...process.env, ...gate.env },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const error = new Error(
      `${gate.id} failed with exit code ${result.status}`,
    );
    error.exitCode = result.status;
    throw error;
  }
}

/** Plan all steps first so a failure leaves an explicit list of unrun checks. */
export function runValidationSteps(label, steps, base) {
  const summary = [];
  for (const gate of steps) {
    if (gate.skipped) {
      summary.push(`Skipped: ${gate.id} — ${gate.skipped}`);
      continue;
    }
    if (process.exitCode) {
      summary.push(
        `Not started: ${gate.id} (${renderCommand(gate.command, base).join(" ")})`,
      );
      continue;
    }
    const started = Date.now();
    let status = "Passed";
    try {
      runGateCommand(gate, { base });
    } catch (error) {
      status = "Failed";
      console.error(error.message);
      process.exitCode = error.exitCode ?? 1;
    }
    const duration = ((Date.now() - started) / 1000).toFixed(1);
    summary.push(`${status}: ${gate.id} (${duration} s)`);
  }
  console.log(
    `\n${label}:${summary.length ? "\n" + summary.join("\n") : " no checks selected, no checks ran."}`,
  );
}

export function reportPendingGates(gates, base) {
  for (const gate of gates) {
    const command = renderCommand(gate.command, base).join(" ");
    console.log(`Pending ${gate.stage}: ${gate.id} (${command})`);
  }
}
