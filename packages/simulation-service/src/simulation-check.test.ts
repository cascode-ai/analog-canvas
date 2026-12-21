import { readFileSync } from "node:fs";

import {
  createSimulationEnvironmentMetadata,
  evaluateSimulationRun,
} from "@icm/spice-run";
import { expect, it } from "vitest";

import { judgeSimulationCheckFolder } from "./simulation-check.js";

const capture = (name: string) =>
  readFileSync(
    new URL(`../../../fixtures/ngspice-failures/${name}`, import.meta.url),
    "utf8",
  );

it("gives no mark to a circuit that leaves a node open, though the run completed", async () => {
  const spec = "* deck\n* @spec vmax range 0 1 unit=V\n.end\n";
  const environment = await createSimulationEnvironmentMetadata({
    executor: "local",
    reproducibility: "unverified",
    simulator: {
      name: "ngspice",
      version: "ngspice-46",
      binarySha256: null,
    },
    models: null,
    startupSha256: null,
  } as unknown as Parameters<typeof createSimulationEnvironmentMetadata>[0]);
  const judged = (log: string) => {
    const run = evaluateSimulationRun(
      { rawfile: "required" },
      {
        log,
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 10,
        rawfile: capture("recovered-node.raw"),
        rawfileFormat: "ascii",
        rawfileTruncated: false,
      },
      { timeoutMs: 30_000 },
    );
    expect(run.outcome).toEqual({ status: "completed" });
    return judgeSimulationCheckFolder(
      { name: "Step" },
      { files: [{ path: "run.cir", text: spec }], entryPath: "run.cir" },
      {
        cancelled: false,
        result: {
          ...run,
          log,
          metadata: {
            environment,
            input: {
              netlistSha256: "a".repeat(64),
              testbenchSha256: "a".repeat(64),
              deckSha256: "a".repeat(64),
            },
            configuration: { modelLibrary: null },
          },
        },
      } as unknown as Parameters<typeof judgeSimulationCheckFolder>[2],
      { runId: "r", preparedId: "p", inputDigest: "a".repeat(64) },
    );
  };
  const log = capture("recovered-node.log");
  expect(judged(log)).toMatchObject({
    status: "error",
    code: "run-failed",
    message: "Warning: singular matrix:  check node x",
  });
  // The same run without the open node is judged by its Specs.
  expect(
    judged(log.replaceAll(/^.*singular matrix.*$/gmu, "")).status,
  ).not.toBe("error");
});
