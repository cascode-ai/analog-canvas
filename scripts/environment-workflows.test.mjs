import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { environmentTestLanes } from "./lib/environment-test-lanes.mjs";
import { matchesAny } from "./lib/validation-gates.mjs";

import { workflow } from "./test-support/workflow.mjs";

describe("environment workflow execution boundaries", () => {
  it("retires hosted simulator deployment and container workflows", () => {
    for (const file of [
      ".github/workflows/simulator-host.yml",
      ".github/workflows/container.yml",
      ".github/workflows/sg13g2-tests.yml",
    ])
      expect(existsSync(file), file).toBe(false);
  });

  it("measures browser latency only by explicit dispatch against a production build", async () => {
    const config = await workflow(".github/workflows/performance.yml");
    expect(Object.keys(config.on)).toEqual(["workflow_dispatch"]);
    const job = config.jobs.measure;
    expect(job.env.ICM_PERF).toBe("1");
    expect(job.environment).toBeUndefined();
    const commands = job.steps.map((step) => step.run ?? "");
    const build = commands.indexOf("pnpm build");
    const run = commands.indexOf(
      "node scripts/run-environment-tests.mjs browser-performance",
    );
    expect(build).toBeGreaterThanOrEqual(0);
    expect(run).toBeGreaterThan(build);
    expect(
      job.steps.some((step) => step.with?.path?.includes("output/performance")),
    ).toBe(true);
  });

  it("routes Windows-only assertions to a Windows runner without packaging a release", async () => {
    const config = await workflow(".github/workflows/platform-tests.yml");
    for (const path of [
      "apps/desktop/src/windows-association.ts",
      "scripts/gallery-private-snapshot.mjs",
      "scripts/gallery-dataset.mjs",
      "scripts/gallery-dataset.test.mjs",
      "scripts/gallery-sim-verify.mjs",
      "scripts/gallery-sim-verify.test.mjs",
      "apps/editor/src/headless/simulation-check.ts",
      "apps/editor/src/headless/simulation-check.test.ts",
      "containers/ngspice/sg13g2/profile.json",
      "containers/ngspice/hosted-sky130-profile.json",
      "scripts/run-environment-tests.mjs",
    ])
      expect(matchesAny(path, config.on.pull_request.paths), path).toBe(true);
    expect(
      matchesAny(
        "packages/netlist/src/extract.ts",
        config.on.pull_request.paths,
      ),
    ).toBe(false);
    for (const file of [
      "scripts/gallery-dataset.test.mjs",
      "scripts/gallery-sim-verify.test.mjs",
      "apps/editor/src/headless/simulation-check.test.ts",
    ]) {
      expect(
        environmentTestLanes.windows.checks.map((check) => check.file),
      ).toContain(file);
    }
    expect(config.jobs.windows["runs-on"]).toBe("windows-latest");
    expect(config.jobs.windows.environment).toBeUndefined();
    const commands = config.jobs.windows.steps
      .map((step) => step.run ?? "")
      .join("\n");
    expect(commands).toContain(
      "node scripts/run-environment-tests.mjs windows",
    );
    expect(commands).not.toContain("package:preview");
    expect(config.permissions.contents).toBe("read");
  });

  it("runs local ngspice qualification in CI only by hand, never on PRs or the merge queue", async () => {
    const config = await workflow(".github/workflows/ngspice-tests.yml");
    expect(Object.keys(config.on)).toEqual(["workflow_dispatch"]);
    const job = config.jobs.qualify;
    expect(job.environment).toBeUndefined();
    expect(job.env.NGSPICE_BIN).toBe("/usr/bin/ngspice");
    expect(job.steps.map((step) => step.run ?? "").join("\n")).toContain(
      "node scripts/run-environment-tests.mjs ngspice",
    );
    expect(config.permissions.contents).toBe("read");
  });
});
