import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import vitestConfig from "../vitest.config.ts";
import { STATIC_CHECK_COMMANDS } from "./ci-static.mjs";
import { UNIT_SHARD_PROJECTS } from "./run-unit-shard.mjs";
import { permitsCondition, workflow } from "./test-support/workflow.mjs";

const { jobs } = await workflow(".github/workflows/ci.yml");
const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts;
const dependencies = (job) => [job.needs].flat().sort();
const stepRunning = (job, command) =>
  job.steps.find((step) => step.run?.trim() === command);

function enabled(job, event, changes, successful = true) {
  return permitsCondition(
    job.if,
    { github: { event_name: event }, needs: { changes } },
    { successful },
  );
}

describe("CI workflow", () => {
  it("keeps the required check names branch protection depends on", () => {
    expect(jobs.core.name).toBe("Core contracts");
    expect(jobs.browser.name).toBe("Browser tests");
  });

  it("fails each required check when the job it aggregates fails", () => {
    expect(dependencies(jobs.core)).toEqual([
      "changes",
      "core_build",
      "core_performance",
      "core_release",
      "core_static",
      "core_unit",
      "core_unit_built",
    ]);
    expect(
      stepRunning(jobs.core, "node scripts/check-core-results.mjs").env,
    ).toMatchObject({ CORE_NEEDS: "${{ toJSON(needs) }}" });
    expect(dependencies(jobs.browser)).toEqual(["browser_shard", "changes"]);
    expect(
      stepRunning(jobs.browser, 'test "$SHARD_RESULT" = "success"').env,
    ).toMatchObject({ SHARD_RESULT: "${{ needs.browser_shard.result }}" });
    const changes = {
      result: "success",
      outputs: { heavy: "true", browser: "true" },
    };
    for (const job of [jobs.core, jobs.browser])
      expect(enabled(job, "merge_group", changes, false)).toBe(true);
    expect(enabled(jobs.browser, "pull_request", changes)).toBe(false);
    expect(
      enabled(jobs.browser, "merge_group", { outputs: { browser: "false" } }),
    ).toBe(false);
  });

  it("runs the aggregate for a broken plan but skips PRs and confirmed documentation", () => {
    const permits = (event, result, outputs) =>
      enabled(jobs.core, event, { result, outputs }, result === "success");
    expect(permits("pull_request", "success", { heavy: "true" })).toBe(false);
    expect(
      permits("merge_group", "success", {
        heavy: "false",
        mode: "documentation",
      }),
    ).toBe(false);
    for (const result of ["failure", "cancelled", "skipped"])
      expect(permits("merge_group", result, {})).toBe(true);
    expect(permits("merge_group", "success", {})).toBe(true);
    expect(permits("merge_group", "success", { heavy: "true" })).toBe(true);
  });

  it("blocks the queue on either Knip mode, lint errors and stale Agent sources", () => {
    const job = jobs.core_static;
    const plan = { outputs: { heavy: "true" } };
    expect(enabled(job, "merge_group", plan)).toBe(true);
    expect(enabled(job, "pull_request", plan)).toBe(false);
    const step = stepRunning(job, "pnpm ci:static");
    expect(step.if).toBeUndefined();
    for (const item of [job, step])
      expect([undefined, "false"]).toContain(item["continue-on-error"]);
    expect(scripts["ci:static"]).toBe("node scripts/ci-static.mjs");
    expect(STATIC_CHECK_COMMANDS).toEqual(
      expect.arrayContaining([
        "pnpm deadcode",
        "pnpm lint -- --quiet",
        "pnpm agent-docs:generated:check",
        "pnpm typecheck",
        "pnpm format:check",
      ]),
    );
    expect(scripts.deadcode.split(" && ")).toEqual([
      "knip --config config/knip.config.js --no-progress",
      "knip --config config/knip.config.js --production --no-progress",
    ]);
  });

  it("starts static, shared build and unit shards with the plan; built-package consumers after the build", () => {
    for (const id of ["core_static", "core_build", "core_unit"])
      expect(dependencies(jobs[id])).toEqual(["changes"]);
    for (const id of ["core_unit_built", "core_performance", "core_release"]) {
      expect(dependencies(jobs[id])).toEqual(["changes", "core_build"]);
      expect(
        jobs[id].steps.find(
          (step) => step.uses === "actions/download-artifact@v4",
        ).with,
      ).toMatchObject({
        "artifact-ids": "${{ needs.core_build.outputs.artifact_id }}",
      });
    }
    expect(
      jobs.core_static.steps.find((step) => step.uses === "actions/checkout@v4")
        .with["fetch-depth"],
    ).toBe("0");
    expect(stepRunning(jobs.core_static, "pnpm ci:static").env).toMatchObject({
      FORMAT_BASE_SHA: "${{ github.event.merge_group.base_sha }}",
    });
    // Core release runs the built release checks in order, except the
    // editing budgets, which Core performance runs beside it.
    for (const id of [
      "core_static",
      "core_build",
      "core_unit",
      "core_unit_built",
      "core_release",
      "core_performance",
      "browser_shard",
    ]) {
      expect(stepRunning(jobs[id], "node scripts/pdk-sync.mjs")).toBeDefined();
      const cacheStep = jobs[id].steps.find(
        (step) =>
          step.uses === "actions/cache@v4" && step.with?.path === ".pdk-cache",
      );
      expect(cacheStep).toBeDefined();
      expect(cacheStep.with.key).toBe(
        "pdk-cache-${{ hashFiles('config/pdk-lock.json') }}",
      );
      const installIndex = jobs[id].steps.findIndex(
        (step) => step.run?.trim() === "pnpm install --frozen-lockfile",
      );
      expect(jobs[id].steps.indexOf(cacheStep)).toBeLessThan(installIndex);
    }
    const checksOf = (id) =>
      jobs[id].steps.filter(
        (step) =>
          step.run?.startsWith("node scripts/") &&
          step.run !== "node scripts/pdk-sync.mjs" &&
          !step.run.startsWith("node scripts/ci-package-build"),
      );
    const baseline = "node scripts/performance-baseline.mjs";
    expect(checksOf("core_release").map((step) => step.run.trim())).toEqual(
      scripts["release:verify:built"]
        .split(" && ")
        .filter((check) => check !== baseline),
    );
    expect(checksOf("core_performance").map((step) => step.run.trim())).toEqual(
      [baseline],
    );
    expect(
      stepRunning(
        jobs.core_performance,
        "node scripts/ci-package-build.mjs verify",
      ),
    ).toBeDefined();
    const checks = ["core_release", "core_performance"].flatMap(checksOf);
    for (const step of [
      ...checks,
      stepRunning(jobs.core_release, "pnpm test:desktop-build"),
    ])
      expect(step["timeout-minutes"]).toBe("5");
    expect(
      stepRunning(jobs.core_release, "pnpm test:desktop-build").if,
    ).toContain("release_desktop");
    expect(
      stepRunning(
        jobs.core_release,
        "node scripts/editor-production-smoke.mjs --check",
      ).if,
    ).toContain("release_editor");
    expect(
      stepRunning(jobs.core_release, "node scripts/visual-golden.mjs --check")
        .if,
    ).toContain("release_golden");
    expect(
      stepRunning(
        jobs.core_release,
        "node scripts/agent-api-artifacts.mjs --check",
      ).if,
    ).toContain("release_agent_artifacts");
    expect(
      stepRunning(
        jobs.core_release,
        "node scripts/mcp-release-interfaces.mjs --check",
      ).if,
    ).toContain("release_mcp");
    for (const command of [
      "pnpm mcp:consumers",
      "node scripts/package-mcp.mjs",
      "node scripts/package-release.mjs",
    ])
      expect(stepRunning(jobs.core_release, command).if).toContain(
        "release_mcp",
      );
    expect(
      stepRunning(jobs.core_release, "node scripts/mcp-release-smoke.mjs").if,
    ).toContain("release_mcp");
  });

  it("retains each browser shard report on failure without hiding its result", () => {
    const report = jobs.browser_shard.steps.find(
      (step) => step.uses === "actions/upload-artifact@v4",
    );
    for (const state of [
      { successful: true },
      { successful: false },
      { successful: true, cancelled: true },
    ])
      expect(permitsCondition(report.if, {}, state)).toBe(true);
    expect(report.with).toMatchObject({
      path: "test-results/e2e-report.json",
      name: "browser-report-${{ strategy.job-index }}-${{ github.run_attempt }}",
    });
    for (const item of [jobs.browser_shard, ...jobs.browser_shard.steps])
      expect([undefined, "false"]).toContain(item["continue-on-error"]);
    expect(
      jobs.browser_shard.steps.some((step) =>
        step.run?.includes(
          'node scripts/run-e2e-shard.mjs --shard=${{ matrix.shard }} --workers=3 -- "${specs[@]}"',
        ),
      ),
    ).toBe(true);
  });

  it("retains the successful producer's artifact when only failed consumers rerun", () => {
    expect(jobs.core_build.outputs.artifact_id).toBe(
      "${{ steps.shared_build.outputs.artifact-id }}",
    );
    const producer = jobs.core_build.steps.find(
      (step) => step.id === "shared_build",
    );
    expect(producer.uses).toBe("actions/upload-artifact@v4");
    expect(producer.with.name).toBe(
      "core-packages-${{ github.sha }}-${{ github.run_attempt }}",
    );
    for (const id of ["core_unit_built", "core_performance", "core_release"])
      expect(
        jobs[id].steps.find(
          (step) => step.uses === "actions/download-artifact@v4",
        ).with,
      ).toMatchObject({
        "artifact-ids": "${{ needs.core_build.outputs.artifact_id }}",
        "merge-multiple": "true",
      });
  });

  it("runs every unit shard and the built-entry tests without masking a failure", () => {
    const unit = jobs.core_unit;
    expect(unit.strategy.matrix.shard).toBe(
      "${{ fromJSON(needs.changes.outputs.unit_shards) }}",
    );
    expect(unit.strategy["fail-fast"]).toBe("false");
    const built = jobs.core_unit_built;
    for (const item of [unit, ...unit.steps, built, ...built.steps])
      expect([undefined, "false"]).toContain(item["continue-on-error"]);
    // Shards resolve sources: no shared build to wait for or to trust.
    expect(
      stepRunning(
        unit,
        "node scripts/run-unit-shard.mjs --shard=${{ matrix.shard }}",
      ).env,
    ).toBeUndefined();
    expect(
      unit.steps.some((step) => step.uses === "actions/download-artifact@v4"),
    ).toBe(false);
    expect(stepRunning(built, "pnpm ci:unit:built").env).toMatchObject({
      ICM_CI_PACKAGE_BUILD: "1",
    });
    // Optional heavy jobs stay gated on their plan flags.
    const full = {
      outputs: {
        heavy: "true",
        build: "true",
        unit_built: "true",
        performance: "true",
        release: "true",
        unit_mode: "full",
      },
    };
    const minimal = {
      outputs: {
        heavy: "true",
        build: "false",
        unit_built: "false",
        performance: "false",
        release: "false",
        unit_mode: "affected",
      },
    };
    for (const id of [
      "core_build",
      "core_unit_built",
      "core_performance",
      "core_release",
    ]) {
      expect(enabled(jobs[id], "merge_group", full)).toBe(true);
      expect(enabled(jobs[id], "merge_group", minimal)).toBe(false);
    }
    expect(enabled(jobs.core_unit, "merge_group", minimal)).toBe(true);
    expect(
      enabled(jobs.core_unit, "merge_group", {
        outputs: { heavy: "true", unit_mode: "none" },
      }),
    ).toBe(false);
  });

  it("runs every Vitest project once, the built-entry project only on the shared build", () => {
    const projects = (script) =>
      [...script.matchAll(/--project (\S+)/gu)].map((match) => match[1]);
    const sharded = projects(scripts["ci:unit"]);
    const affected = projects(scripts["ci:unit:affected"]);
    const built = projects(scripts["ci:unit:built"]);
    expect(UNIT_SHARD_PROJECTS).toEqual(sharded);
    expect(affected).toEqual(sharded);
    expect(built).toEqual(["standalone"]);
    expect([...sharded, ...built].sort()).toEqual(
      vitestConfig.test.projects.map((project) => project.test.name).sort(),
    );
    const standalone = vitestConfig.test.projects.find(
      (project) => project.test.name === "standalone",
    );
    expect(standalone.test.globalSetup).toEqual([
      "./scripts/test-standalone-setup.mjs",
    ]);
  });
});
