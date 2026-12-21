import { leavesNodeOpen } from "@icm/spice-run";
import { expect } from "vitest";
import { createSimulationFolder, type CircuitProject } from "@icm/model";
import { importSpiceSources } from "@icm/spice";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { createDesignNetlistExport } from "@icm/netlist";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import { prepareCorner, inProcessWorker } from "./browser-ngspice.test-support";

export const profileId = "gf180mcu-ngspice46-v1";
export async function importCircuit(lines: string[]) {
  const input = await importSpiceSources(
    [
      {
        path: "devices.spi",
        bytes: new TextEncoder().encode(
          ["GF180 reference", ...lines, ".end", ""].join("\n"),
        ),
      },
    ],
    "devices.spi",
  );
  if (!input.project) throw Error("GF180 import failed");
  return parseProject(serializeProject(input.project));
}
export function exported(
  project: CircuitProject,
  format: "spice" | "spectre" = "spice",
) {
  const result = createDesignNetlistExport(project, { format });
  if (result.status !== "ready")
    throw Error(JSON.stringify(result.diagnostics));
  return result.file.text;
}

export async function experiment(
  project: CircuitProject,
  lines: string[],
  worker: Parameters<typeof createBrowserNgspiceExecutor>[0] = inProcessWorker,
) {
  const executor = createBrowserNgspiceExecutor(worker);
  const caps = await executor.capabilities(profileId);
  const folder = createSimulationFolder({
    id: "acceptance",
    name: "GF180 measurements",
    engine: "ngspice",
    profileId,
    documentId: project.topDocumentId,
  });
  folder.input.files.find((f) => f.path === folder.input.entry)!.text = [
    "GF180 measurements",
    '.include "circuit.spice"',
    ".temp 27",
    ...lines,
    ".end",
    "",
  ].join("\n");
  return async (corner: string) => {
    const prepared = await prepareCorner(project, folder, caps, corner);
    if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
    const { result } = await executor.execute(
      prepared.input,
      crypto.randomUUID(),
    );
    expect(result.outcome, result.log).toEqual({ status: "completed" });
    // A qualified call determines every node; ngspice may go on without.
    expect(result.diagnostics.filter(leavesNodeOpen), result.log).toEqual([]);
    return { plots: result.data!.analyses, prepared };
  };
}

export function compare(
  measured: number[],
  expected: number[],
  absolute: number,
  relative = 0,
) {
  expect(measured).toHaveLength(expected.length);
  expected.forEach((value, i) =>
    expect(
      Math.abs(measured[i]! - value),
      "point " + i + " measured " + measured[i] + " expected " + value,
    ).toBeLessThanOrEqual(absolute + relative * Math.abs(value)),
  );
}
