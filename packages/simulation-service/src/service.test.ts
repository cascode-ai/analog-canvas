import { describe, it, expect, vi } from "vitest";
import {
  createEmptyProject,
  createSimulationFolder,
  type ProjectSimulationFolder,
  type SimulationSourceInput,
  type SimulationRunPlanAxis,
  CircuitProjectSchema,
  type CircuitProject,
} from "@icm/model";
import { currentFiveTransistorOtaCircuitSource } from "../../../apps/editor/src/examples/five-transistor-ota.test-support.js";
import {
  createSimulationEnvironmentMetadata,
  createSimulationInputMetadata,
} from "@icm/spice-run";
import { SimulationFiles, sha256 } from "./files.js";
import { SimulationService } from "./service.js";
import {
  ExecutionFailure,
  type Executor,
  type ExecutionInput,
} from "./executor.js";
import {
  SimulationReplySchema,
  type ArtifactRef,
  type Capabilities,
  type SimulationReply,
} from "./contract.js";

const caps: Capabilities = {
  configured: true,
  rawfileCollection: "declared-single-ascii",
  maxInputFiles: 24,
  inputs: ["source"],
  analyses: ["op", "ac"],
  parsedAnalyses: ["op", "ac", "tran"],
  profiles: [
    {
      id: "test",
      engine: "ngspice",
      corners: ["tt"],
      dependencies: [{ id: "models", sha256: "a".repeat(64) }],
    },
  ],
  maxTimeoutMs: 120000,
  maxInputBytes: 1048576,
  maxOutputBytes: 1048576,
  cancel: true,
};

it("offers compact Profile discovery and an explicit complete query without losing model access", async () => {
  const f = fixture("ngspice");
  const summary = await f.service.handle(
    { operation: "capabilities", detail: "summary" },
    "summary",
  );
  if (!summary.ok || !("capabilities" in summary))
    throw Error("Missing capabilities");
  expect(summary.capabilities.profiles[0]?.dependencies).toBeUndefined();
  expect(summary.capabilities.profiles[0]?.corners).toEqual(["tt"]);
  const full = await f.service.handle(
    summary.capabilities.discovery!.fullRequest,
    "full",
  );
  if (!full.ok || !("capabilities" in full))
    throw Error("Missing capabilities");
  expect(full.capabilities.profiles[0]?.dependencies).toEqual(
    caps.profiles[0]!.dependencies,
  );
});

it("coalesces read-only recovery of known runs without another execution", async () => {
  const f = fixture("ngspice");
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const recover = vi.fn(async () => {
    await ready;
    return { result: await ngspiceResult(savedInput) };
  });
  let savedInput!: ExecutionInput;
  vi.mocked(f.executor.execute).mockImplementation(async (input) => {
    savedInput = input;
    throw new ExecutionFailure(
      {
        code: "RUN_RESPONSE_UNKNOWN",
        message: "body interrupted",
        stage: "read",
        recovery: "retry-same-request",
      },
      true,
      recover,
    );
  });
  const { prepared } = await prepareRaw(f);
  const run = unwrap(
    await f.service.handle(
      { operation: "start", preparedId: prepared.id, digest: prepared.digest },
      "start",
    ),
    "run",
  );
  await vi.waitFor(async () => {
    const r = await f.service.handle(
      { operation: "catalog", runId: run.id },
      "catalog",
    );
    expect(r).toMatchObject({ ok: true, catalog: { execution: "lost" } });
  });
  await Promise.all(
    ["read-a", "read-b"].map((id) =>
      f.service.handle({ operation: "read", runId: run.id }, id),
    ),
  );
  expect(recover).toHaveBeenCalledTimes(1);
  release();
  await vi.waitFor(async () => {
    expect(
      unwrap(
        await f.service.handle({ operation: "read", runId: run.id }, "done"),
        "run",
      ),
    ).toMatchObject({ state: "finished", details: { collection: "complete" } });
  });
  expect(f.executor.execute).toHaveBeenCalledTimes(1);
  expect(
    unwrap(
      await f.service.handle({ operation: "read", runId: run.id }, "again"),
      "run",
    ).error,
  ).toBeUndefined();
});

it.each([false, true])(
  "retains partial collection when direct-run input persistence fails (oversized metadata %s)",
  async (oversized) => {
    const f = fixture();
    saveSource(f.project, {
      entry: "run.sim",
      files: [
        {
          path: "run.sim",
          text: oversized
            ? deck.replace(
                "\nop\n",
                "\ntran 1n" + " ".repeat(512 * 1024) + "1u\n",
              )
            : deck,
        },
      ],
      dependencies: [],
    });
    vi.mocked(f.executor.execute).mockImplementation(async (input) => ({
      ...(await result(input)),
      collectionStatus: "partial",
    }));
    vi.spyOn(f.files, "putMany").mockRejectedValue(
      new Error("ARTIFACT_STORAGE_UNAVAILABLE"),
    );
    const run = unwrap(
      await f.service.handle(
        {
          operation: "run",
          source: {
            kind: "project-folder",
            folderId: SETUP_ID,
            expectedStructureRevision: f.project.structureRevision,
          },
        },
        "direct-partial",
      ),
      "run",
    );
    const receipt = unwrap(
      await f.service.handle({ operation: "read", runId: run.id }, "read", {
        waitMs: 1000,
      }),
      "run",
    );
    expect(receipt.error?.stage).toBe("export");
    expect(receipt.details).toMatchObject({
      collection: "partial",
      specs: { available: true },
    });
    const record = await f.service.handle(
      { operation: "record", runId: run.id },
      "record",
    );
    expect(record).toMatchObject({
      record: {
        input: oversized
          ? { experiment: null, entry: null }
          : { experiment: { version: 2 }, entry: "run.sim" },
        omitted: oversized ? ["experiment-resolution.json"] : [],
        execution: { status: "completed", collection: "partial" },
        measurements: [],
        diagnostics: {
          problem: { stage: "export", code: "ARTIFACT_STORAGE_UNAVAILABLE" },
        },
        evidence: {
          publication: "failed",
          issues: oversized
            ? [
                {
                  name: "experiment-resolution.json",
                  code: "RUN_RECORD_ARTIFACT_LIMIT",
                },
              ]
            : [],
        },
      },
    });
    const json = await f.service.handle(
      { operation: "record", format: "run.json", runId: run.id },
      "run.json",
    );
    if (!json.ok || !("text" in json)) throw Error("Missing captured export");
    expect(JSON.parse(json.text).evidence.publication).toBe("failed");
    expect(await f.files.catalog(run.id)).toBeUndefined();
    expect(f.executor.execute).toHaveBeenCalledOnce();
  },
);

it("recovers failed input persistence without hiding an execution failure or running it again", async () => {
  const f = fixture();
  saveSource(f.project, {
    entry: "run.sim",
    files: [{ path: "run.sim", text: deck }],
    dependencies: [],
  });
  vi.mocked(f.executor.execute).mockRejectedValue(
    new ExecutionFailure({
      code: "EXECUTOR_UNAVAILABLE",
      message: "Executor stopped before collecting output",
      stage: "start",
      recovery: "not-retryable",
    }),
  );
  const publish = vi
    .spyOn(f.files, "putMany")
    .mockRejectedValue(new Error("ARTIFACT_STORAGE_UNAVAILABLE"));
  const run = unwrap(
    await f.service.handle(
      {
        operation: "run",
        source: {
          kind: "project-folder",
          folderId: SETUP_ID,
          expectedStructureRevision: f.project.structureRevision,
        },
      },
      "direct-failed",
    ),
    "run",
  );
  const failed = unwrap(
    await f.service.handle({ operation: "read", runId: run.id }, "read", {
      waitMs: 1000,
    }),
    "run",
  );
  expect(failed.error).toMatchObject({
    code: "EXECUTOR_UNAVAILABLE",
    stage: "start",
    diagnostics: [
      { code: "RUN_EVIDENCE_STORAGE_UNAVAILABLE", severity: "warning" },
    ],
  });
  expect(failed.details).toMatchObject({
    execution: "failed",
    collection: "partial",
  });
  expect(await f.files.catalog(run.id)).toBeUndefined();
  publish.mockRestore();
  const recovered = await f.service.handle(
    { operation: "export", runId: run.id },
    "retry-input",
  );
  expect(recovered).toMatchObject({ ok: true, artifacts: expect.any(Array) });
  const receipt = unwrap(
    await f.service.handle({ operation: "read", runId: run.id }, "after"),
    "run",
  );
  expect(receipt.error).toEqual({
    code: "EXECUTOR_UNAVAILABLE",
    message: "Executor stopped before collecting output",
    stage: "start",
    recovery: "not-retryable",
  });
  expect(await f.files.catalog(run.id)).toMatchObject({
    execution: "failed",
    collection: "partial",
  });
  expect(f.executor.execute).toHaveBeenCalledOnce();
});

it("retries failed evidence storage through export without executing or duplicating files", async () => {
  let unavailable = true;
  const bodies = new Map<string, { ref: ArtifactRef; text: string }>();
  const f = fixture("ngspice", Date.now, {
    put: async (ref, text) => {
      if (ref.name === "result.json" && unavailable)
        throw Error("ARTIFACT_STORAGE_UNAVAILABLE");
      bodies.set(ref.id, { ref, text });
    },
    get: async (id) => bodies.get(id) ?? null,
  });
  vi.mocked(f.executor.execute).mockImplementation(async (input) => ({
    result: await ngspiceResult(input),
    rawfile: "retained raw",
  }));
  const { prepared } = await prepareRaw(f);
  const run = unwrap(
    await f.service.handle(
      { operation: "start", preparedId: prepared.id, digest: prepared.digest },
      "start",
    ),
    "run",
  );
  await vi.waitFor(async () => {
    const receipt = unwrap(
      await f.service.handle({ operation: "read", runId: run.id }, "read"),
      "run",
    );
    expect(receipt.state).toBe("finished");
    expect(receipt.error?.code).toBe("ARTIFACT_STORAGE_UNAVAILABLE");
    expect(receipt.error?.stage).toBe("export");
    expect(receipt.details).toMatchObject({
      execution: "completed",
      collection: "complete",
    });
    expect(receipt.result?.data).toBeUndefined();
  });
  unavailable = false;
  const exported = await f.service.handle(
    { operation: "export", runId: run.id },
    "retry-files",
  );
  if (!exported.ok || !("artifacts" in exported))
    throw Error("Missing recovered files");
  expect(new Set(exported.artifacts.map((a) => a.name)).size).toBe(
    exported.artifacts.length,
  );
  const saved = await f.files.readArtifact(
    exported.artifacts.find((a) => a.name === "result.json")!.id,
  );
  if (!saved.ok) throw Error("Missing recovered result");
  expect(JSON.parse(saved.text).data.analyses).toHaveLength(1);
  expect(f.executor.execute).toHaveBeenCalledTimes(1);
  expect(
    unwrap(
      await f.service.handle({ operation: "read", runId: run.id }, "after"),
      "run",
    ).error,
  ).toBeUndefined();
});
const deck =
  "Divider\nV1 in 0 1\nR1 in out 1k\nR2 out 0 1k\n.control\nset filetype=ascii\nop\nwrite out.raw\n.endc\n.end\n";
function sourceFolder(
  id: string,
  name: string,
  input: Pick<SimulationSourceInput, "entry" | "files" | "dependencies">,
): ProjectSimulationFolder {
  const folder = createSimulationFolder({ id, name, profileId: "test" });
  folder.input.entry = input.entry;
  folder.input.files = [
    {
      path: "experiment.json",
      text: JSON.stringify({ version: 2, environment: { profileId: "test" } }),
    },
    ...input.files,
  ];
  folder.input.dependencies = input.dependencies;
  return folder;
}
function saveSource(
  project: CircuitProject,
  input: Pick<SimulationSourceInput, "entry" | "files" | "dependencies">,
) {
  project.simulationFolders = [sourceFolder(SETUP_ID, "Setup 1", input)];
}
function ngspiceOtaFolder(
  project: CircuitProject,
  analysis: string,
  section = "tt",
) {
  const folder = createSimulationFolder({
    id: SETUP_ID,
    name: "OTA",
    profileId: "test",
    documentId: project.topDocumentId,
  });
  const entry = folder.input.files.find(
    (file) => file.path === folder.input.entry,
  )!;
  entry.text = entry.text
    .replace(
      '.include "circuit.spice"',
      `.lib "models/library.inc" ${section}\n.include "circuit.spice"`,
    )
    .replace("\nop\n", `\n${analysis}\n`);
  folder.input.dependencies = [
    { id: "models", sha256: "a".repeat(64), mountPath: "models/library.inc" },
  ];
  project.simulationFolders = [folder];
  return folder;
}
function saveSweep(
  folder: ProjectSimulationFolder,
  axes: SimulationRunPlanAxis[],
) {
  const file = folder.input.files.find(
    ({ path }) => path === folder.input.configPath,
  )!;
  file.text = JSON.stringify({
    version: 1,
    environment: { profileId: "test" },
    runPlan: { mode: "sweep", axes },
    variables: axes.flatMap((axis) =>
      axis.kind === "variable"
        ? [
            {
              id: axis.variableId,
              name: axis.variableId,
              sourcePath: folder.input.entry,
              bindings: [],
            },
          ]
        : [],
    ),
  });
}
const SETUP_ID = "folder-1";
async function result(input: ExecutionInput) {
  return {
    result: await ngspiceResult(input),
    rawfile: "Title: Divider\n",
    executedDeck: input.preparedDeck!,
  };
}
// Synthetic ngspice reply for transport/Spec contracts, not engine acceptance.
async function ngspiceResult(input: ExecutionInput) {
  return {
    outcome: { status: "completed" } as { status: "completed" | "failed" },
    diagnostics: [] as Array<{
      severity: "error" | "warning" | "info";
      text: string;
    }>,
    log: "fixture",
    durationMs: 1,
    metadata: {
      schemaVersion: 1 as const,
      configuration: { modelLibrary: null },
      input: await createSimulationInputMetadata({
        inputRevision: input.inputRevision,
        netlist: input.netlist,
        testbench: input.testbench,
        deck: input.preparedDeck!,
      }),
      environment: await createSimulationEnvironmentMetadata({
        executor: "local-host",
        reproducibility: "observed",
        profileId: "test",
        platform: "test/x64",
        simulator: { name: "ngspice", version: "test", binarySha256: null },
        models: null,
        startupSha256: null,
      }),
    },
    data: {
      schemaVersion: 1 as const,
      analyses: [
        {
          analysis: "op" as const,
          plotName: "Operating Point",
          probes: [
            { name: "v(out)", quantity: "voltage", unit: "V", value: 1 },
          ],
        },
      ],
    },
  };
}
function unwrap<T extends "prepared" | "run">(reply: SimulationReply, key: T) {
  expect(reply, JSON.stringify(reply)).toMatchObject({ ok: true });
  if (!reply.ok || !(key in reply)) throw Error(JSON.stringify(reply));
  return (reply as Extract<SimulationReply, Record<T, unknown>>)[key];
}
function fixture(
  _engine: "ngspice" = "ngspice",
  now = Date.now,
  store?: import("./files.js").SimulationArtifactStore,
) {
  const files = new SimulationFiles(now, undefined, undefined, store);
  let release: () => void = () => {};
  const wait = new Promise<void>((r) => (release = r));
  const executor: Executor = {
    capabilities: async () => caps,
    execute: vi.fn(async (input) => {
      await wait;
      return result(input);
    }),
    cancel: vi.fn(async () => {
      release();
    }),
  };
  const project = createEmptyProject("p", "test", "doc");
  const service = new SimulationService(files, executor, () => project, now);
  return { files, executor, service, project, release };
}
async function startPrepared(
  f: ReturnType<typeof fixture>,
  prepared: { id: string; digest: string },
) {
  return unwrap(
    await f.service.handle(
      {
        operation: "start",
        preparedId: prepared.id,
        digest: prepared.digest,
      },
      "start",
    ),
    "run",
  ).id;
}

async function readSweepPoint(
  f: ReturnType<typeof fixture>,
  prepared: SimulationReply,
  index: number,
) {
  if (!prepared.ok || !("batch" in prepared))
    throw Error(JSON.stringify(prepared));
  const point = prepared.batch.items[index];
  if (!point) throw Error("Missing prepared point");
  const runId = await startPrepared(f, point.prepared);
  f.release();
  await f.service.handle({ operation: "read", runId }, "wait", {
    waitMs: 2000,
  });
  const reply = await f.service.handle(
    { operation: "record", runId },
    "record",
  );
  if (!reply.ok || !("record" in reply)) throw Error(JSON.stringify(reply));
  return reply.record;
}

async function prepareRaw(
  f: ReturnType<typeof fixture>,
  source = deck,
  extraFiles: { path: string; text: string }[] = [],
) {
  const created = await f.files.handle({ action: "create" });
  if (!created.ok || !("workspace" in created)) throw Error("create");
  await f.files.handle({
    action: "update",
    owner: { kind: "session-workspace", workspaceId: created.workspace.id },
    expectedRevision: 0,
    entry: "deck.cir",
    writes: [
      { path: "deck.cir", text: source },
      ...extraFiles,
      {
        path: "experiment.json",
        text: JSON.stringify({
          version: 2,
          environment: { profileId: "test" },
        }),
      },
    ],
  });
  const prepared = unwrap(
    await f.service.handle(
      {
        operation: "prepare",
        source: {
          kind: "workspace",
          workspaceId: created.workspace.id,
          expectedRevision: 1,
        },
      },
      "prepare",
    ),
    "prepared",
  );
  return { prepared, workspaceId: created.workspace.id };
}
describe("shared simulation lifecycle", () => {
  it("recovers a frozen v2 record after reconnect without a live match or execution rights", async () => {
    const f = fixture();
    const { prepared } = await prepareRaw(
      f,
      "Fixture\nV1 out 0 1\nR1 out 0 1k\n.control\nop\n.endc\n.end\n",
    );
    const runId = await startPrepared(f, prepared);
    const request = { operation: "record", runId };
    expect(await f.service.handle(request, "pending")).toMatchObject({
      error: { code: "RUN_PENDING" },
    });
    f.release();
    await f.service.handle({ operation: "read", runId }, "wait", {
      waitMs: 2000,
    });
    const live = SimulationReplySchema.parse(
      await f.service.handle(request, "live"),
    );
    if (!live.ok || !("record" in live)) throw Error("Missing Run record");
    expect(live.record).toMatchObject({
      input: {
        experiment: { version: 2 },
        bindings: [],
        preparedDigest: prepared.digest,
      },
      measurements: [],
      diagnostics: { execution: [], output: [] },
      execution: {
        status: "completed",
        environment: { executor: "local-host" },
      },
    });
    const second = await f.service.handle(request, "second");
    if (!second.ok || !("record" in second)) throw Error("Missing Run record");
    second.record.evidence.files?.pop();
    expect(await f.service.handle(request, "again")).toEqual(live);
    await f.service.clear();
    const history = await f.service.handle(request, "reconnected");
    expect(history).toEqual({ ok: true, current: null, record: live.record });
    const other = fixture();
    expect(
      await other.service.handle(request, "different-project"),
    ).toMatchObject({ error: { code: "RUN_STATE_LOST" } });
    expect(f.executor.execute).toHaveBeenCalledOnce();
    expect(other.executor.execute).not.toHaveBeenCalled();
  });

  it("retains failed direct-run input and retries only evidence publication", async () => {
    const f = fixture();
    saveSource(f.project, {
      entry: "run.sim",
      files: [{ path: "run.sim", text: deck }],
      dependencies: [],
    });
    vi.mocked(f.executor.execute).mockRejectedValue(
      new ExecutionFailure(
        {
          code: "NETWORK_UNKNOWN",
          message: "Unknown acceptance",
          stage: "start",
          recovery: "retry-after",
        },
        true,
      ),
    );
    const put = f.files.putMany.bind(f.files);
    let unavailable = true;
    vi.spyOn(f.files, "putMany").mockImplementation(async (entries) => {
      if (unavailable) throw Error("ARTIFACT_STORAGE_UNAVAILABLE");
      return put(entries);
    });
    const run = unwrap(
      await f.service.handle(
        {
          operation: "run",
          source: {
            kind: "project-folder",
            folderId: SETUP_ID,
            expectedStructureRevision: f.project.structureRevision,
          },
        },
        "failed-once",
      ),
      "run",
    );
    await f.service.handle({ operation: "read", runId: run.id }, "wait", {
      waitMs: 1000,
    });
    unavailable = false;
    const exported = await f.service.handle(
      { operation: "export", runId: run.id },
      "export",
    );
    expect(exported).toMatchObject({
      ok: true,
      artifacts: expect.arrayContaining([
        expect.objectContaining({ name: "prepared.cir", role: "prepared" }),
      ]),
    });
    expect(f.executor.execute).toHaveBeenCalledOnce();
    expect(
      unwrap(
        await f.service.handle({ operation: "read", runId: run.id }, "read"),
        "run",
      ),
    ).toMatchObject({
      state: "lost",
      error: { code: "NETWORK_UNKNOWN" },
    });
  });
  it("reports invalid authored configuration without probing unrelated runtimes", async () => {
    const f = fixture();
    saveSource(f.project, {
      entry: "run.sim",
      files: [{ path: "run.sim", text: deck }],
      dependencies: [],
    });
    f.project.simulationFolders[0]!.input.files.find(
      (file) => file.path === "experiment.json",
    )!.text = "{";
    const discovery = vi.spyOn(f.executor, "capabilities");
    expect(
      await f.service.handle(
        {
          operation: "run",
          source: {
            kind: "project-folder",
            folderId: SETUP_ID,
            expectedStructureRevision: f.project.structureRevision,
          },
        },
        "invalid-config",
      ),
    ).toMatchObject({
      ok: false,
      error: { code: "SIMULATION_COMPILE_REFUSED", recovery: "fix-input" },
    });
    expect(discovery).not.toHaveBeenCalled();
    expect(f.executor.execute).not.toHaveBeenCalled();
  });
  it("submits once, captures before discovery, and publishes evidence only after dispatch", async () => {
    const f = fixture("ngspice");
    const original = "RC\nV1 in 0 1\nR1 in 0 1k\n.control\nop\n.endc\n.end\n";
    saveSource(f.project, {
      entry: "run.cir",
      files: [{ path: "run.cir", text: original }],
      dependencies: [],
    });
    let ready!: () => void;
    const wait = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const discovery = vi
      .spyOn(f.executor, "capabilities")
      .mockImplementation(async () => {
        await wait;
        return { ...caps, rawfileCollection: "declared-single-ascii" };
      });
    vi.mocked(f.executor.execute).mockImplementation(async (input) => {
      expect(publish).not.toHaveBeenCalled();
      return { result: await ngspiceResult(input) };
    });
    const publish = vi.spyOn(f.files, "putMany");
    const request = {
      operation: "run",
      source: {
        kind: "project-folder",
        folderId: SETUP_ID,
        expectedStructureRevision: f.project.structureRevision,
      },
    };
    const first = f.service.handle(request, "submit");
    const repeated = f.service.handle(request, "submit");
    expect(
      await f.service.handle(
        {
          operation: "start",
          preparedId: "another-preparation",
          digest: "a".repeat(64),
        },
        "submit",
      ),
    ).toMatchObject({ ok: false, error: { code: "REQUEST_ID_REUSED" } });
    f.project.simulationFolders[0]!.input.files.find(
      (file) => file.path === "run.cir",
    )!.text = "changed after submit";
    ready();
    const a = unwrap(await first, "run");
    expect(unwrap(await repeated, "run").id).toBe(a.id);
    expect(discovery).toHaveBeenCalledExactlyOnceWith("test");
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
    expect(vi.mocked(f.executor.execute).mock.calls[0]![0].testbench).toBe(
      original,
    );
    await f.service.handle({ operation: "read", runId: a.id }, "wait", {
      waitMs: 1000,
    });
    const catalog = await f.files.catalog(a.id);
    expect(catalog?.files.some((file) => file.name === "prepared.cir")).toBe(
      true,
    );
    expect(unwrap(await f.service.handle(request, "submit"), "run").id).toBe(
      a.id,
    );
    expect(
      await f.service.handle({ ...request, timeoutMs: 12 }, "submit"),
    ).toMatchObject({ ok: false, error: { code: "REQUEST_ID_REUSED" } });
  });
  it("does not submit a captured input into a replacement session", async () => {
    const f = fixture();
    saveSource(f.project, {
      entry: "run.sim",
      files: [{ path: "run.sim", text: deck }],
      dependencies: [],
    });
    let ready!: () => void;
    vi.spyOn(f.executor, "capabilities").mockImplementation(
      () =>
        new Promise((resolve) => {
          ready = () => resolve(caps);
        }),
    );
    const pending = f.service.handle(
      {
        operation: "run",
        source: {
          kind: "project-folder",
          folderId: SETUP_ID,
          expectedStructureRevision: f.project.structureRevision,
        },
      },
      "switch",
    );
    await f.service.clear();
    ready();
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "SESSION_CHANGED" },
    });
    expect(f.executor.execute).not.toHaveBeenCalled();
  });
  it("waits inside one bounded read without starting or polling another run", async () => {
    const f = fixture();
    const { prepared } = await prepareRaw(f);
    const run = unwrap(
      await f.service.handle(
        {
          operation: "start",
          preparedId: prepared.id,
          digest: prepared.digest,
        },
        "start-wait",
      ),
      "run",
    );
    let settled = false;
    const waiting = f.service
      .handle({ operation: "read", runId: run.id }, "read-wait", {
        waitMs: 1_000,
      })
      .then((reply) => {
        settled = true;
        return reply;
      });
    await Promise.resolve();
    expect(settled).toBe(false);
    f.release();
    expect(unwrap(await waiting, "run").state).toBe("finished");
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    "publishes terminal state after the directory save resolves (%s)",
    async (saved) => {
      const f = fixture();
      let finish!: (saved: boolean) => void;
      const persist = vi.spyOn(f.files, "saveCatalog").mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const { prepared } = await prepareRaw(f);
      const run = unwrap(
        await f.service.handle(
          {
            operation: "start",
            preparedId: prepared.id,
            digest: prepared.digest,
          },
          "start",
        ),
        "run",
      );
      f.release();
      await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
      expect(
        unwrap(
          await f.service.handle(
            { operation: "read", runId: run.id },
            "before",
          ),
          "run",
        ).state,
      ).toBe("running");
      finish(saved);
      await vi.waitFor(async () => {
        const reply = unwrap(
          await f.service.handle({ operation: "read", runId: run.id }, "after"),
          "run",
        );
        expect(reply.state).toBe("finished");
        expect(reply.error?.code).toBe(
          saved ? undefined : "RUN_CATALOG_STORAGE_UNAVAILABLE",
        );
      });
      expect(f.executor.execute).toHaveBeenCalledTimes(1);
    },
  );
  it("retains completed receipts, catalogs and evidence after preparation expiry without rerunning", async () => {
    let now = 0;
    const f = fixture("ngspice", () => now);
    const log = "log line\n".repeat(16000);
    vi.mocked(f.executor.execute).mockImplementation(async (input) => ({
      result: { ...(await ngspiceResult(input)), log },
      rawfile: "original raw",
    }));
    const { prepared } = await prepareRaw(
      f,
      "Fixture\nV1 out 0 1\nR1 out 0 1k\n.end\n",
    );
    const start = {
      operation: "start" as const,
      preparedId: prepared.id,
      digest: prepared.digest,
    };
    const run = unwrap(await f.service.handle(start, "once"), "run");
    await vi.waitFor(async () => {
      expect(
        unwrap(
          await f.service.handle({ operation: "read", runId: run.id }, "poll"),
          "run",
        ).state,
      ).toBe("finished");
    });
    now = 24 * 60 * 60 * 1000;
    const retained = unwrap(
      await f.service.handle({ operation: "read", runId: run.id }, "later"),
      "run",
    );
    expect(retained.resultPreview).toBe(true);
    expect(retained.inputStatus).toBe("unchanged");
    expect(
      await f.service.handle(
        { operation: "catalog", runId: run.id },
        "catalog-later",
      ),
    ).toMatchObject({
      ok: true,
      catalog: { collection: "complete", datasets: [{ analysis: "op" }] },
    });
    const evidence = await f.files.readArtifact(
      retained.artifacts.find((item) => item.role === "result")!.id,
    );
    if (!evidence.ok) throw Error(evidence.error.message);
    expect(JSON.parse(evidence.text).log).toBe(log);
    expect(unwrap(await f.service.handle(start, "once"), "run").id).toBe(
      run.id,
    );
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
    expect(await f.service.handle(start, "new-start")).toMatchObject({
      ok: false,
      error: { code: "PREPARED_INPUT_UNAVAILABLE" },
    });
  });
  it("advertises the session concurrency limit and sequential batch path", async () => {
    const f = fixture("ngspice");
    expect(
      await f.service.handle({ operation: "capabilities" }, "capabilities"),
    ).toMatchObject({
      ok: true,
      capabilities: {
        maxActiveRuns: 1,
        batch: { execution: "sequential" },
      },
    });
  });

  it.each(["partial"] as const)(
    "delivers captured Specs and %s collection status through run reads and artifacts",
    async (collectionStatus) => {
      const f = fixture("ngspice");
      const source =
        "Spec fixture\nV1 out 0 1\nR1 out 0 1k\n* @spec peak <= 2 unit=V\n.control\nop\nmeas tran peak MAX v(out)\nwrite out.raw all\n.endc\n.end\n";
      vi.mocked(f.executor.execute).mockImplementation(async (input) => ({
        result: { ...(await ngspiceResult(input)), log: "peak = 1.8" },
        rawfile: "raw numbers",
        collectionStatus,
      }));
      const { prepared } = await prepareRaw(f, source);
      const started = unwrap(
        await f.service.handle(
          {
            operation: "start",
            preparedId: prepared.id,
            digest: prepared.digest,
          },
          "spec-start",
        ),
        "run",
      );
      await vi.waitFor(async () =>
        expect(
          unwrap(
            await f.service.handle(
              { operation: "read", runId: started.id },
              "spec-read",
            ),
            "run",
          ).state,
        ).toBe("finished"),
      );
      const finished = unwrap(
        await f.service.handle(
          { operation: "read", runId: started.id },
          "spec-final",
        ),
        "run",
      );
      const specFile = finished.artifacts.find((a) => a.name === "specs.json")!;
      const specRead = await f.files.readArtifact(specFile.id);
      if (!specRead.ok) throw Error("Missing Spec artifact");
      const fullSpecs = JSON.parse(specRead.text);
      expect(
        await f.service.handle(
          { operation: "record", runId: finished.id },
          "record",
        ),
      ).toMatchObject({
        record: {
          execution: { status: "completed", collection: "partial" },
          measurements: fullSpecs.results,
        },
      });
      expect(fullSpecs).toMatchObject({
        runId: started.id,
        preparedId: prepared.id,
        inputDigest: prepared.digest,
        results: [{ name: "peak", value: 1.8, judgment: "pass" }],
      });
      const artifact = finished.artifacts.find((a) => a.name === "specs.json")!;
      const catalogReply = await f.service.handle(
        { operation: "catalog", runId: finished.id },
        "catalog",
      );
      if (!catalogReply.ok || !("catalog" in catalogReply))
        throw Error("Missing catalog");
      expect(catalogReply.catalog).toMatchObject({
        runId: finished.id,
        execution: "completed",
        collection: collectionStatus,
        files: expect.arrayContaining([
          expect.objectContaining({ id: artifact.id, role: "specs" }),
          expect.objectContaining({ name: "prepared.cir", role: "prepared" }),
          expect.objectContaining({ name: "deck.cir", role: "source" }),
        ]),
      });
      const firstPage = await f.service.handle(
        {
          operation: "catalog",
          runId: finished.id,
          section: "files",
          limit: 1,
        },
        "catalog-page",
      );
      expect(firstPage).toMatchObject({
        ok: true,
        catalog: { files: [catalogReply.catalog.files[0]], datasets: [] },
        page: {
          section: "files",
          total: catalogReply.catalog.files.length,
          nextOffset: 1,
        },
      });
      const lastPage = await f.service.handle(
        {
          operation: "catalog",
          runId: finished.id,
          section: "files",
          offset: catalogReply.catalog.files.length,
        },
        "catalog-last",
      );
      expect(lastPage).toMatchObject({
        ok: true,
        catalog: { files: [] },
        page: { nextOffset: null },
      });
      expect(finished.catalog).toBeUndefined();
      expect(finished.details).toMatchObject({
        collection: collectionStatus,
        datasetCount: 1,
      });
      const manifest = await f.files.handle({
        action: "artifact",
        artifactId: finished.artifacts.find((a) => a.role === "manifest")!.id,
      });
      if (!manifest.ok || !("text" in manifest))
        throw Error("Missing manifest");
      expect(JSON.parse(manifest.text).catalog.collection).toBe(
        collectionStatus,
      );
      expect(finished.outputData).toBeUndefined();
      expect(finished.details?.specs).toMatchObject({
        available: true,
        total: 1,
        passed: 1,
        failed: 0,
      });
      expect(finished.artifacts.map((a) => a.name)).not.toEqual(
        expect.arrayContaining(["outputs.json"]),
      );
      expect(finished.artifacts.map((a) => a.name)).not.toEqual(
        expect.arrayContaining(["native-measurements.json"]),
      );
      await f.service.clear();
    },
  );
  it("hands off one complete AC CSV and only authored metrics, with no automatic summaries", async () => {
    const f = fixture("ngspice");
    const source =
      "AC fixture\nV1 out 0 1\nR1 out 0 1k\n.control\nac dec 80 10 1Meg\nmeas ac gain_at_fc FIND v(out) AT=1591.55\nwrite out.raw all\n.endc\n.end\n";
    const analysis = {
      analysis: "ac" as const,
      plotName: "AC Analysis",
      frequencyHz: [10, 1591.55],
      probes: [
        {
          name: "v(out)",
          quantity: "voltage",
          unit: "V",
          real: [0.99, 0.5],
          imag: [-0.01, -0.5],
        },
      ],
    };
    vi.mocked(f.executor.execute).mockImplementation(async (input) => ({
      result: {
        ...(await ngspiceResult(input)),
        log: "gain_at_fc = 0.5",
        data: { schemaVersion: 1, analyses: [analysis] },
      },
      rawfile: "captured raw",
    }));
    const { prepared } = await prepareRaw(f, source);
    const started = unwrap(
      await f.service.handle(
        {
          operation: "start",
          preparedId: prepared.id,
          digest: prepared.digest,
        },
        "ac-start",
      ),
      "run",
    );
    await vi.waitFor(async () =>
      expect(
        unwrap(
          await f.service.handle(
            { operation: "read", runId: started.id },
            "ac-poll",
          ),
          "run",
        ).state,
      ).toBe("finished"),
    );
    const finished = unwrap(
      await f.service.handle(
        { operation: "read", runId: started.id },
        "ac-read",
      ),
      "run",
    );
    expect(finished.result?.data).toBeUndefined();
    expect(finished.outputData).toBeUndefined();
    const full = await f.files.readArtifact(
      finished.artifacts.find((a) => a.name === "result.json")!.id,
    );
    if (!full.ok) throw Error("Missing full result");
    expect(JSON.parse(full.text).data.analyses).toEqual([analysis]);
    const spec = await f.files.readArtifact(
      finished.artifacts.find((a) => a.name === "specs.json")!.id,
    );
    if (!spec.ok) throw Error("Missing full Specs");
    expect(JSON.parse(spec.text)).toEqual(
      expect.objectContaining({
        results: [
          expect.objectContaining({
            name: "gain_at_fc",
            value: 0.5,
            judgment: "unconstrained",
          }),
        ],
      }),
    );
    expect(
      finished.artifacts
        .filter((a) => a.name.endsWith(".csv"))
        .map((a) => a.name)
        .sort(),
    ).toEqual(["ac-0.csv", "specs.csv"]);
    const csv = finished.artifacts.find((a) => a.name === "ac-0.csv")!;
    const read = await f.files.handle({
      action: "artifact",
      artifactId: csv.id,
    });
    if (!read.ok || !("text" in read)) throw Error("Missing AC CSV");
    expect(read.text).toContain("1591.55,0.5,-0.5");
    expect(read.text).toContain("0.99,-0.01");
    await f.service.clear();
  });
  it.each([true])(
    "runs a recoverable sequential batch (first run fails: %s)",
    async (firstRunFails) => {
      let now = 0;
      const files = new SimulationFiles(() => now);
      const project = createEmptyProject("batch-project", "Batch", "doc");
      project.simulationFolders = ["A", "B"].map((name) =>
        sourceFolder(`folder-${name.toLowerCase()}`, name, {
          entry: "tb.cir",
          files: [{ path: "tb.cir", text: `${deck}\n* Batch ${name}\n` }],
          dependencies: [],
        }),
      );
      const releases: Array<() => void> = [];
      let active = 0;
      let maxActive = 0;
      const executor: Executor = {
        capabilities: async () => caps,
        execute: vi.fn(
          (input) =>
            new Promise<Awaited<ReturnType<Executor["execute"]>>>((resolve) => {
              active++;
              maxActive = Math.max(maxActive, active);
              const index = releases.length;
              releases.push(() => {
                active--;
                void result(input).then((output) => {
                  if (firstRunFails && index === 0) {
                    output.result.outcome = { status: "failed" };
                    output.result.diagnostics.push({
                      severity: "error",
                      text: "Failed to bind analysis outputs.",
                    });
                  }
                  resolve(output);
                });
              });
            }),
        ),
        cancel: vi.fn(async () => releases.at(-1)?.()),
      };
      const service = new SimulationService(
        files,
        executor,
        () => project,
        () => now,
      );
      const preparedReply = await service.handle(
        {
          operation: "prepare-batch",
          expectedStructureRevision: project.structureRevision,
          items: [
            { id: "tt", folderId: "folder-a" },
            { id: "ff", folderId: "folder-b" },
          ],
        },
        "prepare-batch",
      );
      expect(preparedReply).toMatchObject({
        ok: true,
        batch: {
          state: "prepared",
          items: [
            { id: "tt", state: "prepared" },
            { id: "ff", state: "prepared" },
          ],
        },
      });
      if (!preparedReply.ok || !("batch" in preparedReply)) return;
      expect(executor.execute).not.toHaveBeenCalled();

      const startRequest = {
        operation: "start-batch" as const,
        batchId: preparedReply.batch.id,
      };
      const started = await service.handle(startRequest, "start-batch-once");
      expect(started).toMatchObject({ ok: true, batch: { state: "running" } });
      expect(
        await service.handle(startRequest, "start-batch-once"),
      ).toMatchObject({
        ok: true,
        batch: { id: preparedReply.batch.id, state: "running" },
      });
      for (const changed of [
        { ...startRequest, timeoutMs: 5000 },
        {
          operation: "run",
          source: {
            kind: "project-folder",
            folderId: "folder-a",
            expectedStructureRevision: project.structureRevision,
          },
        },
        {
          operation: "start",
          preparedId: preparedReply.batch.items[0]!.prepared.id,
          digest: preparedReply.batch.items[0]!.prepared.digest,
        },
      ]) {
        expect(await service.handle(changed, "start-batch-once")).toMatchObject(
          {
            ok: false,
            error: { code: "REQUEST_ID_REUSED" },
          },
        );
      }
      await vi.waitFor(() => expect(executor.execute).toHaveBeenCalledTimes(1));
      now = 60 * 60 * 1000;
      await service.handle(
        { operation: "read-batch", batchId: preparedReply.batch.id },
        "late-poll",
      );
      releases[0]!();
      await vi.waitFor(() => expect(executor.execute).toHaveBeenCalledTimes(2));
      releases[1]!();
      await vi.waitFor(async () =>
        expect(
          await service.handle(
            { operation: "read-batch", batchId: preparedReply.batch.id },
            "read-batch",
          ),
        ).toMatchObject({
          ok: true,
          batch: {
            state: "finished",
            items: [
              {
                state: "finished",
                runId: expect.any(String),
                outcome: { status: firstRunFails ? "failed" : "completed" },
                execution: firstRunFails ? "failed" : "completed",
                collection: "complete",
                datasetCount: expect.any(Number),
                diagnostics: {
                  total: firstRunFails ? 1 : 0,
                  errors: firstRunFails ? 1 : 0,
                  warnings: 0,
                },
              },
              {
                state: "finished",
                runId: expect.any(String),
                outcome: { status: "completed" },
                execution: "completed",
                collection: "complete",
                datasetCount: expect.any(Number),
                diagnostics: { total: 0, errors: 0, warnings: 0 },
              },
            ],
          },
        }),
      );
      const withSignal = await service.handle(
        {
          operation: "read-batch",
          batchId: preparedReply.batch.id,
          signals: ["v(out)"],
        },
        "read-batch-signals",
      );
      expect(withSignal).toMatchObject({
        ok: true,
        batch: {
          items: [
            { signals: [{ signal: "v(out)", status: "available" }] },
            { signals: [{ signal: "v(out)", status: "available" }] },
          ],
        },
      });
      expect(maxActive).toBe(1);
      now += 24 * 60 * 60 * 1000;
      // Recover identifiers from the existing Batch resource rather than
      // submitting another start after a caller loses its transient Run IDs.
      const recovered = await service.handle(
        { operation: "read-batch", batchId: preparedReply.batch.id },
        "recover-batch",
      );
      if (!recovered.ok || !("batch" in recovered))
        throw Error(JSON.stringify(recovered));
      expect(recovered.batch.expiresAt).toBeNull();
      expect(
        new Set(recovered.batch.items.map((item) => item.runId)).size,
      ).toBe(2);
      for (const [index, item] of recovered.batch.items.entries()) {
        const run = unwrap(
          await service.handle(
            { operation: "read", runId: item.runId! },
            `recover-${index}`,
          ),
          "run",
        );
        expect(run.state).toBe("finished");
        expect(run.result?.outcome.status).toBe(
          firstRunFails && index === 0 ? "failed" : "completed",
        );
        expect(
          run.artifacts.some((artifact) => artifact.name === "log.txt"),
        ).toBe(true);
      }
      expect(executor.execute).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps missing, corrupt and foreign historical evidence unknown without touching raw files", async () => {
    const f = fixture();
    const { prepared } = await prepareRaw(f);
    const runId = await startPrepared(f, prepared);
    f.release();
    await f.service.handle({ operation: "read", runId }, "wait", {
      waitMs: 2000,
    });
    const saved = (await f.files.catalog(runId))!;
    const request = { operation: "record", runId };
    const seen = new Set<string>();
    const reconnect = fixture("ngspice", Date.now, {
      put: async () => {
        throw Error("Unexpected write");
      },
      get: async (id) => {
        const item = await f.files.readArtifact(id);
        if (!item.ok) return null;
        const { artifact: ref, text } = item;
        seen.add(ref.name);
        if (ref.name === "specs.json") return null;
        if (ref.name === "experiment-resolution.json")
          return { ref, text: text.replace('"version": 2', '"version": 1') };
        return { ref, text };
      },
      catalogs: async () => [{ catalog: saved, storedAt: 1 }],
    });
    const reply = await reconnect.service.handle(request, "damaged");
    expect(reply).toMatchObject({
      ok: true,
      current: null,
      record: {
        input: { experiment: null, preparedDigest: prepared.digest },
        resolved: null,
        execution: { environment: { executor: "local-host" } },
        measurements: null,
        evidence: {
          issues: expect.arrayContaining([
            {
              name: "experiment-resolution.json",
              code: "ARTIFACT_INTEGRITY_FAILED",
            },
            { name: "specs.json", code: "ARTIFACT_UNAVAILABLE" },
          ]),
        },
      },
    });
    expect([...seen].sort()).toEqual([
      "evidence-manifest.json",
      "experiment-resolution.json",
      "specs.json",
    ]);
    const withoutManifest = fixture("ngspice", Date.now, {
      put: async () => {
        throw Error("Unexpected write");
      },
      get: async (id) => {
        const file = await f.files.readArtifact(id);
        if (
          !file.ok ||
          file.artifact.role === "manifest" ||
          file.artifact.role === "specs"
        )
          return null;
        return { ref: file.artifact, text: file.text };
      },
      catalogs: async () => [{ catalog: saved, storedAt: 1 }],
    });
    expect(
      await withoutManifest.service.handle(request, "fallback"),
    ).toMatchObject({
      current: null,
      record: {
        input: { experiment: { version: 2 }, preparedDigest: prepared.digest },
        resolved: { simulator: "ngspice" },
        measurements: null,
        evidence: {
          issues: [
            { name: "evidence-manifest.json", code: "ARTIFACT_UNAVAILABLE" },
            { name: "specs.json", code: "ARTIFACT_UNAVAILABLE" },
          ],
        },
      },
    });
    await f.service.clear();
    await f.files.saveCatalog({
      ...saved,
      runId: "foreign",
      preparedId: "unrelated",
    });
    expect(
      await f.service.handle({ ...request, runId: "foreign" }, "wrong-run"),
    ).toMatchObject({
      record: {
        resolved: null,
        measurements: null,
        execution: { environment: null },
        evidence: {
          issues: expect.arrayContaining([
            { name: "evidence-manifest.json", code: "RUN_EVIDENCE_MISMATCH" },
          ]),
        },
      },
    });
    expect(f.executor.execute).toHaveBeenCalledOnce();
  });
  it("preserves repeated values and native diagnostics even when execution failed", async () => {
    const f = fixture();
    const { prepared } = await prepareRaw(
      f,
      deck
        .replace(".control", "* @spec peak <= 2 unit=V\n.control")
        .replace("op\n", "op\nmeas tran peak MAX v(out)\n"),
    );
    vi.mocked(f.executor.execute).mockImplementation(async (input) => ({
      result: {
        ...(await ngspiceResult(input)),
        outcome: { status: "failed" },
        diagnostics: [{ severity: "error", text: "analysis aborted" }],
        log: "peak = 1\npeak = 3",
      },
    }));
    const runId = await startPrepared(f, prepared);
    await f.service.handle({ operation: "read", runId }, "wait", {
      waitMs: 2000,
    });
    const reply = await f.service.handle(
      { operation: "record", runId },
      "record",
    );
    expect(reply).toMatchObject({
      record: {
        execution: { status: "failed" },
        diagnostics: {
          execution: [{ severity: "error", text: "analysis aborted" }],
        },
        measurements: [
          {
            id: "deck.cir:5:1",
            name: "peak",
            occurrence: 1,
            value: 1,
            unit: "V",
            reason: "run-incomplete",
          },
          {
            id: "deck.cir:5:2",
            name: "peak",
            occurrence: 2,
            value: 3,
            unit: "V",
            reason: "run-incomplete",
          },
        ],
      },
    });
  });
  it("bounds large reports and keeps ordered repeated measurement identities in the referenced file", async () => {
    const f = fixture();
    const row = {
      name: "peak",
      source: { path: "run.cir", line: 8, text: "* @spec peak > 1 unit=V" },
      unit: "V",
      expected: { kind: "limit", operator: ">", value: 1 },
      value: 1.1,
      judgment: "pass",
      reason: "satisfied",
      detail: "Meets the authored specification.",
    };
    const runId = "large";
    const preparedId = "frozen";
    const results = Array.from({ length: 350 }, (_, index) => ({
      ...row,
      id: "run.cir:8:" + (index + 1),
      occurrence: index + 1,
      logLine: index + 15,
    }));
    const specs = await f.files.put(
      "specs.json",
      "application/json",
      JSON.stringify({
        schemaVersion: 1,
        runId,
        preparedId,
        inputDigest: "a".repeat(64),
        results,
      }),
      { role: "specs" },
    );
    await f.files.saveCatalog({
      schemaVersion: 1,
      runId,
      preparedId,
      inputRevision: "saved",
      execution: "completed",
      collection: "complete",
      files: [specs],
      datasets: [],
    });
    const reply = await f.service.handle(
      { operation: "record", runId },
      "read",
    );
    expect(new Blob([JSON.stringify(reply)]).size).toBeLessThan(64 * 1024);
    expect(reply).toMatchObject({
      record: {
        measurementCount: 350,
        measurements: null,
        omitted: ["measurements"],
        evidence: { files: [specs], fileCount: 1 },
      },
    });
    const full = await f.files.readArtifact(specs.id);
    if (!full.ok) throw Error(full.error.message);
    expect(JSON.parse(full.text).results).toEqual(results);
    const catalog = (await f.files.catalog(runId))!;
    await f.files.saveCatalog({
      ...catalog,
      files: [
        ...catalog.files,
        ...Array.from({ length: 200 }, (_, i) => ({
          ...specs,
          id: "large-raw-" + i,
          name: i + ".raw",
          role: "raw" as const,
        })),
      ],
    });
    expect(
      await f.service.handle({ operation: "record", runId }, "directory"),
    ).toMatchObject({
      record: {
        omitted: ["measurements", "evidence.files"],
        evidence: {
          fileCount: 201,
          files: null,
          continuation: { operation: "catalog", runId, section: "files" },
        },
      },
    });
    expect(f.executor.execute).not.toHaveBeenCalled();
  });
  it("reads historical variants through the catalog and history response contracts", async () => {
    const f = fixture();
    const source = {
      kind: "project-folder" as const,
      folderId: SETUP_ID,
      expectedStructureRevision: 3,
      variant: { environment: { corner: "ff", temperatureC: 80 } },
    };
    const runId = "historical";
    await f.files.saveCatalog({
      schemaVersion: 1,
      runId,
      preparedId: "past",
      inputRevision: "revision",
      source,
      execution: "completed",
      collection: "complete",
      files: [],
      datasets: [],
    });
    const catalog = await f.service.handle(
      { operation: "catalog", runId },
      "catalog",
    );
    const history = await f.service.handle({ operation: "history" }, "history");
    expect(SimulationReplySchema.parse(catalog)).toMatchObject({
      catalog: { source },
    });
    expect(SimulationReplySchema.parse(history)).toMatchObject({
      runs: [{ source }],
    });
    expect(
      await f.service.handle({ operation: "record", runId }, "record"),
    ).toMatchObject({
      current: null,
      record: {
        input: { source, experiment: null, bindings: null, hashes: null },
        resolved: null,
        measurements: null,
        diagnostics: { execution: null, output: null },
        evidence: { files: [] },
      },
    });
    expect(f.executor.execute).not.toHaveBeenCalled();
  });

  it("cites the temperature axis and authored options and analyses after an inserted .temp", async () => {
    const f = fixture();
    const text = deck
      .replace("\n", "\n.option reltol=1e-4\n")
      .replace("op\n", "op\nmeas tran peak MAX v(out)\n");
    saveSource(f.project, {
      entry: "run.cir",
      files: [{ path: "run.cir", text }],
      dependencies: [],
    });
    saveSweep(f.project.simulationFolders[0]!, [
      { kind: "temperature", values: [27, 125] },
    ]);
    const prepared = await f.service.handle(
      {
        operation: "prepare-sweep",
        folderId: SETUP_ID,
        expectedStructureRevision: f.project.structureRevision,
      },
      "temperature",
    );
    const record = await readSweepPoint(f, prepared, 1);
    expect(record.resolved).toMatchObject({
      settings: {
        temp: { value: 125, source: "experiment.json#runPlan.axes.0" },
        reltol: { value: 1e-4, source: "run.cir:2" },
      },
      statements: [
        { path: "run.cir", line: 8, text: "op" },
        { path: "run.cir", line: 9, text: "meas tran peak MAX v(out)" },
      ],
    });
  });

  it.each([false, true])(
    "keeps long sweep coordinates recoverable with bounded Run records (oversized %s)",
    async (oversized) => {
      const value = oversized ? "1." + "0".repeat(4010) : "1";
      const f = fixture();
      const names = ["A", "B", "C", "D"].map((c) => c.repeat(64));
      const declarations = names
        .map((name) => ".param " + name + "=0")
        .join("\n");
      saveSource(f.project, {
        entry: "tb.cir",
        files: [
          {
            path: "tb.cir",
            text: deck.replace("\n", "\n" + declarations + "\n"),
          },
        ],
        dependencies: [],
      });
      saveSweep(
        f.project.simulationFolders[0]!,
        names.map((variableId) => ({
          kind: "variable",
          variableId,
          values: [value],
        })),
      );
      const prepared = await f.service.handle(
        {
          operation: "prepare-sweep",
          folderId: SETUP_ID,
          expectedStructureRevision: f.project.structureRevision,
        },
        "long-label",
      );
      expect(prepared).toMatchObject({ ok: true });
      expect(SimulationReplySchema.parse(prepared)).toMatchObject({
        batch: {
          items: [
            { point: names.map((variableId) => ({ variableId, value })) },
          ],
        },
      });
      const record = await readSweepPoint(f, prepared, 0);
      expect(new Blob([JSON.stringify(record)]).size).toBeLessThanOrEqual(
        48 * 1024,
      );
      if (oversized) {
        expect(record.input.sweep).toBeNull();
        expect(record.omitted).toContain("input.sweep");
        expect(record.evidence.files).toContainEqual(
          expect.objectContaining({ name: "experiment-resolution.json" }),
        );
        const reply = await f.service.handle(
          { operation: "record", runId: record.runId, format: "run.json" },
          "export",
        );
        if (!reply.ok || !("text" in reply)) throw Error("Missing export");
        expect(JSON.parse(reply.text)).toEqual(record);
      } else
        expect(record.input.sweep?.point).toMatchObject(
          names.map((variableId) => ({ variableId, value })),
        );
    },
  );

  it("refuses execution-only changes before submission, even on a retry", async () => {
    const f = fixture();
    saveSource(f.project, {
      entry: "tb.cir",
      files: [{ path: "tb.cir", text: deck }],
      dependencies: [],
    });
    const source = {
      kind: "project-folder",
      folderId: SETUP_ID,
      expectedStructureRevision: f.project.structureRevision,
    };
    const variant = { environment: { temperatureC: 125 } };
    for (const request of [
      { operation: "run", source: { ...source, variant } },
      { operation: "prepare", source: { ...source, variant } },
      { operation: "start", preparedId: "p", digest: "0".repeat(64), variant },
      {
        operation: "prepare-batch",
        expectedStructureRevision: source.expectedStructureRevision,
        items: [{ id: "point", folderId: SETUP_ID, variant }],
      },
      { operation: "start-batch", batchId: "b", variant },
    ]) {
      expect(await f.service.handle(request, "run-once")).toMatchObject({
        ok: false,
        error: {
          recovery: "fix-input",
          message: expect.stringMatching(/save.*SPICE/i),
        },
      });
    }
    expect(f.executor.execute).not.toHaveBeenCalled();
    const request = { operation: "run", source, timeoutMs: 5000 };
    const first = unwrap(await f.service.handle(request, "run-once"), "run");
    expect(
      await f.service.handle(
        { ...request, source: { ...source, variant } },
        "run-once",
      ),
    ).toMatchObject({ ok: false });
    expect(await f.service.handle(request, "run-once")).toMatchObject({
      run: { id: first.id },
    });
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
    f.release();
  });

  it("expands only the saved Run Plan and refuses mismatched axes before preparation", async () => {
    const f = fixture();
    saveSource(f.project, {
      entry: "tb.cir",
      files: [{ path: "tb.cir", text: deck }],
      dependencies: [],
    });
    const request = {
      operation: "prepare-sweep",
      folderId: SETUP_ID,
      expectedStructureRevision: f.project.structureRevision,
    };
    const axes = [{ kind: "temperature", values: [27, 125] }];
    const refused = {
      ok: false,
      error: {
        code: "SIMULATION_SAVED_SWEEP_REQUIRED",
        recovery: "fix-input",
        message: expect.stringMatching(/save.*run plan/i),
      },
    };
    expect(
      await f.service.handle({ ...request, axes }, "unsaved"),
    ).toMatchObject(refused);
    const config = f.project.simulationFolders[0]!.input.files[0]!;
    const save = (values: number[]) => {
      config.text = JSON.stringify({
        version: 1,
        environment: { profileId: "test" },
        runPlan: { mode: "sweep", axes: [{ kind: "temperature", values }] },
      });
      return {
        ...request,
        expectedStructureRevision: ++f.project.structureRevision,
      };
    };
    const current = save([27, 125]);
    expect(await f.service.handle({ ...request, axes }, "stale")).toMatchObject(
      {
        error: {
          code: "PROJECT_STRUCTURE_REVISION_CONFLICT",
          currentRevision: current.expectedStructureRevision,
        },
      },
    );
    expect(
      await f.service.handle(
        { ...current, axes: [{ kind: "temperature", values: [125, 27] }] },
        "changed",
      ),
    ).toMatchObject(refused);
    expect(await f.service.handle(current, "saved")).toMatchObject({
      ok: true,
      batch: {
        items: [{ point: [{ value: 27 }] }, { point: [{ value: 125 }] }],
      },
    });
    expect(
      await f.service.handle(save(Array(17).fill(25)), "too-large"),
    ).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("16") },
    });
    expect(f.executor.execute).not.toHaveBeenCalled();
  });

  it("never substitutes a nominal run for a folder with a saved sweep", async () => {
    const f = fixture();
    saveSource(f.project, {
      entry: "tb.cir",
      files: [{ path: "tb.cir", text: deck }],
      dependencies: [],
    });
    saveSweep(f.project.simulationFolders[0]!, [
      { kind: "temperature", values: [25, 80] },
    ]);
    const expectedStructureRevision = f.project.structureRevision;
    const source = {
      kind: "project-folder",
      folderId: SETUP_ID,
      expectedStructureRevision,
    };
    for (const request of [
      { operation: "prepare", source },
      { operation: "run", source },
      {
        operation: "prepare-batch",
        expectedStructureRevision,
        items: [{ id: "saved", folderId: SETUP_ID }],
      },
    ]) {
      expect(await f.service.handle(request, request.operation)).toMatchObject({
        ok: false,
        error: {
          recovery: "fix-input",
          message: expect.stringContaining("prepare-sweep"),
        },
      });
    }
    expect(f.executor.execute).not.toHaveBeenCalled();
  });

  it("freezes one drawing for the whole batch before asynchronous discovery", async () => {
    const project = CircuitProjectSchema.parse(
      currentFiveTransistorOtaCircuitSource(),
    );
    const folder = ngspiceOtaFolder(project, "op");
    const f = fixture();
    const service = new SimulationService(f.files, f.executor, () => project);
    const pending = service.handle(
      {
        operation: "prepare-batch",
        expectedStructureRevision: project.structureRevision,
        items: [
          { id: "first", folderId: folder.id },
          { id: "repeat", folderId: folder.id },
        ],
      },
      "capture",
    );
    // A local document edit can advance its revision independently of the structure.
    const document = project.documents.find((d) =>
      d.instances.some((instance) => instance.netlist?.parameters.w),
    )!;
    document.instances.find(
      (instance) => instance.netlist?.parameters.w,
    )!.netlist!.parameters.w = "9u";
    document.revision++;
    const result = await pending;
    if (!result.ok || !("batch" in result)) throw Error(JSON.stringify(result));
    const [first, repeat] = result.batch.items;
    expect(repeat!.prepared.digest).toBe(first!.prepared.digest);
    expect(repeat!.prepared.inputRevision).toBe(first!.prepared.inputRevision);
  });

  it("rejects a saved parameter axis when its device is outside the emitted circuit", async () => {
    const project = CircuitProjectSchema.parse(
      currentFiveTransistorOtaCircuitSource(),
    );
    saveSource(project, {
      entry: "tb.cir",
      files: [{ path: "tb.cir", text: deck }],
      dependencies: [],
    });
    const document = project.documents.find((d) =>
      d.instances.some((instance) => instance.netlist?.parameters.w),
    )!;
    const instance = document.instances.find(
      (instance) => instance.netlist?.parameters.w,
    )!;
    saveSweep(project.simulationFolders[0]!, [
      {
        kind: "parameter",
        documentId: document.id,
        instanceId: instance.id,
        parameter: "w",
        values: ["10u", "20u"],
      },
    ]);
    const f = fixture();
    const service = new SimulationService(f.files, f.executor, () => project);
    expect(
      await service.handle(
        {
          operation: "prepare-sweep",
          expectedStructureRevision: project.structureRevision,
          folderId: SETUP_ID,
        },
        "unused",
      ),
    ).toMatchObject({
      ok: false,
      error: {
        recovery: "fix-input",
        message: expect.stringMatching(/emitted/i),
      },
    });
    expect(f.executor.execute).not.toHaveBeenCalled();
  });

  it("prepares parameter/corner/temperature sweep members with separate identities through the shared service", async () => {
    const project = CircuitProjectSchema.parse(
      currentFiveTransistorOtaCircuitSource(),
    );
    const folder = ngspiceOtaFolder(project, "op");
    const document = project.documents.find((d) =>
      d.instances.some((i) => i.netlist?.parameters.w),
    )!;
    const instance = document.instances.find((i) => i.netlist?.parameters.w)!;
    const f = fixture();
    f.executor.capabilities = async () => ({
      ...caps,
      profiles: [
        {
          ...caps.profiles[0]!,
          corners: ["tt", "ff"],
        },
      ],
    });
    const service = new SimulationService(f.files, f.executor, () => project);
    const request = {
      operation: "prepare-sweep" as const,
      folderId: folder.id,
      expectedStructureRevision: project.structureRevision,
      axes: [
        {
          kind: "parameter" as const,
          documentId: document.id,
          instanceId: instance.id,
          parameter: "w",
          values: ["10u", "20u"],
        },
        { kind: "corner" as const, values: ["tt", "ff"] },
        { kind: "temperature" as const, values: [27, 125] },
      ],
    };
    saveSweep(folder, request.axes);
    const before = structuredClone(project);
    const reply = await service.handle(request, "native-parameter-sweep");
    expect(reply).toMatchObject({ ok: true, batch: { state: "prepared" } });
    if (!reply.ok || !("batch" in reply)) throw Error(JSON.stringify(reply));
    expect(reply.batch.items.map((item) => item.label)).toEqual([
      `${instance.reference}.w=10u, corner=tt, temp=27C`,
      `${instance.reference}.w=10u, corner=tt, temp=125C`,
      `${instance.reference}.w=10u, corner=ff, temp=27C`,
      `${instance.reference}.w=10u, corner=ff, temp=125C`,
      `${instance.reference}.w=20u, corner=tt, temp=27C`,
      `${instance.reference}.w=20u, corner=tt, temp=125C`,
      `${instance.reference}.w=20u, corner=ff, temp=27C`,
      `${instance.reference}.w=20u, corner=ff, temp=125C`,
    ]);
    expect(reply.batch.items[0]?.point).toEqual([
      {
        axis: 0,
        kind: "parameter",
        documentId: document.id,
        instanceId: instance.id,
        reference: instance.reference,
        parameter: "w",
        value: "10u",
      },
      { axis: 1, kind: "corner", value: "tt" },
      { axis: 2, kind: "temperature", value: 27 },
    ]);
    expect(
      new Set(reply.batch.items.map((item) => item.prepared.digest)).size,
    ).toBe(8);
    expect(
      reply.batch.items.map((item) => item.prepared.environment.corner),
    ).toEqual(["tt", "tt", "ff", "ff", "tt", "tt", "ff", "ff"]);
    expect(
      reply.batch.items.map((item) => item.prepared.environment.temperatureC),
    ).toEqual([27, 125, 27, 125, 27, 125, 27, 125]);
    expect(project).toEqual(before);
    expect(f.executor.execute).not.toHaveBeenCalled();
    const again = await service.handle(request, "native-parameter-repeat");
    if (!again.ok || !("batch" in again)) throw Error(JSON.stringify(again));
    expect(again.batch.items.map((item) => item.prepared.digest)).toEqual(
      reply.batch.items.map((item) => item.prepared.digest),
    );
    const prepareSaved = (axes: SimulationRunPlanAxis[]) => {
      saveSweep(folder, axes);
      return service.handle(
        {
          operation: "prepare-sweep",
          folderId: folder.id,
          expectedStructureRevision: ++project.structureRevision,
        },
        "invalid-" + axes[0]!.kind,
      );
    };
    expect(
      await prepareSaved([
        {
          kind: "parameter",
          documentId: document.id,
          instanceId: "missing",
          parameter: "w",
          values: ["10u"],
        },
      ]),
    ).toMatchObject({
      ok: false,
      error: {
        recovery: "fix-input",
        diagnostics: expect.arrayContaining([
          expect.objectContaining({
            code: "SIMULATION_VARIANT_INSTANCE_MISSING",
          }),
        ]),
      },
    });
    expect(
      await prepareSaved([{ kind: "corner", values: ["unqualified"] }]),
    ).toMatchObject({
      ok: false,
      error: { code: "SIMULATION_CORNER_UNSUPPORTED", recovery: "fix-input" },
    });
    expect(f.executor.execute).not.toHaveBeenCalled();
  });

  it("prepares saved ngspice PVT and source-parameter points through the existing batch", async () => {
    const project = CircuitProjectSchema.parse(
      currentFiveTransistorOtaCircuitSource(),
    );
    const folder = createSimulationFolder({
      id: SETUP_ID,
      name: "ngspice PVT",
      profileId: "test",
      engine: "ngspice",
      documentId: project.topDocumentId,
    });
    const entry = folder.input.files.find(
      (file) => file.path === folder.input.entry,
    )!;
    entry.text = entry.text.replace(
      '.include "circuit.spice"',
      '.param BIAS=0.9\n.include "circuit.spice"',
    );
    project.simulationFolders = [folder];
    const document = project.documents.find((item) =>
      item.instances.some((instance) => instance.netlist?.parameters.w),
    )!;
    const instance = document.instances.find(
      (item) => item.netlist?.parameters.w,
    )!;
    const f = fixture("ngspice");
    f.executor.capabilities = async () => ({
      ...caps,
      rawfileCollection: "declared-single-ascii",
      profiles: [{ ...caps.profiles[0]!, corners: ["tt", "ff"] }],
      modelLibrary: { path: "models.lib", section: "tt" },
    });
    const service = new SimulationService(f.files, f.executor, () => project);
    saveSweep(folder, [
      { kind: "corner", values: ["tt", "ff"] },
      { kind: "temperature", values: [27, 125] },
      { kind: "variable", variableId: "BIAS", values: ["0.8", "0.9"] },
      {
        kind: "parameter",
        documentId: document.id,
        instanceId: instance.id,
        parameter: "w",
        values: ["33u", "44u"],
      },
    ]);
    const before = structuredClone(project);
    const reply = await service.handle(
      {
        operation: "prepare-sweep",
        folderId: folder.id,
        expectedStructureRevision: project.structureRevision,
      },
      "ngspice-native-pvt",
    );
    if (!reply.ok || !("batch" in reply)) throw Error(JSON.stringify(reply));
    expect(reply.batch.items).toHaveLength(16);
    expect(
      new Set(reply.batch.items.map((item) => item.prepared.digest)).size,
    ).toBe(16);
    expect(reply.batch.items[0]!.prepared.environment).toMatchObject({
      corner: "tt",
      temperatureC: 27,
    });
    expect(reply.batch.items[15]!.prepared.environment).toMatchObject({
      corner: "ff",
      temperatureC: 125,
    });
    expect(project).toEqual(before);
    expect(f.executor.execute).not.toHaveBeenCalled();
  });

  it("expands corner, Design Variable and instance parameter axes into one batch", async () => {
    const project = CircuitProjectSchema.parse(
      currentFiveTransistorOtaCircuitSource(),
    );
    const folder = ngspiceOtaFolder(project, "op");
    const root = project.documents.find(
      (document) => document.id === project.topDocumentId,
    )!;
    const source = root.instances.find(
      (instance) =>
        instance.netlist?.binding?.kind === "primitive" &&
        instance.netlist.binding.deviceClass === "voltage-source" &&
        "low" in instance.netlist.parameters,
    );
    if (!source) throw new Error("source");
    // The source declaration owns the nominal value. Canvas owns its explicit
    // expression reference, not a second JSON binding/value table.
    source.netlist!.parameters.low = "{VIN}";
    const entry = folder.input.files.find(
      (file) => file.path === folder.input.entry,
    )!;
    entry.text = entry.text.replace(
      '.lib "models/library.inc"',
      '.param VIN=0.9\n.lib "models/library.inc"',
    );
    const f = fixture();
    f.executor.capabilities = async () => ({
      ...caps,
      profiles: [
        {
          id: "test",
          engine: "ngspice",
          corners: ["tt", "ff"],
          dependencies: [{ id: "models", sha256: "a".repeat(64) }],
        },
      ],
    });
    const service = new SimulationService(f.files, f.executor, () => project);
    saveSweep(folder, [
      { kind: "corner", values: ["tt", "ff"] },
      {
        kind: "variable",
        variableId: "VIN",
        values: ["0.85", "0.95"],
      },
      {
        kind: "parameter",
        documentId: root.id,
        instanceId: source.id,
        parameter: "high",
        values: ["0.91", "0.93"],
      },
    ]);
    const before = structuredClone(project);
    const reply = await service.handle(
      {
        operation: "prepare-sweep",
        folderId: folder.id,
        expectedStructureRevision: project.structureRevision,
      },
      "prepare-sweep",
    );
    expect(reply).toMatchObject({ ok: true, batch: { state: "prepared" } });
    if (!reply.ok || !("batch" in reply)) return;
    expect(reply.batch.items[0]).toMatchObject({
      label: `corner=tt, VIN=0.85, ${source.id}.high=0.91`,
      prepared: { environment: { corner: "tt" } },
    });
    expect(reply.batch.items).toHaveLength(8);
    expect(
      new Set(reply.batch.items.map((item) => item.prepared.digest)).size,
    ).toBe(8);
    expect(project).toEqual(before);
  });

  it("does not start a partially invalid batch and cancels queued members", async () => {
    const f = fixture();
    saveSource(f.project, {
      entry: "tb.cir",
      files: [{ path: "tb.cir", text: deck }],
      dependencies: [],
    });
    expect(
      await f.service.handle(
        {
          operation: "prepare-batch",
          expectedStructureRevision: f.project.structureRevision,
          items: [
            { id: "valid", folderId: SETUP_ID },
            { id: "missing", folderId: "folder-missing" },
          ],
        },
        "invalid-batch",
      ),
    ).toMatchObject({
      ok: false,
      error: { code: "SIMULATION_FOLDER_MISSING" },
    });
    expect(f.executor.execute).not.toHaveBeenCalled();

    const prepared = await f.service.handle(
      {
        operation: "prepare-batch",
        expectedStructureRevision: f.project.structureRevision,
        items: [
          { id: "one", folderId: SETUP_ID },
          { id: "two", folderId: SETUP_ID },
        ],
      },
      "cancel-prepare",
    );
    if (!prepared.ok || !("batch" in prepared)) return;
    await f.service.handle(
      { operation: "start-batch", batchId: prepared.batch.id },
      "cancel-start",
    );
    await vi.waitFor(() => expect(f.executor.execute).toHaveBeenCalledTimes(1));
    const cancelled = await f.service.handle(
      { operation: "cancel-batch", batchId: prepared.batch.id },
      "cancel-batch",
    );
    expect(cancelled).toMatchObject({
      ok: true,
      batch: {
        state: "cancelling",
        items: [{ state: "running" }, { state: "cancelled" }],
      },
    });
    await vi.waitFor(async () =>
      expect(
        await f.service.handle(
          { operation: "read-batch", batchId: prepared.batch.id },
          "cancel-read",
        ),
      ).toMatchObject({
        ok: true,
        batch: {
          state: "cancelled",
          expiresAt: null,
          items: [{ state: "finished" }, { state: "cancelled" }],
        },
      }),
    );
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
  });

  it("prepares the corner selected by a Canvas-bound folder", async () => {
    const project = CircuitProjectSchema.parse(
      currentFiveTransistorOtaCircuitSource(),
    );
    const folder = ngspiceOtaFolder(project, "op", "ff");
    const f = fixture();
    f.executor.capabilities = async () => ({
      ...caps,
      analyses: ["op", "dc", "ac", "tran"],
      profiles: [
        {
          id: "test",
          engine: "ngspice",
          corners: ["tt", "ff"],
          dependencies: [{ id: "models", sha256: "a".repeat(64) }],
        },
      ],
    });
    const before = structuredClone(project);
    const service = new SimulationService(f.files, f.executor, () => project);
    const prepared = unwrap(
      await service.handle(
        {
          operation: "prepare",
          source: {
            kind: "project-folder",
            folderId: folder.id,
            expectedStructureRevision: project.structureRevision,
          },
        },
        "prepare-ff",
      ),
      "prepared",
    );
    expect(prepared.environment.corner).toBe("ff");
    expect(project).toEqual(before);
    const artifact = prepared.artifacts.find(
      (candidate) => candidate.name === "prepared.cir",
    );
    expect(
      await f.files.handle({ action: "artifact", artifactId: artifact!.id }),
    ).toMatchObject({
      ok: true,
      text: expect.stringContaining('.lib "models/library.inc" ff'),
    });
  });

  it("prepares the explicitly addressed folder when a Project has several", async () => {
    const f = fixture();
    f.project.simulationFolders = ["A", "B"].map((name) =>
      sourceFolder(`folder-${name.toLowerCase()}`, name, {
        entry: "tb.cir",
        files: [
          { path: "tb.cir", text: `${name} deck\n.control\nop\n.endc\n.end\n` },
        ],
        dependencies: [],
      }),
    );
    const prepared = unwrap(
      await f.service.handle(
        {
          operation: "prepare",
          source: {
            kind: "project-folder",
            folderId: "folder-b",
            expectedStructureRevision: f.project.structureRevision,
          },
        },
        "prepare-b",
      ),
      "prepared",
    );
    unwrap(
      await f.service.handle(
        {
          operation: "start",
          preparedId: prepared.id,
          digest: prepared.digest,
        },
        "start-b",
      ),
      "run",
    );
    await vi.waitFor(() =>
      expect(f.executor.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          testbench: "B deck\n.control\nop\n.endc\n.end\n",
        }),
        expect.any(String),
        undefined,
        { preparedId: prepared.id, preparedDigest: prepared.digest },
      ),
    );
    f.release();
  });

  it("rejudges only changed limits against retained local values", async () => {
    const f = fixture("ngspice");
    vi.mocked(f.executor.execute).mockImplementation(async (input) => ({
      result: {
        ...(await ngspiceResult(input)),
        log: "peak = 1.8\npeak = 2.1",
      },
    }));
    saveSource(f.project, {
      entry: "tb.cir",
      files: [
        {
          path: "tb.cir",
          text: deck.replace(
            ".control",
            "* @spec peak <= 1 unit=V\n.control\nmeas tran peak MAX v(out)",
          ),
        },
      ],
      dependencies: [],
    });

    const before = structuredClone(f.project);
    const prepared = unwrap(
      await f.service.handle(
        {
          operation: "prepare",
          source: {
            kind: "project-folder",
            folderId: SETUP_ID,
            expectedStructureRevision: f.project.structureRevision,
          },
        },
        "project-raw",
      ),
      "prepared",
    );
    expect(prepared.mode).toBe("source");
    expect(f.project).toEqual(before);
    expect(f.executor.execute).not.toHaveBeenCalled();

    const run = unwrap(
      await f.service.handle(
        {
          operation: "start",
          preparedId: prepared.id,
          digest: prepared.digest,
        },
        "run-project-raw",
      ),
      "run",
    );
    f.release();
    await vi.waitFor(async () =>
      expect(
        unwrap(
          await f.service.handle(
            { operation: "read", runId: run.id },
            "read-project-raw",
          ),
          "run",
        ),
      ).toMatchObject({ state: "finished", inputStatus: "unchanged" }),
    );
    const file = f.project.simulationFolders[0]!.input.files[1]!;
    const read = async () =>
      unwrap(
        await f.service.handle({ operation: "read", runId: run.id }, "limits"),
        "run",
      );
    const retained = f.service.captureAuthorReport();
    file.text = file.text.replace("<= 1", "<= 2");
    f.project.structureRevision++;
    expect(await read()).toMatchObject({
      inputStatus: "changed",
      details: { specs: { failed: 2 } },
      reassessment: {
        results: [
          { value: 1.8, judgment: "pass" },
          { value: 2.1, judgment: "failed", expected: { value: 2 } },
        ],
      },
    });
    expect(await f.service.latestAuthorReport()).toMatchObject({
      capturedLimits: [{ text: "* @spec peak <= 1 unit=V" }],
    });
    expect(await retained?.(f.project)).toMatchObject({
      capturedLimits: [{ text: "* @spec peak <= 1 unit=V" }],
    });
    file.text = file.text.replace("MAX", "MIN");
    f.project.structureRevision++;
    expect((await read()).reassessment).toBeUndefined();
    await f.service.clear();
    expect(await retained?.(f.project)).toBeUndefined();
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
  });
  it("prepares and runs a persisted raw Project folder without mutating it", async () => {
    const f = fixture();
    saveSource(f.project, {
      entry: "tb.cir",
      files: [{ path: "tb.cir", text: deck }],
      dependencies: [],
    });

    const before = structuredClone(f.project);
    const prepared = unwrap(
      await f.service.handle(
        {
          operation: "prepare",
          source: {
            kind: "project-folder",
            folderId: SETUP_ID,
            expectedStructureRevision: f.project.structureRevision,
          },
        },
        "project-raw",
      ),
      "prepared",
    );
    expect(prepared.mode).toBe("source");
    expect(f.project).toEqual(before);
    expect(f.executor.execute).not.toHaveBeenCalled();

    const run = unwrap(
      await f.service.handle(
        {
          operation: "start",
          preparedId: prepared.id,
          digest: prepared.digest,
        },
        "run-project-raw",
      ),
      "run",
    );
    f.release();
    await vi.waitFor(async () =>
      expect(
        unwrap(
          await f.service.handle(
            { operation: "read", runId: run.id },
            "read-project-raw",
          ),
          "run",
        ),
      ).toMatchObject({ state: "finished", inputStatus: "unchanged" }),
    );
  });

  it("reports unresolved Project dependencies without reading host paths", async () => {
    const f = fixture();
    saveSource(f.project, {
      entry: "tb.cir",
      files: [
        {
          path: "tb.cir",
          text: 'SPICE dependency\n.include "models/device.lib"\n.control\nop\n.endc\n.end\n',
        },
      ],
      dependencies: [
        {
          id: "device-models",
          mountPath: "models/device.lib",
          sha256: "a".repeat(64),
        },
      ],
    });
    expect(
      await f.service.handle(
        {
          operation: "prepare",
          source: {
            kind: "project-folder",
            folderId: SETUP_ID,
            expectedStructureRevision: f.project.structureRevision,
          },
        },
        "project-dependency",
      ),
    ).toMatchObject({
      ok: false,
      error: {
        code: "SIMULATION_COMPILE_REFUSED",
        recovery: "fix-input",
        diagnostics: [
          { code: "SIMULATION_DEPENDENCY_UNAVAILABLE", severity: "error" },
        ],
      },
    });
    expect(f.executor.execute).not.toHaveBeenCalled();
  });

  it("resolves a declared raw dependency only through the selected Profile", async () => {
    const f = fixture();
    const modelDigest = "a".repeat(64);
    f.executor.capabilities = async () => ({
      ...caps,
      profiles: [
        {
          id: "test",
          corners: ["tt"],
          dependencies: [{ id: "device-models", sha256: modelDigest }],
        },
      ],
    });
    saveSource(f.project, {
      entry: "tb.cir",
      files: [
        {
          path: "tb.cir",
          text: 'SPICE dependency\n.lib "models/device.lib" tt\n.control\nop\n.endc\n.end\n',
        },
      ],
      dependencies: [
        {
          id: "device-models",
          mountPath: "models/device.lib",
          sha256: modelDigest,
        },
      ],
    });

    const prepared = unwrap(
      await f.service.handle(
        {
          operation: "prepare",
          source: {
            kind: "project-folder",
            folderId: SETUP_ID,
            expectedStructureRevision: f.project.structureRevision,
          },
        },
        "project-dependency-resolved",
      ),
      "prepared",
    );
    const started = unwrap(
      await f.service.handle(
        {
          operation: "start",
          preparedId: prepared.id,
          digest: prepared.digest,
        },
        "run-dependency-resolved",
      ),
      "run",
    );
    await vi.waitFor(() =>
      expect(f.executor.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          dependencies: [
            {
              id: "device-models",
              mountPath: "models/device.lib",
              sha256: modelDigest,
            },
          ],
        }),
        expect.any(String),
        undefined,
        { preparedId: prepared.id, preparedDigest: prepared.digest },
      ),
    );
    f.release();
    await vi.waitFor(async () =>
      expect(
        unwrap(
          await f.service.handle(
            { operation: "read", runId: started.id },
            "dependency-read",
          ),
          "run",
        ),
      ).toMatchObject({ state: "finished", inputStatus: "unchanged" }),
    );
    const saved = f.project.simulationFolders[0]!;

    saved.input.dependencies[0]!.sha256 = "b".repeat(64);
    f.project.structureRevision++;
    expect(
      unwrap(
        await f.service.handle(
          { operation: "read", runId: started.id },
          "dependency-changed-read",
        ),
        "run",
      ),
    ).toMatchObject({ inputStatus: "changed" });
  });

  it("rejects stale Project folder preparation by structure revision", async () => {
    const f = fixture();
    expect(
      await f.service.handle(
        {
          operation: "prepare",
          source: {
            kind: "project-folder",
            folderId: SETUP_ID,
            expectedStructureRevision: f.project.structureRevision + 1,
          },
        },
        "stale-project",
      ),
    ).toMatchObject({
      ok: false,
      error: {
        code: "PROJECT_STRUCTURE_REVISION_CONFLICT",
        recovery: "reprepare",
        currentRevision: f.project.structureRevision,
      },
    });
  });

  it("raw preparation does not mutate Project or execute; snapshots files and exports before running", async () => {
    const f = fixture(),
      before = structuredClone(f.project);
    const { prepared, workspaceId } = await prepareRaw(f);
    expect(f.project).toEqual(before);
    expect(f.executor.execute).not.toHaveBeenCalled();
    await f.files.handle({
      action: "update",
      owner: { kind: "session-workspace", workspaceId },
      expectedRevision: 1,
      writes: [{ path: "deck.cir", text: "changed" }],
    });
    const a = prepared.artifacts.find((a) => a.name === "prepared.cir")!;
    expect(
      await f.files.handle({ action: "artifact", artifactId: a.id }),
    ).toMatchObject({ ok: true, text: deck });
    expect(a.sha256).toBe(await sha256(deck));
  });
  it("start returns immediately; exact retries never execute twice, and another run can follow completion", async () => {
    const f = fixture(),
      { prepared } = await prepareRaw(f);
    const op = {
      operation: "start",
      preparedId: prepared.id,
      digest: prepared.digest,
    };
    const run = unwrap(await f.service.handle(op, "start-once"), "run");
    expect(run.state).toBe("running");
    expect(unwrap(await f.service.handle(op, "start-once"), "run").id).toBe(
      run.id,
    );
    expect(
      await f.service.handle({ ...op, timeoutMs: 100 }, "start-once"),
    ).toMatchObject({ ok: false, error: { code: "REQUEST_ID_REUSED" } });
    expect(await f.service.handle(op, "other")).toMatchObject({
      ok: false,
      error: { code: "SIMULATOR_BUSY" },
    });
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
    f.release();
    await vi.waitFor(async () =>
      expect(
        unwrap(
          await f.service.handle(
            { operation: "read", runId: run.id },
            crypto.randomUUID(),
          ),
          "run",
        ).state,
      ).toBe("finished"),
    );
    const finished = unwrap(
      await f.service.handle({ operation: "read", runId: run.id }, "read"),
      "run",
    );
    const evidence = finished.artifacts.find(
      (artifact) => artifact.name === "evidence-manifest.json",
    )!;
    const evidenceRead = await f.files.handle({
      action: "artifact",
      artifactId: evidence.id,
    });
    if (!evidenceRead.ok || !("text" in evidenceRead)) throw Error("evidence");
    expect(JSON.parse(evidenceRead.text)).toMatchObject({
      schemaVersion: 1,
      run: { id: finished.id, preparedId: prepared.id },
      prepared: { digest: prepared.digest },
      artifacts: expect.arrayContaining([
        expect.objectContaining({ name: "out.raw" }),
        expect.objectContaining({ name: "result.json" }),
      ]),
    });
    expect(unwrap(await f.service.handle(op, "next"), "run").id).not.toBe(
      run.id,
    );
  });
  it("input failures leave the same session usable; stale file edits and path escapes cannot overwrite input", async () => {
    const f = fixture();
    expect(
      await f.service.handle(
        {
          operation: "prepare",
          source: {
            kind: "project-folder",
            folderId: SETUP_ID,
            expectedStructureRevision: f.project.structureRevision,
          },
        },
        "bad",
      ),
    ).toMatchObject({
      ok: false,
      error: { code: "SIMULATION_FOLDER_MISSING", recovery: "fix-input" },
    });
    const { workspaceId } = await prepareRaw(f);
    for (const path of [
      "../escape",
      "/tmp/escape",
      ".spiceinit",
      "C:\\escape",
    ]) {
      expect(
        await f.files.handle({
          action: "update",
          owner: { kind: "session-workspace", workspaceId },
          expectedRevision: 1,
          writes: [{ path, text: "x" }],
        }),
      ).toMatchObject({
        ok: false,
        error: { code: "SIMULATION_FILE_INVALID" },
      });
    }
    expect(
      await f.files.handle({
        action: "update",
        owner: { kind: "session-workspace", workspaceId },
        expectedRevision: 0,
        writes: [],
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "WORKSPACE_REVISION_CONFLICT" },
    });
    expect(
      await f.service.handle({ operation: "capabilities" }, "still-live"),
    ).toMatchObject({ ok: true });
  });
  it("unknown execution remains lost and is never retried implicitly", async () => {
    const f = fixture();
    f.executor.execute = vi.fn(async () => {
      throw new ExecutionFailure(
        {
          code: "NETWORK_UNKNOWN",
          message: "lost",
          stage: "read",
          recovery: "not-retryable",
        },
        true,
      );
    });
    const { prepared } = await prepareRaw(f),
      op = {
        operation: "start",
        preparedId: prepared.id,
        digest: prepared.digest,
      };
    const run = unwrap(await f.service.handle(op, "once"), "run");
    await vi.waitFor(async () =>
      expect(
        unwrap(
          await f.service.handle({ operation: "read", runId: run.id }, "r"),
          "run",
        ).state,
      ).toBe("lost"),
    );
    await f.service.handle(op, "once");
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
    await f.service.clear();
    expect(
      await f.service.handle({ operation: "read", runId: run.id }, "r2"),
    ).toMatchObject({
      ok: true,
      run: { state: "lost", error: { code: "NETWORK_UNKNOWN" } },
    });
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
    f.files.clear();
    expect(
      await f.service.handle({ operation: "read", runId: run.id }, "r3"),
    ).toMatchObject({ ok: false, error: { code: "RUN_STATE_LOST" } });
  });
  it("cancel requests executor cleanup, and a late successful completion is not mislabeled cancelled", async () => {
    const f = fixture(),
      { prepared } = await prepareRaw(f);
    const run = unwrap(
      await f.service.handle(
        {
          operation: "start",
          preparedId: prepared.id,
          digest: prepared.digest,
        },
        "once",
      ),
      "run",
    );
    await f.service.handle({ operation: "cancel", runId: run.id }, "cancel");
    expect(f.executor.cancel).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () =>
      expect(
        unwrap(
          await f.service.handle({ operation: "read", runId: run.id }, "read"),
          "run",
        ).state,
      ).toBe("finished"),
    );
  });
});
