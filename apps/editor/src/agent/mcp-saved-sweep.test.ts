import { expect, it, vi } from "vitest";
import { parseProject } from "@icm/project-protocol";
import {
  routeNgspiceSimulationRequest,
  ResultCatalogSchema,
  SimulationHistoryEntrySchema,
  type ArtifactRef,
  type SimulationBatch,
} from "@icm/simulation-service";
import { callTool } from "../../../mcp-server/src/tools";
import { liveEditorWithRelay } from "./live-simulation.test-support";
import { BROWSER_NGSPICE_PROFILE as profile } from "../features/simulation/browser-ngspice/browser-ngspice-environment";
import { createBrowserNgspiceRunner } from "../features/simulation/browser-ngspice/browser-ngspice-runner";
import { inProcessWorker } from "../features/simulation/browser-ngspice/browser-ngspice.test-support";
import ota from "../examples/five-transistor-ota-sky130.icproj.json";

it("runs a saved SKY130 OTA load sweep through MCP and recovers every point without changing the original", async () => {
  const project = parseProject(JSON.stringify(ota));
  const original = project.simulationFolders.find(
    (f) => f.name === "AC response (TT)",
  )!;
  const folderId = "load-copy";
  const copy = {
    ...structuredClone(original),
    id: folderId,
    name: "AC load sweep",
  };
  const runner = createBrowserNgspiceRunner(profile, inProcessWorker);
  let executions = 0;
  const editor = liveEditorWithRelay({
    project,
    simulationService: async (input, init) => {
      if (!("operation" in JSON.parse(String(init?.body)))) executions++;
      return (await routeNgspiceSimulationRequest(
        new Request(new URL(String(input), "http://localhost"), init),
        runner,
        profile,
      ))!;
    },
  });
  const session = { client: editor.client };
  const tool = async (name: string, args: unknown) =>
    JSON.parse((await callTool(name, args, session)).content[0]!.text!);
  try {
    expect(
      await tool("connect", { claimCode: "session-1.code" }),
    ).toMatchObject({ ok: true });
    const source = {
      kind: "project-folder",
      folderId: original.id,
      expectedStructureRevision: project.structureRevision,
    };
    const target = {
      documentId: original.input.circuitBindings[0]!.documentId,
      instanceId: "CL",
      parameter: "value",
    };
    const axes = [{ kind: "parameter", ...target, values: ["1p", "2p", "1p"] }];
    const rejected = await tool("simulation_run", {
      request: {
        operation: "run",
        source: {
          ...source,
          variant: { parameters: [{ ...target, value: "2p" }] },
        },
      },
    });
    expect(JSON.stringify(rejected)).toMatch(/save.*SPICE/i);
    const sweep = {
      operation: "prepare-sweep",
      folderId: original.id,
      expectedStructureRevision: project.structureRevision,
    };
    expect(
      await tool("simulation_batch", { request: { ...sweep, axes } }),
    ).toMatchObject({
      ok: false,
      error: { code: "SIMULATION_SAVED_SWEEP_REQUIRED" },
    });
    expect(executions).toBe(0);
    const added = await tool("advanced_transact", {
      structureEdits: [{ kind: "upsert_simulation_folder", folder: copy }],
    });
    expect(added, JSON.stringify(added)).toMatchObject({ ok: true });
    const owner = { kind: "project-folder", folderId };
    const current = await tool("simulation_source", {
      request: {
        operation: "read",
        owner,
        path: copy.input.entry,
        detail: "text",
      },
    });
    const text = current.text.replace(
      ".control",
      "* @spec measure_ac_gain_1k > 0 unit=dB\n* @spec measure_ac_ugf > 0 unit=Hz\n.control",
    );
    const config = {
      version: 1,
      environment: { profileId: profile.id, corner: "tt" },
      runPlan: { mode: "sweep", axes },
    };
    const saved = await tool("simulation_edit", {
      request: {
        operation: "update",
        owner,
        expectedRevision: current.revision,
        writes: [
          { path: copy.input.entry, text },
          { path: copy.input.configPath, text: JSON.stringify(config) },
        ],
      },
    });
    expect(saved, JSON.stringify(saved)).toMatchObject({
      ok: true,
      update: { changed: true },
    });
    const prepared = await tool("simulation_batch", {
      request: {
        operation: "prepare-sweep",
        folderId,
        expectedStructureRevision: saved.source.revision,
      },
    });
    expect(prepared, JSON.stringify(prepared.error)).toMatchObject({
      ok: true,
      batch: { state: "prepared" },
    });
    expect(executions).toBe(0);
    const batchId = prepared.batch.id;
    const start = {
      request: { operation: "start-batch", batchId },
      requestId: "once",
    };
    await tool("simulation_batch", start);
    await tool("simulation_batch", start);
    const batch: SimulationBatch = await vi.waitFor(
      async () => {
        const result = await tool("simulation_batch", {
          request: { operation: "read-batch", batchId },
        });
        expect(result.batch?.state, JSON.stringify(result.error)).toBe(
          "finished",
        );
        return result.batch;
      },
      { timeout: 60000, interval: 200 },
    );
    expect(executions).toBe(3);
    expect(batch.items.map((item) => item.point?.[0]?.value)).toEqual([
      "1p",
      "2p",
      "1p",
    ]);
    const history = await tool("simulation_results", {
      request: { operation: "history" },
    });
    expect(history.runs).toHaveLength(3);
    const hashes: string[] = [];
    const revisions: string[] = [],
      crossings: number[] = [];
    for (const item of batch.items) {
      const { run } = await tool("simulation_run", {
        request: { operation: "read", runId: item.runId },
        detail: "full",
      });
      const { catalog } = await tool("simulation_results", {
        request: { operation: "catalog", runId: item.runId },
      });
      const recorded = ResultCatalogSchema.parse(catalog);
      const { record } = await tool("simulation_results", {
        request: { operation: "record", runId: item.runId },
      });
      expect(record).toMatchObject({
        runId: item.runId,
        input: {
          source: recorded.source,
          preparedDigest: item.prepared.digest,
          sweep: { index: hashes.length, point: item.point },
          experiment: config,
          hashes: run.result.metadata.input,
        },
        resolved: {
          settings: { temp: { value: 27, source: "run.cir:4" } },
          models: [{ section: "tt", source: "run.cir:2" }],
          circuit: {
            fixture: expect.arrayContaining([
              expect.objectContaining({
                instanceId: "CL",
                card: "CL vout 0 " + item.point![0]!.value,
              }),
            ]),
          },
        },
      });
      hashes.push(record.input.hashes.netlistSha256);
      expect(recorded.source).toMatchObject({
        folderId,
        variant: { parameters: [{ ...target, value: item.point?.[0]?.value }] },
      });
      const entry = history.runs.find(
        (row: { runId: string }) => row.runId === run.id,
      );
      expect(SimulationHistoryEntrySchema.parse(entry).source).toEqual(
        recorded.source,
      );
      expect(run.inputRevision).toBe(item.prepared.inputRevision);
      expect(run.result.metadata.input.inputRevision).toBe(run.inputRevision);
      expect(run.result.metadata.environment.reproducibility).toBe("pinned");
      revisions.push(run.inputRevision);
      expect(
        run.details.execution,
        JSON.stringify(run.result.diagnostics),
      ).toBe("completed");
      const file = run.artifacts.find(
        (a: ArtifactRef) => a.name === "specs.json",
      );
      const artifact = await tool("simulation_data", {
        request: { operation: "artifact", artifactId: file.id },
      });
      const specs = JSON.parse(artifact.text);
      const ugf = specs.results.find(
        (s: { name: string }) => s.name === "measure_ac_ugf",
      );
      expect(ugf?.value, JSON.stringify(specs)).toBeGreaterThan(0);
      crossings.push(ugf.value);
      expect(specs.inputDigest).toBe(item.prepared.digest);
    }
    expect(hashes[0]).not.toBe(hashes[1]);
    expect(hashes[0]).toBe(hashes[2]);
    expect(revisions[0]).not.toBe(revisions[1]);
    expect(revisions[0]).toBe(revisions[2]);
    expect(crossings[1]).toBeLessThan(crossings[0]!);
    expect(crossings[2]).toEqual(crossings[0]);
    const after = await tool("simulation_folder", {
      action: "get",
      folderId: original.id,
      refresh: true,
    });
    expect(after.folder.input).toEqual(original.input);
  } finally {
    await editor.simulationHost?.clear();
    vi.unstubAllGlobals();
  }
}, 120000);
