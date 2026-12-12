import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { environmentTestLanes } from "./lib/environment-test-lanes.mjs";
import { describe, expect, it } from "vitest";

function verify(lane, report) {
  const directory = mkdtempSync(join(tmpdir(), "icm-environment-report-"));
  const path = join(directory, "report.json");
  try {
    writeFileSync(path, JSON.stringify(report));
    return spawnSync(
      process.execPath,
      ["scripts/run-environment-tests.mjs", lane, "--verify", path],
      { encoding: "utf8", windowsHide: true },
    );
  } finally {
    rmSync(path, { force: true });
    rmdirSync(directory);
  }
}

describe("environment test execution evidence", () => {
  it("requires explicit ICM_PERF=1 before browser performance can count as executed", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/run-environment-tests.mjs", "browser-performance"],
      {
        encoding: "utf8",
        windowsHide: true,
        env: {
          ...process.env,
          ICM_PERF: "",
        },
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ICM_PERF=1 is required");
    expect(result.stderr).toContain("browser-performance unavailable");
    expect(result.stderr).toContain(
      "Not started: apps/editor/e2e/performance.spec.ts",
    );
    expect(result.stdout).not.toContain("RUN ");
  });

  it("accepts a clean browser run and rejects retried, skipped and renamed targets", () => {
    const passed = {
      expectedStatus: "passed",
      status: "expected",
      results: [{ status: "passed" }],
    };
    const second = {
      expectedStatus: "passed",
      status: "expected",
      results: [{ status: "passed" }],
    };
    const report = {
      config: { rootDir: resolve("apps/editor/e2e") },
      errors: [],
      suites: [
        {
          specs: [
            {
              file: "performance.spec.ts",
              title: "records mixed-selection drag and pan frame cost",
              tests: [passed],
            },
            {
              file: "performance.spec.ts",
              title:
                "records copy-to-ghost and drop-to-next-ghost on a dense Project",
              tests: [second],
            },
          ],
        },
      ],
    };
    expect(verify("browser-performance", report).status).toBe(0);
    second.results.unshift({ status: "failed" });
    second.status = "flaky";
    const retried = verify("browser-performance", report);
    expect(retried.status).toBe(1);
    expect(retried.stderr).toContain("flaky, retries: 1");
    second.status = "expected";
    second.expectedStatus = "skipped";
    second.results = [{ status: "skipped" }];
    const skipped = verify("browser-performance", report);
    expect(skipped.status).toBe(1);
    expect(skipped.stderr).toContain("Target did not pass");

    const [first, other] = report.suites[0].specs;
    other.tests = [passed];
    first.title += " (renamed)";
    const renamed = verify("browser-performance", report);
    expect(renamed.status).toBe(1);
    expect(renamed.stderr).toContain("Target not found");
  });

  it("rejects unknown or retired environment test lanes before launching a test process", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/run-environment-tests.mjs", "vacask"],
      {
        encoding: "utf8",
        windowsHide: true,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Unknown environment test lane: vacask");
    expect(result.stdout).not.toContain("RUN ");
  });

  it("refuses missing ngspice resources before launching a test process", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/run-environment-tests.mjs", "ngspice"],
      {
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, NGSPICE_BIN: "" },
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("NGSPICE_BIN is required");
    expect(result.stdout).not.toContain("RUN ");
  });

  it("rejects empty, missing and partially skipped target evidence", () => {
    const report = {
      success: true,
      testResults: environmentTestLanes.windows.checks.map(
        ({ file, targets }) => ({
          name: resolve(file),
          assertionResults: targets.map((fullName) => ({
            title: fullName,
            fullName,
            status: "passed",
          })),
        }),
      ),
    };
    expect(verify("windows", report).status).toBe(0);
    expect(
      verify("windows", { success: true, testResults: [] }).stderr,
    ).toContain("Target not found");
    expect(
      verify("windows", { ...report, testResults: [report.testResults[0]] })
        .stderr,
    ).toContain("Target not found");
    const associations = report.testResults.find(
      (result) =>
        result.name === resolve("apps/desktop/src/windows-association.test.ts"),
    ).assertionResults;
    expect(associations).toHaveLength(2);
    const target = associations[1];
    const renamed = target.title + " (renamed)";
    associations[1] = { ...target, title: renamed, fullName: renamed };
    const missing = verify("windows", report);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("Target not found");
    associations[1] = { ...target, status: "pending" };
    // The file's other assertions passing does not make the target pass.
    const partial = verify("windows", report);
    expect(partial.status).toBe(1);
    expect(partial.stderr).toContain("Target did not pass");
    expect(partial.stderr).toContain(associations[1].fullName);
  });
});
