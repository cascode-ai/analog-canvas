import { it, expect } from "vitest";
import { parseProject } from "@icm/project-protocol";
import {
  prepareFolderExecutionInput,
  judgeSimulationCheckFolder,
} from "@icm/simulation-service";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import { inProcessWorker } from "./browser-ngspice.test-support";
import ota from "../../../examples/five-transistor-ota-sky130.icproj.json";

it("binds SKY130 AC results to the actual sizing and drawn load", async () => {
  const executor = createBrowserNgspiceExecutor(inProcessWorker);
  const capabilities = await executor.capabilities(
    "sky130-core-continuous-ngspice46-v1",
  );
  const revisions: string[] = [];
  const values: number[] = [];
  for (const [width, load] of [
    ["96u", "1p"],
    ["88u", "1p"],
    ["96u", "2p"],
    ["96u", "1p"],
  ] as const) {
    const project = parseProject(JSON.stringify(ota));
    const folder = project.simulationFolders.find(
      (f) => f.name === "AC response (TT)",
    )!;
    const file = folder.input.files.find((f) => f.path === folder.input.entry)!;
    file.text = file.text.replace(
      ".control",
      "* @spec measure_ac_gain_1k > 0 unit=dB\n* @spec measure_ac_ugf > 0 unit=Hz\n.control",
    );
    const instances = project.documents.flatMap((d) => d.instances);
    instances.find(
      (i) => i.netlist?.parameters.w === "96u",
    )!.netlist!.parameters.w = width;
    instances.find(
      (i) => i.netlist?.parameters.value === "1p",
    )!.netlist!.parameters.value = load;
    const prepared = await prepareFolderExecutionInput(
      project,
      folder,
      capabilities,
    );
    if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
    const runId = crypto.randomUUID();
    const output = await executor.execute(prepared.input, runId);
    const inputDigest = Buffer.from(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify(prepared.input)),
      ),
    ).toString("hex");
    const checked = judgeSimulationCheckFolder(folder, prepared.input, output, {
      runId,
      preparedId: runId,
      inputDigest,
    });
    expect(checked.execution?.models).toMatch(/^[a-f0-9]{64}$/u);
    expect(checked.execution?.deck).toEqual(
      output.result.metadata.input.deckSha256,
    );
    expect(checked.status).toBe("pass");
    revisions.push(prepared.input.inputRevision);
    values.push(checked.specs[1]!.value!);
  }
  expect(new Set(revisions).size).toBe(3);
  expect(revisions[3]).toBe(revisions[0]);
  expect(values[2]).toBeLessThan(values[0]!);
  expect(values[3]).toBe(values[0]);
}, 120000);
