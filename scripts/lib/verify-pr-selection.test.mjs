import { describe, expect, it } from "vitest";

import {
  browserSpecPaths,
  changedBrowserCases,
  changedLines,
  formattedPaths,
  lintPaths,
  oversizedProductFiles,
  PRODUCT_FILE_LINE_LIMIT,
  strictUnitRun,
  testStartLines,
  unitSourcePaths,
  unitTestCommand,
  buildBoundaryGates,
} from "./verify-pr-selection.mjs";
import { loadGateCatalog, planValidation } from "./validation-gates.mjs";

import { planGalleryValidation } from "./gallery-validation-plan.mjs";

const catalog = await loadGateCatalog();

const changed = [
  "packages/netlist/src/extract.ts",
  "packages/netlist/src/extract.test.ts",
  "apps/editor/src/features/component-insert/use-component-placement.ts",
  "apps/editor/e2e/gallery.spec.ts",
  "apps/mcp-server/src/resources.generated.ts",
  "scripts/verify-pr.mjs",
  "docs/agent/shared/authoring.md",
  "docs/agent/distribution.generated.json",
  "config/validation-gates.json",
  "fixtures/ngspice-failures/parallel-sources.log",
];

describe("verify:pr selection", () => {
  it("selects real web and offline builds for shared account/chrome changes even without test imports", () => {
    for (const path of [
      "apps/editor/src/components/account.tsx",
      "apps/editor/src/app/editor-app-chrome.tsx",
      "apps/editor/vite.desktop.config.ts",
    ]) {
      expect(
        buildBoundaryGates(planValidation([path], catalog)).map(
          (gate) => gate.command,
        ),
      ).toEqual([["pnpm", "test:editor-build"]]);
    }
    expect(
      buildBoundaryGates(planValidation(["worker/gallery.ts"], catalog)),
    ).toEqual([]);
  });

  it("traces a leaf but runs full units for shared, unknown, configuration and deleted inputs", () => {
    const leaf = "apps/editor/src/components/account.tsx";
    const choose = (paths, present = paths) =>
      unitTestCommand(planValidation(paths, catalog), present);
    expect(choose([leaf])).toEqual([
      "pnpm",
      "exec",
      "vitest",
      "related",
      "--run",
      "--maxWorkers=2",
      "--passWithNoTests",
      leaf,
    ]);
    for (const path of [
      "packages/model/src/schema.ts",
      "tooling/unknown.toml",
      "vitest.config.ts",
      "apps/editor/vite.config.ts",
      "apps/editor/vite.desktop.config.ts",
      "apps/editor/census/vitest.config.ts",
      "pnpm-lock.yaml",
      "fixtures/example.json",
    ])
      expect(choose([path]), path).toEqual(["pnpm", "test:local"]);
    expect(choose([leaf], [])).toEqual(["pnpm", "test:local"]);
    expect(choose(["docs/user/getting-started.md"])).toBeNull();
    expect(choose(["apps/editor/e2e/copy-paste.spec.ts"])).toBeNull();
  });

  it.each([
    ["runner", "scripts/test-standalone-setup.mjs"],
    ["shared contract test", "packages/model/src/schema.test.ts"],
    ["generator", "scripts/generate-component-library.mjs"],
    ["shared fixture", "fixtures/projects/minimal/project.icproj.json"],
    ["selection rules", "scripts/lib/verify-pr-selection.mjs"],
    ["unknown input", "tooling/unknown.toml"],
  ])("keeps full units for a mixed ordinary test and %s change", (_, path) => {
    const paths = ["apps/editor/src/components/account.test.tsx", path];
    expect(unitTestCommand(planValidation(paths, catalog), paths)).toEqual([
      "pnpm",
      "test:local",
    ]);
  });

  it("traces a test's shared helper strictly and falls back if either path was deleted", () => {
    const paths = [
      "apps/editor/src/features/netlist-export/rnl-core.test-support.ts",
      "apps/editor/src/features/netlist-export/rnl-round-trip.test.ts",
    ];
    const plan = planValidation(paths, catalog);
    expect(unitTestCommand(plan, paths)).toEqual([
      "pnpm",
      "exec",
      "vitest",
      "related",
      "--run",
      "--maxWorkers=2",
      "--no-passWithNoTests",
      ...paths,
    ]);
    for (const deleted of paths)
      expect(
        unitTestCommand(
          plan,
          paths.filter((path) => path !== deleted),
        ),
      ).toEqual(["pnpm", "test:local"]);
  });

  it("checks the files format:check reads, and no others", () => {
    // config/, most of docs/, fixtures/ and worker/ are outside format:check's
    // globs: generated artifacts there keep their generator's layout.
    expect(
      formattedPaths([
        ...changed,
        "fixtures/agent-api/agent-circuit.openapi.json",
        "worker/agent-session-do.ts",
        "docs/references/manifest.json",
        "package.json",
      ]),
    ).toEqual([
      "packages/netlist/src/extract.ts",
      "packages/netlist/src/extract.test.ts",
      "apps/editor/src/features/component-insert/use-component-placement.ts",
      "apps/editor/e2e/gallery.spec.ts",
      "apps/mcp-server/src/resources.generated.ts",
      "scripts/verify-pr.mjs",
      "docs/references/manifest.json",
      "package.json",
    ]);
  });

  it("traces unit tests from workspace code, not browser specs or generated files", () => {
    expect(unitSourcePaths(changed)).toEqual([
      "packages/netlist/src/extract.ts",
      "packages/netlist/src/extract.test.ts",
      "apps/editor/src/features/component-insert/use-component-placement.ts",
      "scripts/verify-pr.mjs",
    ]);
    // A changed test file runs strictly, so a describe its edit emptied
    // fails here as it would in the merge queue.
    expect(strictUnitRun(unitSourcePaths(changed))).toBe(true);
    expect(strictUnitRun(["scripts/verify-pr.mjs"])).toBe(false);
  });

  it("lints workspace code, tests and specs, and everything when the rules or types change", () => {
    // .oxlintrc.json skips the generated file, as a whole-repo run does.
    expect(lintPaths([...changed, "worker/agent-session-do.ts"])).toEqual([
      "packages/netlist/src/extract.ts",
      "packages/netlist/src/extract.test.ts",
      "apps/editor/src/features/component-insert/use-component-placement.ts",
      "apps/editor/e2e/gallery.spec.ts",
      "apps/mcp-server/src/resources.generated.ts",
      "scripts/verify-pr.mjs",
      "worker/agent-session-do.ts",
    ]);
    for (const config of [
      ".oxlintrc.json",
      "tsconfig.json",
      "tsconfig.base.json",
      "packages/model/tsconfig.json",
    ])
      expect(lintPaths(["docs/README.md", config])).toEqual([
        "apps",
        "packages",
        "worker",
        "scripts",
      ]);
  });

  it("routes a device-binding change to representative netlisting", () => {
    expect(
      planGalleryValidation(["packages/devices/src/reviewed-external.ts"]),
    ).toMatchObject({
      census: { scope: "representative", checks: ["netlist"] },
      focused: [],
    });
  });

  it("selects focused transform and copy without traversing the Gallery", () => {
    expect(
      planGalleryValidation([
        "packages/derived/src/instance-label-placement.ts",
        "apps/editor/src/features/clipboard/system-clipboard.ts",
      ]),
    ).toMatchObject({
      census: null,
      focused: [{ check: "transform" }, { check: "copy" }],
    });
    const plannedCopy = planGalleryValidation([
      "packages/edit-engine/src/project-cell-import.ts",
    ]);
    expect(plannedCopy.focused[0].tests).toContain(
      "apps/editor/src/features/clipboard/bus-copy.test.ts",
    );
    expect(plannedCopy.census.checks).toEqual(["insert"]);
  });

  it("escalates affected census behaviors without expanding focused contracts", () => {
    const migration = [
      "packages/project-protocol/src/previous-to-current.ts",
      "packages/derived/src/instance-label-placement.ts",
    ];
    const routine = planGalleryValidation(migration);
    expect(routine.census).toMatchObject({
      scope: "representative",
      checks: ["load", "netlist", "insert"],
    });
    const major = planGalleryValidation(migration, { full: true });
    expect(major).toMatchObject({
      focused: routine.focused,
      census: { scope: "full", checks: routine.census.checks },
    });
    expect(major.census.reasons[0].reasons[0].paths).toEqual([migration[0]]);
    expect(
      planGalleryValidation([
        "apps/editor/src/features/editor-shell/gallery-example-commands.ts",
      ]),
    ).toMatchObject({
      census: { scope: "representative", checks: ["insert"] },
      focused: [],
    });
  });

  it("skips the Gallery for unrelated UI, simulation-only helpers and check files", () => {
    expect(
      planGalleryValidation(
        [
          "apps/editor/src/app/App.tsx",
          "packages/netlist/src/simulation-source-ngspice.ts",
          "packages/devices/src/reviewed-external.test.ts",
          "apps/editor/census/gallery-entry.test.ts",
        ],
        { full: true },
      ),
    ).toEqual({ census: null, focused: [] });
  });

  it("selects actual selection commands, changed device definitions and electrical file migrations", () => {
    expect(
      planGalleryValidation([
        "apps/editor/src/features/selection/use-selection-interaction.ts",
      ]),
    ).toMatchObject({
      census: null,
      focused: [{ check: "transform" }, { check: "copy" }],
    });
    const device = "packages/components/definitions/npn.json";
    expect(planGalleryValidation([device]).focused[1]).toMatchObject({
      check: "copy",
      componentDefinitions: [device],
    });
    for (const path of [
      "packages/project-protocol/src/transforms/reviewed-size.ts",
      "packages/project-protocol/src/project-file-short-fields.ts",
      "packages/project-protocol/src/owned-project-file.ts",
      "packages/project-protocol/src/compact-project-file.ts",
      "packages/devices/src/external-passive-endpoints.ts",
    ]) {
      expect(planGalleryValidation([path]).census?.checks).toEqual([
        "load",
        "netlist",
        "insert",
      ]);
    }
  });

  it("warns about changed product files past the soft size limit, not tests or generated files", () => {
    const lines = (count) => "x\n".repeat(count);
    const files = new Map([
      ["packages/netlist/src/extract.ts", lines(3890)],
      ["packages/netlist/src/extract.test.ts", lines(5000)],
      ["apps/editor/e2e/gallery.spec.ts", lines(6437)],
      ["apps/mcp-server/src/resources.generated.ts", lines(9000)],
      ["apps/editor/src/agent/live-agent-editor.test-support.ts", lines(1200)],
      ["packages/agent-client/src/test-support/fake-relay.ts", lines(1200)],
      ["worker/simulation.test-fixture.ts", lines(1200)],
      ["apps/editor/census/gallery.census.ts", lines(1200)],
      ["scripts/verify-pr.mjs", lines(1200)],
      ["worker/gallery-do.ts", lines(4090)],
      // A file exactly at the limit gets no warning; one line more, the
      // last without a newline, does.
      ["apps/editor/src/app/App.tsx", lines(PRODUCT_FILE_LINE_LIMIT)],
      [
        "containers/simulation/gateway.mjs",
        `${lines(PRODUCT_FILE_LINE_LIMIT)}x`,
      ],
    ]);
    expect(
      oversizedProductFiles([...files.keys()], (path) => files.get(path)),
    ).toEqual([
      { path: "worker/gallery-do.ts", lines: 4090 },
      { path: "packages/netlist/src/extract.ts", lines: 3890 },
      {
        path: "containers/simulation/gateway.mjs",
        lines: PRODUCT_FILE_LINE_LIMIT + 1,
      },
    ]);
    expect(
      oversizedProductFiles(["docs/README.md"], () => lines(2000)),
    ).toEqual([]);
  });

  it("runs only the browser cases a change adds or edits", () => {
    expect(browserSpecPaths(changed)).toEqual([
      "apps/editor/e2e/gallery.spec.ts",
    ]);
    const spec = [
      'import { test } from "@playwright/test";', // 1
      "function helper() {}", // 2
      'test("first", async () => {', // 3
      '  test.skip(process.env.CI !== undefined, "local only");', // 4
      "  test.slow();", // 5
      "});", // 6
      'test.describe("group", () => {', // 7
      "  test(`second ${1}`, async () => {", // 8
      "    helper();", // 9
      "  });", // 10
      "});", // 11
    ].join("\n");
    expect(testStartLines(spec)).toEqual([3, 8]);
    expect(changedLines("@@ -4,0 +5,2 @@\n+a\n+b\n@@ -9 +11 @@\n")).toEqual([
      5, 6, 11,
    ]);
    expect(changedLines("@@ -20,3 +19,0 @@\n")).toEqual([19]);
    const file = "apps/editor/e2e/example.spec.ts";
    expect(changedBrowserCases(file, spec, [4, 5])).toEqual([`${file}:3`]);
    expect(changedBrowserCases(file, spec, [9, 5])).toEqual([
      `${file}:3`,
      `${file}:8`,
    ]);
    // A change the tests share runs the whole file.
    expect(changedBrowserCases(file, spec, [2, 9])).toEqual([file]);
    expect(changedBrowserCases(file, spec, [])).toEqual([]);
  });
});
