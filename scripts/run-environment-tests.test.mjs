import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
    expect(result.stdout).not.toContain("RUN ");
  });

  it("accepts a passed browser report and rejects the same journey when skipped", () => {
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
    second.expectedStatus = "skipped";
    second.results = [{ status: "skipped" }];
    const skipped = verify("browser-performance", report);
    expect(skipped.status).toBe(1);
    expect(skipped.stderr).toContain("Target did not pass");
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
      testResults: [
        {
          name: resolve("apps/desktop/src/windows-association.test.ts"),
          assertionResults: [
            {
              fullName: "Windows project association registers the executable",
              status: "passed",
            },
          ],
        },
        {
          name: resolve("scripts/gallery-private-snapshot.test.mjs"),
          assertionResults: [
            {
              fullName:
                "refuses an exposed file inside a private Windows directory",
              status: "passed",
            },
          ],
        },
        {
          name: resolve("apps/mcp-server/src/http-cli.test.ts"),
          assertionResults: [
            {
              fullName:
                "--run and --whoami (#2832) runs a .cmd command on Windows with its arguments intact",
              status: "passed",
            },
          ],
        },
      ],
    };
    expect(verify("windows", report).status).toBe(0);
    expect(
      verify("windows", { success: true, testResults: [] }).stderr,
    ).toContain("Target not found");
    expect(
      verify("windows", { ...report, testResults: [report.testResults[0]] })
        .stderr,
    ).toContain("Target not found");
    report.testResults[0].assertionResults.push({
      fullName: "Windows project association unregisters the executable",
      status: "pending",
    });
    // The file's other assertions passing does not make the target pass.
    const partial = verify("windows", report);
    expect(partial.status).toBe(1);
    expect(partial.stderr).toContain("Target did not pass");
    expect(partial.stderr).toContain(
      "Windows project association unregisters the executable",
    );
  });
});
