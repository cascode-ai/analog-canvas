import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSimulationResourceResponse } from "@icm/agent-adapter";
import { waitForSimulation } from "../../../mcp-server/src/simulation-wait";
import { callTool } from "../../../mcp-server/src/tools";
import {
  emptyAgentProject,
  liveAgentEditor,
} from "./live-agent-editor.test-support";
import {
  HostedSimulationService,
  dividerFolder,
} from "./live-simulation.test-support";

type LiveEditor = ReturnType<typeof liveAgentEditor>;

const editors: LiveEditor[] = [];

afterEach(async () => {
  await Promise.all(
    editors.splice(0).map((editor) => editor.simulationHost?.clear()),
  );
});

/** The live editor with one saved divider folder, connected. */
async function connected(service: HostedSimulationService) {
  const project = emptyAgentProject();
  project.simulationFolders = [dividerFolder("folder", "OP")];
  const editor = liveAgentEditor({ project, simulationService: service.fetch });
  editors.push(editor);
  await editor.client.connect("session-1.code");
  return editor;
}

/** A run of the saved folder, as the Agent submits it. */
function folderRun(editor: LiveEditor) {
  return {
    operation: "run" as const,
    source: {
      kind: "project-folder" as const,
      folderId: "folder",
      expectedStructureRevision: editor.controller.project.structureRevision,
    },
  };
}

/** The editor's receipt for a run it accepted while the service still runs it. */
async function acceptedRun(editor: LiveEditor) {
  const response = await editor.client.simulationResource({
    apiVersion: "3.0",
    requestId: crypto.randomUUID(),
    ...folderRun(editor),
  });
  if (!response.ok || !("run" in response))
    throw new Error(JSON.stringify(response));
  expect(response.run.state).toBe("running");
  return { response, runId: response.run.id };
}

describe("bounded simulation waiting on the live editor", () => {
  it("resumes a timed-out wait through the legacy read without a second submission", async () => {
    const service = new HostedSimulationService();
    const editor = await connected(service);
    const tool = async (name: string, args: unknown) =>
      JSON.parse(
        (await callTool(name, args, { client: editor.client })).content[0]!
          .text!,
      );
    service.hold();
    const started = await tool("simulation_run", {
      request: folderRun(editor),
      waitMs: 30,
    });
    service.release();
    expect(started).toMatchObject({
      requestId: expect.any(String),
      owner: { projectId: "project-1" },
      run: { state: "running", inputRevision: expect.any(String) },
      observation: {
        wait: "elapsed",
        cancellation: "not-requested",
        evaluation: "not-evaluated",
      },
      nextRequest: { operation: "read", runId: started.run.id },
    });
    const done = await tool("simulation", {
      request: started.nextRequest,
      waitMs: 5000,
    });
    expect(done).toMatchObject({
      run: {
        id: started.run.id,
        state: "finished",
        inputRevision: started.run.inputRevision,
      },
      observation: {
        collection: "complete",
        evaluation: "no-criterion",
        samples: "omitted",
      },
    });
    expect(service.executions).toBe(1);
  });

  it("requires the editor's decision for deletion through either client, never for history reads", async () => {
    const service = new HostedSimulationService();
    const editor = await connected(service);
    const tool = async (name: string, request: object) =>
      JSON.parse(
        (
          await callTool(
            name,
            { request, ...(name === "simulation_run" ? { waitMs: 5000 } : {}) },
            { client: editor.client },
          )
        ).content[0]!.text!,
      );
    const { runId } = await tool("simulation_run", folderRun(editor));
    const remove = { operation: "history-delete", runId };
    const decide = vi.fn(() => false);
    vi.stubGlobal("confirm", decide);
    try {
      expect(
        await tool("simulation_results", { ...remove, dryRun: true }),
      ).toMatchObject({ deletion: { deleted: false, runId } });
      expect(decide).not.toHaveBeenCalled();
      expect(await tool("simulation", remove)).toMatchObject({
        ok: false,
        error: { code: "USER_INTENT_REQUIRED" },
      });
      expect(
        await tool("simulation_results", { operation: "history" }),
      ).toMatchObject({ runs: [{ runId }] });
      expect(decide).toHaveBeenCalledTimes(1);
      expect(decide).toHaveBeenCalledWith(expect.stringContaining(runId));
      decide.mockReturnValue(true);
      expect(await tool("simulation_results", remove)).toMatchObject({
        deletion: { deleted: true, runId },
      });
      expect(await tool("simulation", { operation: "history" })).toMatchObject({
        runs: [],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns a fast completed run with one Agent request to the editor", async () => {
    const service = new HostedSimulationService();
    const editor = await connected(service);
    const result = await callTool(
      "simulation_run",
      { requestId: "one-run", waitMs: 20_000, request: folderRun(editor) },
      { client: editor.client },
    );
    expect(JSON.parse(result.content[0]!.text!)).toMatchObject({
      ok: true,
      run: { state: "finished" },
    });
    expect(editor.http.simulationCalls).toEqual([
      expect.objectContaining({
        operation: "run",
        waitMs: 20_000,
        requestId: "one-run",
      }),
    ]);
    expect(service.executions).toBe(1);
  });

  it("waits for one run in a single bounded read the editor holds", async () => {
    const service = new HostedSimulationService();
    const editor = await connected(service);
    service.hold();
    const { response, runId } = await acceptedRun(editor);
    const sent = editor.http.simulationCalls.length;
    const waited = waitForSimulation(editor.client, response, 5000);
    // The service finishes the run while the editor holds the read.
    await vi.waitFor(() =>
      expect(editor.http.simulationCalls).toHaveLength(sent + 1),
    );
    service.release();
    expect(await waited).toMatchObject({
      ok: true,
      run: { id: runId, state: "finished" },
    });
    expect(editor.http.simulationCalls.slice(sent)).toEqual([
      expect.objectContaining({ operation: "read", runId, waitMs: 5000 }),
    ]);
  });

  it("returns the editor's bounded read receipt and never reads or reexecutes a lost run", async () => {
    const service = new HostedSimulationService();
    const editor = await connected(service);
    service.hold();
    const { response, runId } = await acceptedRun(editor);
    const sent = editor.http.simulationCalls.length;
    // The editor holds the read for its bound, then answers: still running.
    expect(await waitForSimulation(editor.client, response, 50)).toMatchObject({
      ok: true,
      run: { id: runId, state: "running" },
    });
    expect(editor.http.simulationCalls.slice(sent)).toEqual([
      expect.objectContaining({ operation: "read", runId, waitMs: 50 }),
    ]);
    // The service's reply never reaches the editor, which reports the run lost.
    service.loseReplies();
    service.release();
    let lost: AgentSimulationResourceResponse | undefined;
    await vi.waitFor(async () => {
      lost = await editor.client.simulationResource({
        apiVersion: "3.0",
        requestId: crypto.randomUUID(),
        operation: "read",
        runId,
      });
      expect(lost).toMatchObject({
        ok: true,
        run: { state: "lost", error: { code: "RUN_RESPONSE_UNKNOWN" } },
      });
    });
    const reads = editor.http.simulationCalls.length;
    expect(await waitForSimulation(editor.client, lost!, 1000)).toBe(lost);
    expect(editor.http.simulationCalls).toHaveLength(reads);
    expect(service.executions).toBe(1);
  });
});
