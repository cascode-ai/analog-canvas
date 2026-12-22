import { expect, it, onTestFinished, vi } from "vitest";
import { parseProject } from "@icm/project-protocol";
import { routeNgspiceSimulationRequest } from "@icm/simulation-service";
import {
  SimulationSpecReportSchema,
  type Run,
} from "@icm/simulation-service/contract";
import { callTool } from "../../../mcp-server/src/tools";
import ota from "../examples/five-transistor-ota-sky130.icproj.json";
import experiment from "../../../../fixtures/netlists/native-ota-library/experiment-v3.json";
import { BROWSER_NGSPICE_PROFILE } from "../features/simulation/browser-ngspice/browser-ngspice-environment";
import { createBrowserNgspiceRunner } from "../features/simulation/browser-ngspice/browser-ngspice-runner";
import { inProcessWorker } from "../features/simulation/browser-ngspice/browser-ngspice.test-support";
import { liveAgentEditor, personEdits } from "./live-agent-editor.test-support";

const strict = "* @spec measure_ac_gain_1k > 80 unit=dB";
const relaxed = "* @spec measure_ac_gain_1k > 40 unit=dB";
const bandwidth = "* @spec measure_ac_ugf > 0 unit=Hz";

async function captureOta(
  load: "1p" | "2p",
  configFirst: boolean,
  secondSpec = bandwidth,
  environment: "native" | "generated" = "native",
) {
  const project = parseProject(JSON.stringify(ota));
  const folder = project.simulationFolders.find(
    (f) => f.name === "AC response (TT)",
  )!;
  const { input } = folder;
  const entry = input.files.find((f) => f.path === input.entry)!;
  const config = input.files.find((f) => f.path === input.configPath)!;
  input.files = configFirst ? [config, entry] : [entry, config];
  if (environment === "generated") {
    config.text = JSON.stringify(experiment);
    entry.text = entry.text.replace(/^\.(?:lib|option) .*\n/gmu, "");
  }
  entry.text = entry.text.replace(
    ".control",
    [strict, secondSpec, ".control"].join("\n"),
  );
  const instances = project.documents.find(
    (d) => d.id === project.topDocumentId,
  )!.instances;
  instances.find((i) => i.reference === "CL")!.netlist!.parameters.value = load;

  const worker = inProcessWorker();
  const executions = vi.spyOn(worker, "postMessage");
  const runner = createBrowserNgspiceRunner(
    BROWSER_NGSPICE_PROFILE,
    () => worker,
  );
  const editor = liveAgentEditor({
    project,
    simulationService: (async (url, init) =>
      (await routeNgspiceSimulationRequest(
        new Request(new URL(String(url), "http://localhost"), init),
        runner,
        BROWSER_NGSPICE_PROFILE,
      ))!) as typeof fetch,
  });
  onTestFinished(async () => {
    executions.mockRestore();
    await editor.simulationHost!.clear();
  });
  const session = { client: editor.client };
  const tool = async (name: string, args: unknown) => {
    const result = JSON.parse(
      (await callTool(name, args, session)).content[0]!.text!,
    );
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    return result;
  };
  await tool("connect", { claimCode: "session-1.code" });
  const owner = { kind: "project-folder", folderId: folder.id };
  const { runId } = await tool("simulation_run", {
    request: {
      operation: "run",
      source: {
        ...owner,
        expectedStructureRevision: project.structureRevision,
      },
    },
    waitMs: 20000,
  });
  const read = () =>
    tool("simulation_run", {
      request: { operation: "read", runId },
      detail: "full",
    });
  const captured: Run = (await read()).run;
  expect(captured).toMatchObject({
    state: "finished",
    inputStatus: "unchanged",
    details: { execution: "completed" },
  });
  const artifactId = captured.artifacts.find(
    (a) => a.name === "specs.json",
  )!.id;
  const specs = async () =>
    (
      await tool("simulation_data", {
        request: { operation: "artifact", artifactId },
      })
    ).text;
  const original = await specs();
  const report = SimulationSpecReportSchema.parse(JSON.parse(original));

  const edit = (changes: object) =>
    tool("simulation_edit", {
      request: {
        operation: "update",
        owner,
        expectedRevision: editor.controller.project.structureRevision,
        ...changes,
      },
    });
  const write = (text: string) =>
    edit({ writes: [{ path: entry.path, text }] });
  const replace = async (oldText: string, newText: string) => {
    const { textDigest } = await tool("simulation_source", {
      request: { operation: "read", owner, path: entry.path, detail: "text" },
    });
    await edit({
      replacements: [{ path: entry.path, textDigest, oldText, newText }],
    });
  };
  const updateFolder = (text: string) =>
    tool("simulation_folder", {
      action: "update",
      folderId: folder.id,
      refresh: true,
      input: {
        ...input,
        files: input.files.map((f) =>
          f.path === entry.path ? { ...f, text } : f,
        ),
      },
    });
  return {
    read,
    record: (format?: "run.json") =>
      tool("simulation_results", {
        request: { operation: "record", runId, ...(format ? { format } : {}) },
      }),
    calls: editor.http.simulationCalls,
    captured,
    report,
    original,
    specs,
    executions,
    write,
    replace,
    updateFolder,
    authorReport: () => editor.simulationHost!.latestAuthorReport(),
    relaxedSource: entry.text.replace(strict, relaxed),
    controller: editor.controller,
  };
}

it(
  "reads one frozen OTA record without fetching waveforms or assembling files on the client",
  { timeout: 30000 },
  async () => {
    const run = await captureOta("1p", false, bandwidth, "generated");
    const before = run.calls.length;
    const { record, current } = await run.record();
    expect(run.calls.slice(before)).toEqual([
      expect.objectContaining({ operation: "record", runId: run.captured.id }),
    ]);
    expect(record).toMatchObject({
      schemaVersion: 1,
      runId: run.captured.id,
      preparedId: run.captured.preparedId,
      input: {
        source: {
          kind: "project-folder",
          folderId: "simulation-setup-ota-ac-tt",
        },
        inputRevision: run.captured.inputRevision,
        preparedDigest: run.report.inputDigest,
        entry: "run.cir",
        configPath: "experiment.json",
        experiment,
        bindings: [
          { documentId: experiment.circuit.topCellId, path: "circuit.spice" },
        ],
        hashes: run.captured.result!.metadata.input,
        digestCoverage: { netlist: "generated", testbench: "files" },
      },
      resolved: {
        circuit: {
          dutInstance: "XDUT",
          dutCellId: "document-ota-5t",
          fixture: expect.arrayContaining([
            expect.objectContaining({ instanceId: "CL", card: "CL vout 0 1p" }),
          ]),
          parasitics: { mode: "none" },
        },
        settings: {
          temp: {
            value: 27,
            source: "experiment.json#environment.temperatureC",
          },
          reltol: {
            value: 1e-8,
            source: "experiment.json#environment.solver.reltol",
          },
        },
        models: [
          {
            section: "tt",
            sha256: experiment.environment.models[0]!.dependencySha256,
          },
        ],
        generatedInclude: "canvas-experiment.inc",
        statements: expect.arrayContaining([
          { path: "run.cir", line: 9, text: "ac dec 40 1 1G" },
          {
            path: "run.cir",
            line: 11,
            text: "meas ac measure_ac_gain_1k find vdb(vout) at=1k",
          },
        ]),
      },
      execution: {
        status: "completed",
        collection: "complete",
        environment: run.captured.result!.metadata.environment,
        internalSteps: null,
        datasets: [{ analysisIndex: 0, analysis: "ac", pointCount: 361 }],
      },
      measurements: run.report.results,
      diagnostics: { execution: [], output: [] },
      evidence: { files: run.captured.artifacts },
      omitted: [],
    });
    expect(record.execution.environment.models.contentSha256).not.toBe(
      record.resolved.models[0].sha256,
    );
    expect(current).toEqual({ inputStatus: "unchanged", reassessment: null });
    expect(run.executions).toHaveBeenCalledTimes(1);
  },
);

it.each([
  { load: "1p", configFirst: false },
  { load: "2p", configFirst: true },
] as const)(
  "reassesses the same OTA run across source and folder edits ($load, config first $configFirst)",
  async ({ load, configFirst }) => {
    const run = await captureOta(load, configFirst);
    const { captured, report } = run;
    expect(report.results).toMatchObject([
      {
        name: "measure_ac_gain_1k",
        source: { text: strict },
        value: expect.closeTo(41.59, 2),
        judgment: "failed",
      },
      {
        name: "measure_ac_ugf",
        judgment: "pass",
        value: load === "1p" ? 36420900 : 20281200,
      },
    ]);
    const checkRevised = async () => {
      const result = await run.read();
      expect(result.observation.evaluation).toBe("stale");
      expect(result.run).toMatchObject({
        id: captured.id,
        preparedId: captured.preparedId,
        inputRevision: captured.inputRevision,
        inputStatus: "changed",
        details: { specs: { failed: 1, passed: 1 } },
        reassessment: {
          runId: captured.id,
          preparedId: report.preparedId,
          inputDigest: report.inputDigest,
          results: [
            {
              source: { text: relaxed },
              expected: { operator: ">", value: 40 },
              value: report.results[0]!.value,
              judgment: "pass",
            },
            report.results[1],
          ],
        },
      });
      expect(result.run.artifacts).toEqual(captured.artifacts);
      expect(await run.specs()).toBe(run.original);
    };
    await run.write(run.relaxedSource);
    const saved = run.controller.project.simulationFolders.find(
      (f) => f.name === "AC response (TT)",
    )!;
    expect(saved.input.files.map((file) => file.path)).toEqual(
      configFirst
        ? ["experiment.json", "run.cir"]
        : ["run.cir", "experiment.json"],
    );
    await checkRevised();
    await run.replace(relaxed, strict);
    expect((await run.read()).run).toEqual(captured);
    await run.replace(strict, relaxed);
    await checkRevised();
    await run.replace(relaxed, strict);
    await run.updateFolder(run.relaxedSource);
    await checkRevised();
    expect(run.executions).toHaveBeenCalledTimes(1);
  },
);

it(
  "reassesses the authored Spec after v3 inserts its environment include",
  { timeout: 30000 },
  async () => {
    const run = await captureOta("1p", false, bandwidth, "generated");
    expect(run.captured.artifacts).toContainEqual(
      expect.objectContaining({ name: "canvas-experiment.inc" }),
    );
    const { record } = await run.record();
    await run.replace(strict, relaxed);
    const { run: revised } = await run.read();
    expect(revised.inputStatus).toBe("changed");
    expect(revised.reassessment?.results[0]).toMatchObject({
      value: expect.closeTo(41.59, 2),
      judgment: "pass",
      source: { path: "run.cir", line: 3, text: relaxed },
    });
    expect(run.report.results).toMatchObject([
      {
        judgment: "failed",
        source: { path: "run.cir", line: 3, text: strict },
      },
      {
        judgment: "pass",
        source: { path: "run.cir", line: 4, text: bandwidth },
      },
    ]);
    expect(revised.reassessment.results[1]).toEqual(run.report.results[1]);
    expect(await run.record()).toMatchObject({
      record,
      current: { inputStatus: "changed", reassessment: revised.reassessment },
    });
    const exported = await run.record("run.json");
    expect(exported.name).toBe("run.json");
    expect(JSON.parse(exported.text)).toEqual(record);
    expect(exported).not.toHaveProperty("current");
    expect((await run.authorReport())?.capturedLimits).toEqual([
      { path: "run.cir", line: 3, text: strict },
    ]);
    expect(revised.artifacts).toEqual(run.captured.artifacts);
    expect(await run.specs()).toBe(run.original);
    await run.write(run.relaxedSource.replace("ac dec 40", "ac dec 41"));
    expect((await run.read()).run.reassessment).toBeUndefined();
    expect(await run.record()).toMatchObject({
      record,
      current: { inputStatus: "changed", reassessment: null },
    });
    await run.write(run.relaxedSource.replace(relaxed, "\n" + relaxed));
    expect((await run.read()).run.reassessment).toBeUndefined();
    await run.write(run.relaxedSource.replace(relaxed, strict));
    expect((await run.read()).run).toEqual(run.captured);
    expect(run.executions).toHaveBeenCalledTimes(1);
  },
);

it("does not reassess a failed limit when a measurement without a limit is missing", async () => {
  const run = await captureOta("1p", false, "* @spec missing unit=Hz");
  const { record } = await run.record();
  expect(record.input.experiment.version).toBe(2);
  expect(record.resolved.settings.temp).toEqual({
    value: 27,
    source: "run.cir:4",
  });
  expect(record.resolved.circuit.parasitics.mode).toBe("unknown");
  expect(record.measurements).toEqual(run.report.results);
  expect(run.report.results).toMatchObject([
    { judgment: "failed" },
    { judgment: "not-evaluated", reason: "measurement-missing", value: null },
    { judgment: "unconstrained" },
  ]);
  await run.write(run.relaxedSource);
  const { run: revised } = await run.read();
  expect(revised.inputStatus).toBe("changed");
  expect(revised.reassessment).toBeUndefined();
  expect(run.executions).toHaveBeenCalledTimes(1);
});

it("requires the same OTA, stimulus, model order and measurement proof even after relaxing a limit", async () => {
  const run = await captureOta("1p", false, "* @spec measure_ac_ugf unit=Hz");
  const { controller, relaxedSource: text } = run;
  await run.write(text);
  const checkRevised = async () =>
    expect((await run.read()).run.reassessment.results).toMatchObject([
      { judgment: "pass" },
      { judgment: "unconstrained" },
    ]);
  const checkRefused = async () => {
    const { run: revised } = await run.read();
    expect(revised.inputStatus).toBe("changed");
    expect(revised.reassessment).toBeUndefined();
  };
  await checkRevised();
  for (const [reference, field, value] of [
    ["CL", "value", "2p"],
    ["VINP", "acMagnitude", "2"],
    ["XM1", "w", "88u"],
  ] as const) {
    const doc = controller.project.documents.find((d) =>
      d.instances.some((i) => i.reference === reference),
    )!;
    controller.openDocument(doc.id);
    const instance = doc.instances.find((i) => i.reference === reference)!;
    const netlist = structuredClone(instance.netlist!);
    netlist.parameters[field] = value;
    personEdits(controller, [
      { kind: "set_instance_netlist", instanceId: instance.id, netlist },
    ]);
    await checkRefused();
    personEdits(controller, [{ kind: "undo" }]);
    await checkRevised();
  }
  const library = '.lib "models/sky130.lib.spice" tt';
  const include = '.include "circuit.spice"';
  for (const [before, after] of [
    ["at=1k", "at=10k"],
    ["measure_ac_gain_1k >", "new_gain >"],
    ["unit=dB", "unit=V"],
    [library, library.replace(" tt", " ff")],
    [library + "\n" + include, include + "\n" + library],
  ] as const) {
    await run.write(text.replace(before, after));
    await checkRefused();
  }
  await run.write(text.replace(include, '.include "missing.spice"'));
  const { run: unconfirmed } = await run.read();
  expect(unconfirmed.inputStatus).toBe("unavailable");
  expect(unconfirmed.reassessment).toBeUndefined();
  expect(run.executions).toHaveBeenCalledTimes(1);
});
