import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

function check(needs) {
  return spawnSync(process.execPath, ["scripts/check-core-results.mjs"], {
    env: { ...process.env, CORE_NEEDS: JSON.stringify(needs) },
    encoding: "utf8",
  });
}

const fullOutputs = {
  heavy: "true",
  mode: "full",
  browser: "true",
  browser_needs_mcp: "true",
  regional_python: "true",
  unit_mode: "full",
  unit_args: "",
  unit_strict: "false",
  build: "true",
  unit_built: "true",
  performance: "true",
  release: "true",
  release_editor: "true",
  release_desktop: "true",
  release_golden: "true",
  release_agent_artifacts: "true",
  release_mcp: "true",
};

const passing = {
  changes: { result: "success", outputs: fullOutputs },
  core_build: { result: "success" },
  core_static: { result: "success" },
  core_unit: { result: "success" },
  core_unit_built: { result: "success" },
  core_performance: { result: "success" },
  core_release: { result: "success" },
};

describe("Core required check", () => {
  it("accepts a successful full or scoped implementation plan", () => {
    expect(check(passing).status).toBe(0);
    // Scoped plan skipping unplanned build/release/perf/standalone jobs passes.
    const scoped = check({
      changes: {
        result: "success",
        outputs: {
          heavy: "true",
          mode: "non-browser",
          browser: "false",
          browser_needs_mcp: "false",
          regional_python: "false",
          unit_mode: "affected",
          unit_args: "worker/index.test.ts",
          unit_strict: "true",
          build: "false",
          unit_built: "false",
          performance: "false",
          release: "false",
          release_editor: "false",
          release_desktop: "false",
          release_golden: "false",
          release_agent_artifacts: "false",
          release_mcp: "false",
        },
      },
      core_static: { result: "success" },
      core_unit: { result: "success" },
      core_build: { result: "skipped" },
      core_unit_built: { result: "skipped" },
      core_performance: { result: "skipped" },
      core_release: { result: "skipped" },
    });
    expect(scoped.status).toBe(0);
    expect(scoped.stdout).toContain("core_static success");
    expect(scoped.stdout).toContain(
      "core_unit_built skipped (unit_built=false)",
    );
    expect(scoped.stdout).toContain("release_agent_artifacts skipped");
    const result = check({ ...passing, changes: { result: "failure" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("changes");
  });

  for (const job of Object.keys(passing)) {
    for (const result of ["failure", "cancelled", "skipped", undefined]) {
      it(`rejects ${job} when its result is ${result}`, () => {
        expect(check({ ...passing, [job]: { result } }).status).toBe(1);
      });
    }
  }

  it.each([
    { heavy: undefined },
    { heavy: "false" },
    { regional_python: undefined },
    { unit_strict: undefined },
    { unit_mode: undefined },
    { unit_mode: "affected", unit_args: "" },
    { unit_mode: "affected", unit_args: undefined },
    { unit_strict: "true" },
    { unit_args: "worker/index.ts" },
    { release: undefined },
    { mode: undefined },
    { browser: undefined },
    { browser: "false" },
    { browser_needs_mcp: undefined },
    { browser_needs_mcp: "false" },
    { release_agent_artifacts: undefined },
    {
      release_editor: "false",
      release_desktop: "false",
      release_golden: "false",
      release_agent_artifacts: "false",
      release_mcp: "false",
    },
    { build: "false", release: "true" },
  ])("rejects absent or inconsistent planning outputs %o", (overrides) => {
    expect(
      check({
        ...passing,
        changes: {
          result: "success",
          outputs: { ...fullOutputs, ...overrides },
        },
      }).status,
    ).toBe(1);
  });
  it("cannot skip a unit job with pending inputs", () => {
    const outputs = { ...fullOutputs, unit_mode: "none" };
    const run = (overrides) =>
      check({
        ...passing,
        changes: { result: "success", outputs: { ...outputs, ...overrides } },
        core_unit: { result: "skipped" },
      }).status;
    expect(run({})).toBe(0);
    expect(run({ unit_args: "worker/index.ts" })).toBe(1);
    expect(run({ unit_strict: "true" })).toBe(1);
  });
});
