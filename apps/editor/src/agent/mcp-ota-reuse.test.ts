import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import type { CircuitProject } from "@icm/model";
import { parseProject } from "@icm/project-protocol";
import { routeNgspiceSimulationRequest } from "@icm/simulation-service";
import {
  SimulationSpecReportSchema,
  type Run,
} from "@icm/simulation-service/contract";
import { callTool } from "../../../mcp-server/src/tools";
import ota from "../examples/five-transistor-ota-sky130.icproj.json";
import { BROWSER_NGSPICE_PROFILE as profile } from "../features/simulation/browser-ngspice/browser-ngspice-environment";
import { createBrowserNgspiceRunner } from "../features/simulation/browser-ngspice/browser-ngspice-runner";
import { inProcessWorker } from "../features/simulation/browser-ngspice/browser-ngspice.test-support";
import {
  liveAgentEditor,
  type LiveAgentEditorOptions,
} from "./live-agent-editor.test-support";

const sourceId = "simulation-setup-ota-ac-tt";
const stageTarget = {
  action: "stage-spice",
  rootPath: fileURLToPath(
    new URL(
      "../../../../fixtures/netlists/sky130-miller-ota/",
      import.meta.url,
    ),
  ),
  entryPath: "miller-ota.spi",
};

async function connect({
  project = parseProject(JSON.stringify(ota)),
  ...options
}: Pick<LiveAgentEditorOptions, "project" | "openProjectInNewTab"> = {}) {
  const runner = createBrowserNgspiceRunner(profile, inProcessWorker);
  const editor = liveAgentEditor({
    project,
    ...options,
    simulationService: async (url, init) =>
      (await routeNgspiceSimulationRequest(
        new Request(new URL(String(url), "http://localhost"), init),
        runner,
        profile,
      ))!,
  });
  onTestFinished(() => editor.simulationHost?.clear());
  const session = { client: editor.client };
  const tool = async (name: string, args: unknown) => {
    const result = JSON.parse(
      (await callTool(name, args, session)).content[0]!.text!,
    );
    expect(result.ok, JSON.stringify(result.error ?? result.message)).toBe(
      true,
    );
    return result;
  };
  await tool("connect", { claimCode: "session-1.code" });
  return tool;
}

type Tool = Awaited<ReturnType<typeof connect>>;

function readEntry(tool: Tool, folderId: string) {
  return tool("simulation_source", {
    request: {
      operation: "read",
      owner: { kind: "project-folder", folderId },
      path: "run.cir",
      detail: "text",
    },
  });
}

async function runSaved(
  tool: Tool,
  folderId: string,
  expectedStructureRevision: number,
) {
  const { prepared } = await tool("simulation_run", {
    request: {
      operation: "prepare",
      source: { kind: "project-folder", folderId, expectedStructureRevision },
    },
  });
  const started = await tool("simulation_run", {
    request: {
      operation: "start",
      preparedId: prepared.id,
      digest: prepared.digest,
    },
    waitMs: 20000,
  });
  const { run }: { run: Run } = await tool("simulation_run", {
    request: { operation: "read", runId: started.run.id },
    detail: "full",
    waitMs: 20000,
  });
  expect(run).toMatchObject({
    state: "finished",
    inputStatus: "unchanged",
    details: { execution: "completed", collection: "complete" },
  });
  const artifact = async (name: string) => {
    const file = run.artifacts.find((a) => a.name === name);
    if (!file) throw new Error("Missing " + name);
    return (
      await tool("simulation_data", {
        request: { operation: "artifact", artifactId: file.id },
      })
    ).text as string;
  };
  const report = SimulationSpecReportSchema.parse(
    JSON.parse(await artifact("specs.json")),
  );
  expect(report.inputDigest).toBe(prepared.digest);
  expect(report.results).toMatchObject([
    {
      name: "measure_ac_gain_1k",
      value: expect.any(Number),
      judgment: "unconstrained",
    },
    {
      name: "measure_ac_ugf",
      value: expect.any(Number),
      judgment: "unconstrained",
    },
  ]);
  const circuit = await artifact("circuit.spice");
  expect(circuit).toContain(".subckt miller_ota vdd vss ibias vinn vinp vout");
  expect(circuit).toContain("XGAIN vout stage vdd vdd");
  expect(circuit).toContain("CC comp vout 1.2p");
  expect(circuit).not.toContain("ota_5t");
  return { circuit, entry: await artifact("run.cir") };
}

it("runs the complete five-transistor AC Testbench with the two-stage OTA in its DUT slot", async () => {
  const tool = await connect();
  const folder = { action: "get", folderId: sourceId };
  const original = await tool("simulation_folder", folder);
  const { candidate } = await tool("import_file", stageTarget);
  const cell = candidate.documents.find(
    (d: { name: string }) => d.name === "miller_ota",
  );
  const targetDocumentId = "document-ota-5t";
  const { projectCode, structureRevision } = await tool("project_code", {
    action: "read",
  });
  const target = JSON.parse(projectCode).documents.find(
    (d: { id: string }) => d.id === targetDocumentId,
  );
  await tool("import_file", {
    action: "import-cell",
    mode: "replace-body",
    candidateId: candidate.candidateId,
    sourceDocumentId: cell.id,
    targetDocumentId,
    expectedRevision: target.revision,
    expectedStructureRevision: structureRevision,
  });
  await tool("advanced_transact", {
    command: { kind: "rename-cell", id: targetDocumentId, name: "miller_ota" },
  });
  const copy = await tool("simulation_folder", { ...folder, refresh: true });
  expect(copy.folder).toEqual(original.folder);
  const source = await readEntry(tool, sourceId);
  const { circuit, entry } = await runSaved(tool, sourceId, source.revision);
  expect(entry).toBe(source.text);
  expect(entry).toContain("ac dec 40 1 1G");
  expect(circuit).toContain("XDUT vdd 0 ibias vinn vinp vout miller_ota");
  expect(circuit).toContain("IBIAS vdd ibias DC 15u");
  expect(circuit).toContain("CL vout 0 1p");
}, 60000);

it("borrows just the measurement statements on the Miller fixture, preserving its own drawing and sweep", async () => {
  const opened: CircuitProject[] = [];
  const source = await connect({
    openProjectInNewTab: async (copy) => {
      opened.push(copy);
      return true;
    },
  });
  const { text } = await readEntry(source, sourceId);
  const measurements = (text as string)
    .split("\n")
    .filter((line) => line.startsWith("meas ac "))
    .join("\n")
    .replaceAll("vdb(vout)", "vdb(sense)");
  const { candidate } = await source("import_file", stageTarget);
  await source("import_file", {
    action: "open",
    candidateId: candidate.candidateId,
  });
  const target = opened[0];
  if (!target) throw new Error("Miller Project did not open");
  const tool = await connect({ project: target });
  const folderId = "miller-ac";
  const owner = { kind: "project-folder", folderId };
  await tool("simulation_folder", {
    action: "create",
    name: "Miller target",
    folderId,
    rootDocumentId: target.topDocumentId,
    profileId: profile.id,
    template: "ac",
  });
  const before = await tool("project_code", { action: "read" });
  const original = await readEntry(tool, folderId);
  const edit = {
    request: {
      operation: "update",
      owner,
      expectedRevision: original.revision,
      replacements: [
        {
          path: "run.cir",
          textDigest: original.textDigest,
          oldText: "write out.raw",
          newText: measurements + "\nwrite out.raw",
        },
      ],
    },
  };
  const saved = await tool("simulation_edit", edit);
  const after = await tool("project_code", { action: "read" });
  expect(JSON.parse(after.projectCode).documents).toEqual(
    JSON.parse(before.projectCode).documents,
  );
  const { circuit, entry } = await runSaved(
    tool,
    folderId,
    saved.source.revision,
  );
  expect(entry).toContain("ac dec 20 1 1G");
  expect(entry).toContain("meas ac measure_ac_gain_1k find vdb(sense) at=1k");
  expect(entry).toContain("meas ac measure_ac_ugf when vdb(sense)=0 fall=1");
  expect(circuit).toContain(
    "XAMP supply 0 ref drive_m drive_p sense miller_ota",
  );
  expect(circuit).toContain("IREF supply ref DC 22u");
  expect(circuit).toContain("CTARGET sense 0 2p");
}, 60000);
