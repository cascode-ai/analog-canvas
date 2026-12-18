import type { SimulationSpecReport } from "./spec-contract.js";
import { capturedRecord } from "./run-record.js";
import { prepareExecutionInput, savedFolder } from "./prepare-input.js";
import type { CircuitProject } from "@icm/model";
import { savedSweep } from "./saved-sweep.js";
import { simulationAnalysisToCsv } from "@icm/spice-run";
import { simulationLanguageHelp, NGSPICE_LANGUAGE_REFERENCE } from "@icm/spice";
import { profileEngine, executionConfig } from "./profile-engine.js";
import {
  PREPARATION_VIEW_ARTIFACT,
  SimulationOperationSchema,
  SimulationBatchItemSchema,
  type ResultCatalog,
  problem,
  type ArtifactRef,
  type Prepared,
  type SimulationBatch,
  type SimulationBatchPoint,
  type SimulationBatchSignal,
  type SimulationOperation,
} from "./contract.js";
import {
  ArtifactCapacityError,
  SimulationFiles,
  type EvidenceEntry,
  type ReleaseEvidence,
} from "./files.js";
import {
  executionSpecReport,
  simulationSpecsToCsv,
  type SpecOrigins,
} from "./spec-results.js";
import {
  resultCatalog,
  recordObservations,
  jsonBytes,
} from "./result-catalog.js";

import {
  ExecutionFailure,
  validateExecutionOutput,
  type ExecutionInput,
  type Executor,
} from "./executor.js";
import {
  judgeSimulationCheckFolder,
  type AuthorReport,
} from "./simulation-check.js";
import { runReceipt, releaseRunData } from "./run-receipt.js";
import { ProjectInputIdentity, reassessLimits } from "./input-identity.js";
import { type Run, type SimulationReply, type Problem } from "./contract.js";
const EVIDENCE_STORAGE_DIAGNOSTIC = "RUN_EVIDENCE_STORAGE_UNAVAILABLE";
function withoutEvidenceProblem(
  error: Problem | undefined,
): Problem | undefined {
  if (!error || error.stage === "export") return undefined;
  const { diagnostics, ...execution } = error;
  const retained = diagnostics?.filter(
    (item) => item.code !== EVIDENCE_STORAGE_DIAGNOSTIC,
  );
  return {
    ...execution,
    ...(retained?.length ? { diagnostics: retained } : {}),
  };
}
function recordEvidenceProblem(run: Run, problem: Problem) {
  const execution = withoutEvidenceProblem(run.error);
  run.error = execution
    ? {
        ...execution,
        diagnostics: [
          ...(execution.diagnostics ?? []),
          {
            code: EVIDENCE_STORAGE_DIAGNOSTIC,
            severity: "warning",
            message: problem.message,
          },
        ],
      }
    : problem;
}
type Preparation = Extract<SimulationOperation, { operation: "prepare" }>;
type RecordedSource = NonNullable<ResultCatalog["source"]>;
type InputArtifact = {
  name: string;
  mediaType: string;
  text: string;
  metadata: Pick<ArtifactRef, "role" | "sourcePath" | "analysisIndex">;
};
type InternalRun = {
  report?: AuthorReport;
  view: Run;
  engine: "ngspice";
  prepared: Prepared;
  token: string;
  done: Promise<void>;
  source: RecordedSource;
  inputArtifacts?: InputArtifact[];
  retryEvidence?: (() => Promise<void>) | undefined;
  retryResult?: (() => Promise<void>) | undefined;
  savingEvidence?: Promise<void> | undefined;
  retainResultData?: boolean;
};
type StoredPrepared = {
  view: Prepared;
  input: ExecutionInput;
  origins: SpecOrigins;
  source: RecordedSource;
  inputArtifacts?: InputArtifact[];
  releaseEvidence?: ReleaseEvidence;
};
type BatchPrepareItem = {
  id: string;
  folderId: string;
  label?: string;
  point?: SimulationBatchPoint[];
  source: Preparation["source"];
  sweepIndex?: number;
};
type InternalBatch = {
  view: SimulationBatch;
  cancelled: boolean;
  done: Promise<void>;
  signalValues: Map<string, SimulationBatchSignal[]>;
};
const TTL = 15 * 60_000;
const MAX_READ_WAIT_MS = 20_000;

async function waitForRun(
  completion: Promise<void>,
  waitMs: number | undefined,
): Promise<void> {
  const duration = Math.min(Math.max(waitMs ?? 0, 0), MAX_READ_WAIT_MS);
  if (!duration) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      completion,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, duration);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
/** Retain only the report and judgments, without closing over the Run or its waveforms. */
function reportReader(
  original: AuthorReport,
  specs: SimulationSpecReport | undefined,
) {
  return async (project: CircuitProject) => {
    const report = structuredClone(original);
    const revision = await new ProjectInputIdentity().read(
      project,
      report.folderId,
    );
    if (revision === report.inputRevision) return report;
    if (!revision || !specs) return;
    const revised = await reassessLimits(
      project,
      report.folderId,
      undefined,
      report.inputRevision,
      specs,
    );
    if (!revised) return;
    const changed = new Map<string, (typeof specs.results)[number]["source"]>();
    for (const [index, { source }] of specs.results.entries()) {
      if (source.text !== revised.results[index]?.source.text)
        changed.set(JSON.stringify([source.path, source.line]), source);
    }
    report.capturedLimits = [...changed.values()].map(
      ({ path, line, text }) => ({ path, line, text }),
    );
    return report;
  };
}
/** One live session owns this service. UI visibility has no effect on execution. */
export class SimulationService {
  private prepared = new Map<string, StoredPrepared>();
  private runs = new Map<string, InternalRun>();
  private starts = new Map<string, { key: string; runId: string }>();
  private submissions = new Map<
    string,
    { key: string; reply: Promise<SimulationReply> }
  >();
  private batches = new Map<string, InternalBatch>();
  private batchStarts = new Map<string, { key: string; batchId: string }>();
  private epoch = 0;
  private inputIdentity = new ProjectInputIdentity();
  constructor(
    readonly files: SimulationFiles,
    private executor: Executor,
    private getProject: () => CircuitProject,
    private now: () => number = Date.now,
  ) {}
  async latestAuthorReport(): Promise<AuthorReport | undefined> {
    return this.captureAuthorReport()?.(this.getProject());
  }
  /** No folder run leaves a previous report intact. An ineligible newer run supersedes it. */
  captureAuthorReport() {
    const run = [...this.runs.values()]
      .reverse()
      .find((r) => r.source.kind === "project-folder");
    if (!run) return;
    if (!run.report || run.view.state !== "finished") return null;
    return reportReader(run.report, run.view.outputData?.specs);
  }
  async clear() {
    this.epoch++;
    this.inputIdentity.clear();
    const active = [...this.runs.values()].filter(
      (r) => r.view.state === "running" || r.view.state === "cancelling",
    );
    for (const prepared of this.prepared.values())
      void prepared.releaseEvidence?.();
    this.prepared.clear();
    this.runs.clear();
    this.starts.clear();
    this.submissions.clear();
    this.batches.clear();
    this.batchStarts.clear();
    // Draft/artifact teardown belongs to the File Resource owner.
    await Promise.allSettled(
      active.map((r) =>
        this.executor.cancel(r.token, r.prepared.environment.profileId),
      ),
    );
  }
  async handle(
    request: unknown,
    requestId: string,
    options: { waitMs?: number } = {},
  ): Promise<SimulationReply> {
    const parsed = SimulationOperationSchema.safeParse(request);
    if (!parsed.success)
      return problem(
        "SIMULATION_REQUEST_INVALID",
        parsed.error.issues[0]?.message ?? "Invalid request",
        "input",
      );
    const op = parsed.data;
    try {
      if (op.operation === "authoring-help") {
        if (op.profileId) {
          const caps = await this.executor.capabilities(op.profileId);
          const profile = caps.profiles.find((p) => p.id === op.profileId);
          const selected =
            profile && profileEngine(profile, caps.rawfileCollection);
          if (!selected)
            return problem(
              "SIMULATION_PROFILE_UNKNOWN",
              "Select an advertised Profile for authoring help",
              "input",
            );
        }
        const helpers = simulationLanguageHelp
          .filter((h) => h.context === "deck" || h.context === "control")
          .filter(
            (h) =>
              (!op.name || h.name === op.name) &&
              (!op.context ||
                h.context === (op.context === "circuit" ? "deck" : "control")),
          )
          .map((h) => ({
            name: h.name,
            context:
              h.context === "deck"
                ? ("circuit" as const)
                : ("control" as const),
            signature: h.signature,
            summary: h.summary,
            reference: `${NGSPICE_LANGUAGE_REFERENCE}#${h.section}`,
            source: h.signature,
          }));
        return op.name && !helpers.length
          ? problem(
              "SIMULATION_HELPER_NOT_FOUND",
              "No matching helper; omit name to list available ngspice helpers. This catalogue is not an execution allow-list.",
              "read",
            )
          : { ok: true, helpers };
      }
      this.prune();
      if (op.operation === "history") {
        try {
          return {
            ok: true,
            ...(await this.files.history(op.limit, op.cursor)),
          };
        } catch (error) {
          const invalidCursor =
            error instanceof Error &&
            error.message === "HISTORY_CURSOR_UNAVAILABLE";
          return problem(
            invalidCursor
              ? "HISTORY_CURSOR_UNAVAILABLE"
              : "RUN_HISTORY_UNAVAILABLE",
            "Retained run directory could not be read; no simulation was started",
            "read",
            invalidCursor ? "fix-input" : "retry-after",
          );
        }
      }
      if (
        op.operation === "history-usage" ||
        op.operation === "resource-usage"
      ) {
        try {
          if (op.operation === "resource-usage")
            return { ok: true, resources: [await this.files.resourceUsage()] };
          return { ok: true, usage: await this.files.usage() };
        } catch {
          return problem(
            "RUN_HISTORY_UNAVAILABLE",
            "Evidence usage could not be read; no simulation was started",
            "read",
            "retry-after",
          );
        }
      }
      if (op.operation === "history-delete") {
        const active = this.runs.get(op.runId);
        if (
          active &&
          ["running", "cancelling", "queued"].includes(active.view.state)
        )
          return problem(
            "RUN_HISTORY_ACTIVE",
            "Wait for this run to finish before deleting its history",
            "export",
            "retry-after",
          );
        // A terminal receipt may precede its final catalog write. Do not let
        // a late save resurrect a Run just deleted from this session.
        if (active) await active.done;
        try {
          const deletion = await this.files.deleteHistory(op.runId, op);
          if (deletion.deleted) this.runs.delete(op.runId);
          return { ok: true, deletion };
        } catch (error) {
          const code = error instanceof Error ? error.message : "";
          if (code === "RUN_HISTORY_NOT_FOUND")
            return problem(
              code,
              "No retained run has this ID",
              "export",
              "fix-input",
            );
          if (code === "RUN_HISTORY_ACTIVE")
            return problem(
              code,
              "Wait for this run to finish before deleting its history",
              "export",
              "retry-after",
            );
          if (code === "RUN_HISTORY_SAVED")
            return problem(
              code,
              "This run has a saved or unclassified archive. Pass includeSaved:true to delete it explicitly",
              "export",
              "fix-input",
            );
          if (code === "RUN_HISTORY_DELETE_UNAVAILABLE")
            return problem(
              code,
              "This host does not provide persistent Run deletion; no evidence was removed",
              "export",
              "not-retryable",
            );
          return problem(
            "RUN_HISTORY_DELETE_FAILED",
            "Run evidence was not fully removed; inspect history before retrying with a new request ID",
            "export",
            "retry-after",
          );
        }
      }
      if (op.operation === "capabilities") {
        const capabilities = await this.executor.capabilities(op.profileId);
        const profiles = capabilities.profiles.filter(
          (profile) => !op.profileId || profile.id === op.profileId,
        );
        if (op.profileId && !profiles.length)
          return problem(
            "SIMULATION_PROFILE_UNKNOWN",
            "Select an advertised Profile",
            "read",
            "fix-input",
          );
        return {
          ok: true,
          capabilities: {
            ...capabilities,
            profiles:
              op.detail === "summary"
                ? profiles.map(
                    ({
                      devices: _devices,
                      modelRuntime: _modelRuntime,
                      dependencies: _dependencies,
                      ...profile
                    }) => profile,
                  )
                : profiles,
            discovery: {
              detail: op.detail ?? "full",
              fullRequest: {
                operation: "capabilities",
                detail: "full",
                ...(op.profileId ? { profileId: op.profileId } : {}),
              },
            },
            inputs: ["source"],
            maxActiveRuns: 1,
            batch: {
              maxItems: 16,
              execution: "sequential",
              sweepAxes: ["corner", "temperature", "variable", "parameter"],
            },
          },
        };
      }
      if (op.operation === "prepare") return await this.prepare(op);
      if (
        ((op.operation === "run" || op.operation === "start") &&
          this.batchStarts.has(requestId)) ||
        (op.operation === "start-batch" &&
          (this.starts.has(requestId) || this.submissions.has(requestId)))
      )
        return problem(
          "REQUEST_ID_REUSED",
          "This request ID already identifies another simulation submission",
          "start",
        );
      if (op.operation === "run") return await this.submit(op, requestId);
      if (op.operation === "start") {
        if (this.submissions.has(requestId))
          return problem(
            "REQUEST_ID_REUSED",
            "This request ID identifies a run submission",
            "start",
          );
        return this.start(op, requestId);
      }
      if (op.operation === "prepare-batch") return await this.prepareBatch(op);
      if (op.operation === "prepare-sweep") return await this.prepareSweep(op);
      if (op.operation === "start-batch") return this.startBatch(op, requestId);
      if (op.operation === "read-batch" || op.operation === "cancel-batch")
        return await this.accessBatch(op);
      if (
        op.operation === "read" ||
        op.operation === "cancel" ||
        op.operation === "record" ||
        op.operation === "catalog"
      ) {
        const run = this.runs.get(op.runId);
        if (!run && op.operation !== "cancel") {
          const catalog = await this.files.catalog(op.runId);
          if (catalog && catalog.runId === op.runId) {
            if (op.operation === "record")
              return await this.recordReply(op, catalog);
            if (op.operation === "catalog")
              return this.catalogReply(catalog, op);
            return {
              ok: true,
              run: {
                id: catalog.runId,
                preparedId: catalog.preparedId,
                inputRevision: catalog.inputRevision,
                state:
                  catalog.execution === "cancelled" ||
                  catalog.execution === "lost"
                    ? catalog.execution
                    : "finished",
                artifacts: catalog.files,
                details: {
                  operation: "catalog",
                  runId: catalog.runId,
                  execution: catalog.execution,
                  collection: catalog.collection,
                  fileCount: catalog.files.length,
                  datasetCount: catalog.datasets.length,
                  analyses: catalog.datasets.map(
                    ({
                      analysisIndex,
                      analysis,
                      plotName,
                      pointCount,
                      axis,
                    }) => ({
                      analysisIndex,
                      analysis,
                      plotName,
                      pointCount,
                      ...(axis ? { axis } : {}),
                    }),
                  ),
                },
                ...(catalog.error ? { error: catalog.error } : {}),
                inputStatus: "unavailable",
                resultPreview: true,
              },
            };
          }
        }
        if (!run)
          return problem(
            "RUN_STATE_LOST",
            "No run with this ID remains in this session. It has not been restarted.",
            "read",
            "not-retryable",
          );
        if (op.operation === "catalog")
          return this.catalogReply(
            run.view.catalog ??
              resultCatalog(
                run.view,
                "pending",
                run.prepared.signalTargets,
                run.source,
              ),
            op,
          );
        if (
          op.operation === "read" &&
          run.view.state === "lost" &&
          run.retryResult
        ) {
          // Resume collection of this known server run, never admission. The
          // state change deduplicates simultaneous read requests.
          const retry = run.retryResult;
          run.retryResult = undefined;
          run.view.state = "running";
          run.done = retry();
        }
        if (
          op.operation === "read" &&
          ["running", "cancelling"].includes(run.view.state)
        )
          await waitForRun(run.done, options.waitMs);
        if (
          op.operation === "cancel" &&
          ["running", "cancelling", "lost"].includes(run.view.state)
        ) {
          if (run.view.state !== "lost") run.view.state = "cancelling";
          await this.executor.cancel(
            run.token,
            run.prepared.environment.profileId,
          );
          // Executor acknowledgement means termination requested; only completion confirms cleanup.
        }
        if (op.operation === "record") {
          if (
            !run.view.catalog ||
            run.view.state === "running" ||
            run.view.state === "cancelling"
          )
            return problem(
              "RUN_PENDING",
              "Wait for the Run to finish",
              "read",
              "retry-after",
            );
          return await this.recordReply(op, run.view.catalog, run);
        }
        const receipt = runReceipt(run.view);
        if (op.operation === "read") {
          const current = await this.currentInput(run);
          receipt.inputStatus = run.view.inputStatus = current.inputStatus;
          if (current.reassessment) receipt.reassessment = current.reassessment;
        }
        return { ok: true, run: receipt };
      }
      if ((op.preparedId ? 1 : 0) + (op.runId ? 1 : 0) !== 1)
        return problem(
          "ARTIFACT_TARGET_REQUIRED",
          "Select one prepared input or one run",
          "export",
        );
      if (op.runId) {
        const run = this.runs.get(op.runId);
        if (
          run?.retryEvidence &&
          !["running", "cancelling"].includes(run.view.state)
        ) {
          run.savingEvidence ??= run.retryEvidence().finally(() => {
            run.savingEvidence = undefined;
          });
          await run.savingEvidence;
        }
        if (run?.view.error && run.retryEvidence)
          return { ok: false, error: run.view.error };
      }
      const artifacts = op.runId
        ? this.runs.get(op.runId)?.view.artifacts
        : this.prepared.get(op.preparedId!)?.view.artifacts;
      return artifacts
        ? { ok: true, artifacts: [...artifacts] }
        : problem(
            "ARTIFACT_UNAVAILABLE",
            "Input/run is unavailable in this session",
            "export",
            "not-retryable",
          );
    } catch (error) {
      if (error instanceof ExecutionFailure)
        return { ok: false, error: error.problem };
      return {
        ok: false,
        error: {
          code: "INTERNAL_ERROR",
          message:
            "This operation failed; the session and authored input remain available.",
          stage:
            op.operation === "capabilities" ||
            op.operation === "authoring-help" ||
            op.operation === "history" ||
            op.operation === "history-usage" ||
            op.operation === "resource-usage" ||
            op.operation === "catalog" ||
            op.operation === "record"
              ? "read"
              : op.operation === "history-delete"
                ? "export"
                : op.operation === "prepare-batch"
                  ? "prepare"
                  : op.operation === "prepare-sweep"
                    ? "prepare"
                    : op.operation === "start-batch" || op.operation === "run"
                      ? "start"
                      : op.operation === "read-batch"
                        ? "read"
                        : op.operation === "cancel-batch"
                          ? "cancel"
                          : op.operation,
          recovery: "not-retryable",
          correlationId: crypto.randomUUID(),
        },
      };
    }
  }
  private async recordReply(
    op: Extract<SimulationOperation, { operation: "record" }>,
    catalog: ResultCatalog,
    run?: InternalRun,
  ): Promise<SimulationReply> {
    const record = await capturedRecord(this.files, catalog, run);
    const text = JSON.stringify(record);
    if (new Blob([text]).size > 48 * 1024)
      return problem("RUN_RECORD_TOO_LARGE", "Read the paged catalog", "read");
    if (op.format) return { ok: true, name: op.format, text };
    const current = run ? await this.currentInput(run) : null;
    return {
      ok: true,
      record,
      current:
        current?.reassessment && jsonBytes(current.reassessment) > 12 * 1024
          ? {
              inputStatus: current.inputStatus,
              reassessment: null,
              reassessmentOmitted: true,
            }
          : current,
    };
  }

  private async currentInput({ source, view, engine }: InternalRun) {
    if (source.kind === "workspace") {
      const snapshot = this.files.snapshot(
        source.workspaceId,
        source.expectedRevision,
      );
      return {
        inputStatus: snapshot.ok
          ? ("unchanged" as const)
          : snapshot.error.code === "WORKSPACE_REVISION_CONFLICT"
            ? ("changed" as const)
            : ("unavailable" as const),
        reassessment: null,
      };
    }
    const project = this.getProject();
    const revision = await this.inputIdentity.read(
      project,
      source.folderId,
      source.variant,
      engine,
    );
    const inputStatus: NonNullable<Run["inputStatus"]> =
      revision === null
        ? "unavailable"
        : revision === view.inputRevision
          ? "unchanged"
          : "changed";
    const reassessment =
      inputStatus === "changed" &&
      view.state === "finished" &&
      view.outputData?.specs
        ? await reassessLimits(
            project,
            source.folderId,
            source.variant,
            view.inputRevision,
            view.outputData.specs,
          )
        : null;
    return { inputStatus, reassessment: reassessment ?? null } as const;
  }

  private catalogReply(
    catalog: import("./contract.js").ResultCatalog,
    op: Extract<SimulationOperation, { operation: "catalog" }>,
  ): SimulationReply {
    if (!op.section) {
      if (op.offset !== undefined || op.limit !== undefined)
        return problem(
          "CATALOG_SECTION_REQUIRED",
          "Select files or datasets when paging the catalog",
          "read",
          "fix-input",
        );
      return { ok: true, catalog: structuredClone(catalog) };
    }
    const offset = op.offset ?? 0;
    const total = catalog[op.section].length;
    if (offset > total)
      return problem(
        "CATALOG_OFFSET_INVALID",
        "Offset exceeds catalog section length",
        "read",
        "fix-input",
      );
    const end = Math.min(total, offset + (op.limit ?? 50));
    const { signalTargets: _targets, ...metadata } = catalog;
    return {
      ok: true,
      catalog: structuredClone({
        ...metadata,
        files: [],
        datasets: [],
        [op.section]: catalog[op.section].slice(offset, end),
      }),
      page: {
        section: op.section,
        total,
        nextOffset: end < total ? end : null,
      },
    };
  }
  private prune() {
    const now = this.now();
    const pinned = new Set(
      [...this.batches.values()]
        .filter((batch) => ["running", "cancelling"].includes(batch.view.state))
        .flatMap((batch) => batch.view.items.map((item) => item.prepared.id)),
    );
    for (const [id, p] of this.prepared)
      if (p.view.expiresAt <= now && !pinned.has(id)) {
        void p.releaseEvidence?.();
        this.prepared.delete(id);
      }
    for (const [id, batch] of this.batches)
      if (
        batch.view.expiresAt !== null &&
        batch.view.expiresAt <= now &&
        batch.view.state === "prepared"
      )
        this.batches.delete(id);
    // Only unused execution preparations expire. Finished receipts and their
    // request identities survive for this host lifetime; evidence has its own storage.
  }
  private async prepareBatch(
    op: Extract<SimulationOperation, { operation: "prepare-batch" }>,
  ): Promise<SimulationReply> {
    return this.prepareBatchItems(
      op.items.map((item) => ({
        ...item,
        source: {
          kind: "project-folder" as const,
          folderId: item.folderId,
          expectedStructureRevision: op.expectedStructureRevision,
        },
      })),
    );
  }

  private async prepareSweep(
    op: Extract<SimulationOperation, { operation: "prepare-sweep" }>,
  ): Promise<SimulationReply> {
    const project = this.getProject();
    const found = savedFolder(project, op);
    if (!found.ok) return found;
    const config = executionConfig(found.folder);
    if (!config.ok) return config;
    const sweep = savedSweep(project, config.config, op.axes);
    if (!sweep.ok) return sweep;
    return this.prepareBatchItems(
      sweep.variants.map(({ label, point }, index) => ({
        id: `sweep-${index + 1}`,
        folderId: op.folderId,
        label:
          SimulationBatchItemSchema.shape.label.safeParse(label.join(", "))
            .data ?? `Point ${index + 1}`,
        point,
        source: {
          kind: "project-folder" as const,
          folderId: op.folderId,
          expectedStructureRevision: op.expectedStructureRevision,
        },
        sweepIndex: index,
      })),
      project,
    );
  }

  private async prepareBatchItems(
    requestedItems: readonly BatchPrepareItem[],
    sourceProject = this.getProject(),
  ): Promise<SimulationReply> {
    if (
      [...this.runs.values()].some((run) =>
        ["running", "cancelling"].includes(run.view.state),
      ) ||
      [...this.batches.values()].some((batch) =>
        ["running", "cancelling"].includes(batch.view.state),
      )
    ) {
      return {
        ok: false,
        error: {
          code: "SIMULATOR_BUSY",
          message: "This session already has an active run or batch",
          stage: "prepare",
          recovery: "retry-after",
          retryAfterMs: 1000,
        },
      };
    }
    const preparedIds: string[] = [];
    const items: SimulationBatch["items"] = [];
    // A document edit can leave structureRevision unchanged. Freeze once before discovery.
    const project = structuredClone(sourceProject);
    for (const item of requestedItems) {
      const reply = await this.prepare(
        {
          operation: "prepare",
          source: item.source,
        },
        {
          project,
          ...(item.sweepIndex !== undefined
            ? { sweepIndex: item.sweepIndex }
            : {}),
        },
      );
      if (!reply.ok || !("prepared" in reply)) {
        for (const preparedId of preparedIds) {
          void this.prepared.get(preparedId)?.releaseEvidence?.();
          this.prepared.delete(preparedId);
        }
        return reply;
      }
      preparedIds.push(reply.prepared.id);
      items.push({
        id: item.id,
        folderId: item.folderId,
        ...(item.label ? { label: item.label } : {}),
        ...(item.point ? { point: structuredClone(item.point) } : {}),
        prepared: structuredClone(reply.prepared),
        state: "prepared",
      });
    }
    const createdAt = this.now();
    const view: SimulationBatch = {
      id: crypto.randomUUID(),
      state: "prepared",
      createdAt,
      expiresAt: createdAt + TTL,
      items,
    };
    this.batches.set(view.id, {
      view,
      cancelled: false,
      done: Promise.resolve(),
      signalValues: new Map(),
    });
    return { ok: true, batch: structuredClone(view) };
  }
  private startBatch(
    op: Extract<SimulationOperation, { operation: "start-batch" }>,
    requestId: string,
  ): SimulationReply {
    const key = JSON.stringify([op.batchId, op.timeoutMs ?? null]);
    const old = this.batchStarts.get(requestId);
    if (old) {
      if (old.key !== key)
        return problem(
          "REQUEST_ID_REUSED",
          "This request ID already identifies a different batch start",
          "start",
        );
      const existing = this.batches.get(old.batchId);
      return existing
        ? { ok: true, batch: structuredClone(existing.view) }
        : problem(
            "BATCH_STATE_LOST",
            "The earlier batch is unavailable and was not restarted",
            "start",
            "not-retryable",
          );
    }
    const batch = this.batches.get(op.batchId);
    if (!batch)
      return problem(
        "BATCH_STATE_LOST",
        "Prepare the batch again; it is unavailable in this session",
        "start",
        "reprepare",
      );
    if (batch.view.state !== "prepared")
      return problem(
        "BATCH_ALREADY_STARTED",
        "This batch has already started; read it using its existing id",
        "start",
        "not-retryable",
      );
    if (
      [...this.runs.values()].some((run) =>
        ["running", "cancelling"].includes(run.view.state),
      ) ||
      [...this.batches.values()].some(
        (candidate) =>
          candidate !== batch &&
          ["running", "cancelling"].includes(candidate.view.state),
      )
    ) {
      return {
        ok: false,
        error: {
          code: "SIMULATOR_BUSY",
          message: "This session already has an active run",
          stage: "start",
          recovery: "retry-after",
          retryAfterMs: 1000,
        },
      };
    }
    this.batchStarts.set(requestId, { key, batchId: batch.view.id });
    batch.view.state = "running";
    for (const item of batch.view.items) item.state = "queued";
    const epoch = this.epoch;
    batch.done = this.executeBatch(batch, op.timeoutMs, requestId, epoch);
    return { ok: true, batch: structuredClone(batch.view) };
  }
  private async executeBatch(
    batch: InternalBatch,
    timeoutMs: number | undefined,
    requestId: string,
    epoch: number,
  ): Promise<void> {
    for (const item of batch.view.items) {
      if (epoch !== this.epoch) return;
      if (batch.cancelled) {
        item.state = "cancelled";
        continue;
      }
      const reply = this.start(
        {
          operation: "start",
          preparedId: item.prepared.id,
          digest: item.prepared.digest,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
        `${requestId}:${batch.view.id}:${item.id}`,
        batch.view.id,
      );
      if (!reply.ok || !("run" in reply)) {
        item.state = "failed";
        item.error = reply.ok
          ? {
              code: "BATCH_RUN_UNAVAILABLE",
              message: "Batch member did not create a run",
              stage: "start",
              recovery: "not-retryable",
            }
          : reply.error;
        continue;
      }
      item.runId = reply.run.id;
      item.state = "running";
      const run = this.runs.get(reply.run.id);
      await run?.done;
      if (!run) {
        item.state = "lost";
        continue;
      }
      this.populateBatchItem(item, run, batch);
      item.error = run.view.error;
      item.state =
        run.view.state === "cancelled"
          ? "cancelled"
          : run.view.state === "lost"
            ? "lost"
            : run.view.error
              ? "failed"
              : "finished";
      if (!run.view.error) {
        run.view = releaseRunData(run.view);
        run.retryEvidence = undefined;
      }
    }
    if (epoch !== this.epoch) return;
    batch.view.state = batch.cancelled
      ? "cancelled"
      : batch.view.items.some((item) => ["failed", "lost"].includes(item.state))
        ? "failed"
        : "finished";
    batch.view.expiresAt = null;
  }

  private populateBatchItem(
    item: SimulationBatch["items"][number],
    run: InternalRun,
    batch: InternalBatch,
  ) {
    const result = run.view.result;
    const catalog = run.view.catalog;
    if (result) {
      item.outcome = structuredClone(result.outcome);
      const diagnostics = result.diagnostics;
      item.diagnostics = {
        total: diagnostics.length,
        errors: diagnostics.filter((d) => d.severity === "error").length,
        warnings: diagnostics.filter((d) => d.severity === "warning").length,
      };
      batch.signalValues.set(item.id, this.batchSignalSummaries(result));
    }
    if (catalog) {
      item.execution = catalog.execution;
      item.collection = catalog.collection;
      item.datasetCount = catalog.datasets.length;
    }
    item.outputDiagnostics = run.view.outputData?.diagnostics.length ?? 0;
  }

  private batchSignalSummaries(result: NonNullable<Run["result"]>) {
    const summaries: SimulationBatchSignal[] = [];
    for (const [analysisIndex, analysis] of (
      result.data?.analyses ?? []
    ).entries()) {
      const sourceProbes = (analysis.probes ?? []) as Array<{
        name: string;
        unit: string | null;
        value?: number | number[];
        real?: number[];
        imag?: number[];
      }>;
      const probes =
        analysis.analysis === "ac"
          ? sourceProbes.map((probe) => {
              const real = probe.real ?? [];
              const imag = probe.imag;
              const values = imag
                ? real.map((re, index) => Math.hypot(re, imag[index] ?? 0))
                : real;
              return {
                name: probe.name,
                unit: probe.unit,
                values,
              };
            })
          : analysis.analysis === "op"
            ? sourceProbes.map((probe) => ({
                name: probe.name,
                unit: probe.unit,
                values: [probe.value as number],
              }))
            : sourceProbes.map((probe) => ({
                name: probe.name,
                unit: probe.unit,
                values: probe.value as number[],
              }));
      const candidates = [
        ...probes,
        ...(analysis.scalars ?? []).map((scalar) => ({
          name: scalar.name,
          unit: scalar.unit,
          values: [scalar.value],
        })),
      ];
      for (const candidate of candidates) {
        let value: number | undefined;
        let minimum = Infinity;
        let maximum = -Infinity;
        for (const entry of candidate.values) {
          if (!Number.isFinite(entry)) continue;
          value = entry;
          if (entry < minimum) minimum = entry;
          if (entry > maximum) maximum = entry;
        }
        if (value === undefined) continue;
        summaries.push({
          status: "available",
          signal: candidate.name,
          analysisIndex,
          analysis: analysis.analysis,
          unit: candidate.unit,
          value,
          aggregation: analysis.analysis === "op" ? "op" : "final",
          ...(analysis.analysis === "op"
            ? {}
            : {
                minimum,
                maximum,
              }),
        });
      }
    }
    return summaries;
  }
  private async accessBatch(
    op: Extract<
      SimulationOperation,
      { operation: "read-batch" | "cancel-batch" }
    >,
  ): Promise<SimulationReply> {
    const batch = this.batches.get(op.batchId);
    if (!batch)
      return problem(
        "BATCH_STATE_LOST",
        "No batch with this ID remains in this session",
        "read",
        "not-retryable",
      );
    if (
      op.operation === "cancel-batch" &&
      ["prepared", "running", "cancelling"].includes(batch.view.state)
    ) {
      batch.cancelled = true;
      batch.view.state = "cancelling";
      for (const item of batch.view.items) {
        if (item.state === "prepared" || item.state === "queued")
          item.state = "cancelled";
      }
      const running = batch.view.items.find(
        (item) => item.state === "running" && item.runId,
      );
      if (running?.runId) {
        const run = this.runs.get(running.runId);
        if (run && ["running", "cancelling", "lost"].includes(run.view.state)) {
          if (run.view.state !== "lost") run.view.state = "cancelling";
          await this.executor.cancel(
            run.token,
            run.prepared.environment.profileId,
          );
        }
      } else {
        batch.view.state = "cancelled";
        batch.view.expiresAt = null;
      }
    }
    if (op.operation === "read-batch" && op.signals?.length) {
      for (const item of batch.view.items) {
        const available = batch.signalValues.get(item.id) ?? [];
        item.signals = op.signals.map((signal) => {
          const found = available.find((entry) => entry.signal === signal);
          return (
            found ?? {
              status: "unavailable" as const,
              signal,
              reason:
                item.state === "finished"
                  ? "The requested signal was not collected"
                  : "The run has not produced a result yet",
            }
          );
        });
      }
    }
    return { ok: true, batch: structuredClone(batch.view) };
  }
  private submit(
    op: Extract<SimulationOperation, { operation: "run" }>,
    requestId: string,
  ): Promise<SimulationReply> {
    const key = JSON.stringify(op);
    const previous = this.submissions.get(requestId);
    if (previous)
      return previous.key === key
        ? previous.reply
        : Promise.resolve(
            problem(
              "REQUEST_ID_REUSED",
              "This request ID identifies a different submission",
              "start",
            ),
          );
    if (this.starts.has(requestId))
      return Promise.resolve(
        problem(
          "REQUEST_ID_REUSED",
          "This request ID identifies an existing start",
          "start",
        ),
      );
    if (this.submissions.size >= 256)
      return Promise.resolve(
        problem(
          "RUN_LIMIT",
          "Session submission history limit reached",
          "start",
          "reauthorize",
        ),
      );
    // Reserve the identity while preparation is in flight, not only after it.
    const reply = this.prepare(
      { operation: "prepare", source: op.source },
      { publish: false },
    ).then((prepared): SimulationReply => {
      if (!prepared.ok || !("prepared" in prepared)) return prepared;
      const result = this.start(
        {
          operation: "start",
          preparedId: prepared.prepared.id,
          digest: prepared.prepared.digest,
          ...(op.timeoutMs === undefined ? {} : { timeoutMs: op.timeoutMs }),
        },
        requestId,
      );
      void this.prepared.get(prepared.prepared.id)?.releaseEvidence?.();
      this.prepared.delete(prepared.prepared.id);
      return result;
    });
    this.submissions.set(requestId, { key, reply });
    return reply;
  }
  private async prepare(
    op: Preparation,
    {
      publish = true,
      project = structuredClone(this.getProject()),
      sweepIndex,
    }: {
      publish?: boolean;
      project?: CircuitProject;
      sweepIndex?: number;
    } = {},
  ): Promise<SimulationReply> {
    if (publish && this.prepared.size >= 32)
      return problem(
        "PREPARED_LIMIT",
        "Prepared input capacity reached; expired entries are removed automatically",
        "prepare",
        "retry-after",
      );
    const epoch = this.epoch;
    const preparation = await prepareExecutionInput(
      op,
      undefined,
      project,
      this.files,
      (profileId) => this.executor.capabilities(profileId),
      sweepIndex,
    );
    if (!preparation.ok) return preparation;
    const {
      input,
      vectors,
      outputs,
      deviceOperatingPoints,
      measurements,
      warnings,
      digest,
    } = preparation;
    if (epoch !== this.epoch)
      return problem(
        "SESSION_CHANGED",
        "Session changed during preparation",
        "prepare",
        "reauthorize",
      );
    const inputArtifacts: InputArtifact[] = [
      {
        name: "prepared.cir",
        mediaType: "text/plain",
        text: input.preparedDeck,
        metadata: { role: "prepared" as const },
      },
      ...input.files.map((file) => ({
        name: file.path,
        mediaType: "text/plain",
        text: file.text,
        metadata: { role: "source" as const, sourcePath: file.path },
      })),
      {
        name: "source-map.json",
        mediaType: "application/json",
        text: JSON.stringify(preparation.sourceMaps, null, 2),
        metadata: { role: "source-map" as const },
      },
      {
        name: "experiment-resolution.json",
        mediaType: "application/json",
        text: JSON.stringify(preparation.experiment, null, 2),
        metadata: { role: "prepared" },
      },
      ...(preparation.qualification.devices.length
        ? [
            {
              name: "model-qualification.json",
              mediaType: "application/json",
              text: JSON.stringify(preparation.qualification, null, 2),
              metadata: { role: "prepared" as const },
            },
          ]
        : []),
      ...("modelSources" in preparation && preparation.modelSources?.length
        ? [
            {
              name: "model-sources.json",
              mediaType: "application/json",
              text: JSON.stringify(preparation.modelSources, null, 2),
              metadata: {
                role: "source" as const,
                sourcePath: "model-sources.json",
              },
            },
          ]
        : []),
      {
        name: "prepared.json",
        mediaType: "application/json",
        text: JSON.stringify(input, null, 2),
        metadata: { role: "execution-input" as const },
      },
    ];
    const artifacts = publish
      ? await this.publishArtifacts(epoch, inputArtifacts)
      : [];
    if (epoch !== this.epoch)
      return problem(
        "SESSION_CHANGED",
        "Session ended during preparation",
        "prepare",
        "reauthorize",
      );
    const view: Prepared = {
      id: crypto.randomUUID(),
      digest,
      inputRevision: input.inputRevision,
      expiresAt: this.now() + TTL,
      mode: "source",
      environment: input.environment,
      vectors,
      signalNames: preparation.signalNames,
      signalTargets: preparation.signalTargets,
      outputs,
      deviceOperatingPoints,
      measurements,
      artifacts,
      warnings,
    };
    const summary: InputArtifact = {
      name: PREPARATION_VIEW_ARTIFACT,
      mediaType: "application/json",
      text: JSON.stringify(view),
      metadata: { role: "prepared" },
    };
    if (publish)
      artifacts.push(...(await this.publishArtifacts(epoch, [summary])));
    else inputArtifacts.push(summary);
    const releaseEvidence = publish
      ? await this.files.pinRun(
          `prepared:${view.id}`,
          artifacts.map((ref) => ref.id),
        )
      : undefined;
    if (epoch !== this.epoch) {
      await releaseEvidence?.();
      throw new Error("SESSION_CHANGED");
    }
    this.prepared.set(view.id, {
      input: structuredClone(input),
      origins: {
        authoredFiles: preparation.authoredFiles,
        sourceMaps: preparation.sourceMaps,
      },
      view,
      source: structuredClone({
        ...op.source,
        ...(preparation.variant ? { variant: preparation.variant } : {}),
      }),
      ...(publish ? {} : { inputArtifacts }),
      ...(releaseEvidence ? { releaseEvidence } : {}),
    });
    return { ok: true, prepared: structuredClone(view) };
  }
  private start(
    op: Extract<SimulationOperation, { operation: "start" }>,
    requestId: string,
    owningBatchId?: string,
  ): SimulationReply {
    const key = JSON.stringify([
      op.preparedId,
      op.digest,
      op.timeoutMs ?? null,
    ]);
    const old = this.starts.get(requestId);
    if (old) {
      if (old.key !== key)
        return problem(
          "REQUEST_ID_REUSED",
          "This request ID already identifies a different start",
          "start",
        );
      const run = this.runs.get(old.runId);
      return run
        ? { ok: true, run: runReceipt(run.view) }
        : problem(
            "RUN_STATE_LOST",
            "The earlier run is unavailable and was not restarted",
            "start",
            "not-retryable",
          );
    }
    if (this.starts.size >= 256)
      return problem(
        "RUN_LIMIT",
        "Session run history limit reached; open a new session",
        "start",
        "reauthorize",
      );
    const prepared = this.prepared.get(op.preparedId);
    if (!prepared || prepared.view.digest !== op.digest)
      return problem(
        "PREPARED_INPUT_UNAVAILABLE",
        "Prepare again; this input is expired or its digest differs",
        "start",
        "reprepare",
      );
    if (
      [...this.runs.values()].some((r) =>
        ["running", "cancelling"].includes(r.view.state),
      ) ||
      [...this.batches.values()].some(
        (batch) =>
          batch.view.id !== owningBatchId &&
          ["running", "cancelling"].includes(batch.view.state),
      )
    )
      return {
        ok: false,
        error: {
          code: "SIMULATOR_BUSY",
          message: "This session already has an active run",
          stage: "start",
          recovery: "retry-after",
          retryAfterMs: 1000,
        },
      };
    const view: Run = {
      id: crypto.randomUUID(),
      preparedId: prepared.view.id,
      inputRevision: prepared.view.inputRevision,
      state: "running",
      artifacts: [...prepared.view.artifacts],
    };
    const entry: InternalRun = {
      view,
      engine: "ngspice",
      prepared: structuredClone(prepared.view),
      token: crypto.randomUUID(),
      done: Promise.resolve(),
      source: prepared.source,
      ...(owningBatchId ? { retainResultData: true } : {}),
      ...(prepared.inputArtifacts
        ? { inputArtifacts: prepared.inputArtifacts }
        : {}),
    };
    this.runs.set(view.id, entry);
    this.starts.set(requestId, { key, runId: view.id });
    const epoch = this.epoch;
    entry.done = this.execute(
      entry,
      structuredClone(prepared.input),
      prepared.origins,
      op.timeoutMs,
      epoch,
    );
    return { ok: true, run: structuredClone(view) };
  }
  private async execute(
    run: InternalRun,
    input: ExecutionInput,
    origins: SpecOrigins,
    timeoutMs: number | undefined,
    epoch: number,
    acceptedOutput?:
      | Awaited<ReturnType<Executor["execute"]>>
      | (() => ReturnType<Executor["execute"]>),
  ) {
    let releaseEvidence: ReleaseEvidence | undefined;
    try {
      const totalStarted = performance.now();
      let executionWaitMs = 0;
      let resultMaterializationMs = 0;
      let managedTiming:
        Awaited<ReturnType<Executor["execute"]>>["timing"] | undefined;
      let materializationStarted: number | undefined;
      let collectionStatus: "complete" | "partial" = "complete";
      let terminalState: Run["state"] = "finished";
      try {
        releaseEvidence = await this.files.pinRun(
          run.view.id,
          run.view.artifacts.map((ref) => ref.id),
        );
        const executionOutput =
          (typeof acceptedOutput === "function"
            ? await acceptedOutput()
            : acceptedOutput) ??
          (await this.executor.execute(input, run.token, timeoutMs, {
            preparedId: run.prepared.id,
            preparedDigest: run.prepared.digest,
          }));
        executionWaitMs = performance.now() - totalStarted;
        const output = validateExecutionOutput(input, executionOutput);
        managedTiming = output.timing;
        if (epoch !== this.epoch) return;
        if (acceptedOutput) delete run.view.error;
        run.retryEvidence = () =>
          this.execute(run, input, origins, timeoutMs, epoch, output);
        run.view.result = output.result;
        collectionStatus = output.collectionStatus ?? "complete";
        const { specs, diagnostics } = executionSpecReport(
          input,
          output,
          {
            runId: run.view.id,
            preparedId: run.prepared.id,
            inputDigest: run.prepared.digest,
          },
          origins,
        );
        if (
          run.source.kind === "project-folder" &&
          !run.source.variant &&
          output.result.outcome.status === "completed" &&
          !output.cancelled
        ) {
          const id = run.source.folderId;
          const folder = this.getProject().simulationFolders.find(
            (f) => f.id === id,
          );
          if (folder) {
            const summary = judgeSimulationCheckFolder(
              folder,
              input,
              output,
              specs,
            );
            delete summary.message;
            run.report = {
              folderId: id,
              checkedAt: new Date(this.now()).toISOString(),
              inputRevision: run.view.inputRevision,
              folder: summary,
            };
          }
        }
        // Raw numeric data lives in result.data. Keep legacy output fields readable
        // for archives, but never produce a second waveform or automatic metrics.
        run.view.outputData = {
          schemaVersion: 1,
          analyses: [],
          diagnostics,
          specs,
        };
        materializationStarted = performance.now();
        // Preserve acquired data and Specs before any evidence persistence await.
        // The executor has already captured its immutable execution input.
        if (run.inputArtifacts) {
          await this.publishArtifacts(
            epoch,
            run.inputArtifacts,
            run.view.artifacts,
          );
          delete run.inputArtifacts;
        }
        const pendingArtifacts: EvidenceEntry[] = [
          {
            name: "log.txt",
            mediaType: "text/plain",
            text: output.result.log,
            metadata: { role: "log" },
          },
          {
            name: "specs.json",
            mediaType: "application/json",
            text: JSON.stringify(specs),
            metadata: { role: "specs" },
          },
          {
            name: "specs.csv",
            mediaType: "text/csv",
            text: simulationSpecsToCsv(specs),
            metadata: { role: "specs" },
          },
        ];
        if (diagnostics.length)
          pendingArtifacts.push({
            name: "outputs.json",
            mediaType: "application/json",
            text: JSON.stringify(run.view.outputData),
            metadata: { role: "diagnostics" },
          });
        if (output.rawfile !== undefined)
          pendingArtifacts.push({
            name: "out.raw",
            mediaType: "text/plain",
            text: output.rawfile,
            metadata: { role: "raw" },
          });
        if (output.executedDeck !== undefined)
          pendingArtifacts.push({
            name: "executed.cir",
            mediaType: "text/plain",
            text: output.executedDeck,
            metadata: { role: "executed" },
          });
        pendingArtifacts.push(
          {
            name: "result.json",
            mediaType: "application/json",
            text: () => JSON.stringify(output.result),
            metadata: { role: "result" },
          },
          ...(output.result.data?.analyses ?? []).map((analysis, index) => ({
            name: analysis.analysis + "-" + index + ".csv",
            mediaType: "text/csv",
            text: () => simulationAnalysisToCsv(analysis),
            metadata: { role: "table" as const, analysisIndex: index },
          })),
        );
        const makeCatalog = (refs: readonly ArtifactRef[]) =>
          resultCatalog(
            {
              ...run.view,
              artifacts: [...refs],
              state: output.cancelled ? "cancelled" : "finished",
            },
            collectionStatus,
            run.prepared.signalTargets,
            run.source,
          );
        const published = await this.files.publishEvidence(
          run.view.id,
          pendingArtifacts,
          (refs) => ({
            name: "evidence-manifest.json",
            mediaType: "application/json",
            text: JSON.stringify(
              {
                schemaVersion: 1,
                run: {
                  id: run.view.id,
                  preparedId: run.view.preparedId,
                  inputRevision: run.view.inputRevision,
                },
                prepared: {
                  digest: run.prepared.digest,
                  mode: run.prepared.mode,
                  environment: run.prepared.environment,
                  vectors: run.prepared.vectors,
                  signalNames: run.prepared.signalNames,
                  signalTargets: run.prepared.signalTargets,
                  outputs: run.prepared.outputs,
                  deviceOperatingPoints: run.prepared.deviceOperatingPoints,
                  measurements: run.prepared.measurements ?? [],
                },
                environment: output.result.metadata.environment,
                observations: recordObservations(
                  output.result,
                  specs,
                  diagnostics,
                ),
                artifacts: refs.map((ref) => ({ ...ref })),
                catalog: makeCatalog(refs),
              },
              null,
              2,
            ),
            metadata: { role: "manifest" },
          }),
          makeCatalog,
          run.view.artifacts,
        );
        if (epoch !== this.epoch) throw new Error("SESSION_CHANGED");
        run.view.artifacts = published;
        run.retryEvidence = undefined;
        resultMaterializationMs = performance.now() - materializationStarted;
        if (epoch === this.epoch)
          terminalState = output.cancelled ? "cancelled" : "finished";
      } catch (error) {
        if (executionWaitMs === 0)
          executionWaitMs = performance.now() - totalStarted;
        if (
          materializationStarted !== undefined &&
          resultMaterializationMs === 0
        )
          resultMaterializationMs = performance.now() - materializationStarted;
        if (epoch !== this.epoch) return;
        if (error instanceof ExecutionFailure) {
          if (error.readResult) {
            const readResult = error.readResult;
            run.retryResult = () =>
              this.execute(run, input, origins, timeoutMs, epoch, readResult);
          }
          terminalState =
            error.problem.code === "run-cancelled"
              ? "cancelled"
              : error.acceptedUnknown
                ? "lost"
                : "finished";
          run.view.error = error.problem;
        } else {
          terminalState = run.view.result ? "finished" : "lost";
          run.view.error = {
            code:
              error instanceof Error && error.name === "QuotaExceededError"
                ? "ARTIFACT_BROWSER_QUOTA"
                : error instanceof Error &&
                    error.message === "ARTIFACT_STORAGE_UPGRADE_BLOCKED"
                  ? "ARTIFACT_STORAGE_UPGRADE_BLOCKED"
                  : error instanceof Error &&
                      error.message === "ARTIFACT_CAPACITY"
                    ? "ARTIFACT_CAPACITY"
                    : error instanceof Error &&
                        error.message === "ARTIFACT_STORAGE_UNAVAILABLE"
                      ? "ARTIFACT_STORAGE_UNAVAILABLE"
                      : "INTERNAL_ERROR",
            message: `${error instanceof ArtifactCapacityError ? error.detail + " " : error instanceof Error && error.name === "QuotaExceededError" ? "The browser origin's actual storage quota rejected the write. " : error instanceof Error && error.message === "ARTIFACT_STORAGE_UPGRADE_BLOCKED" ? "An older Editor window is blocking the evidence database upgrade; update or close that window. " : ""}Run evidence could not be fully saved. Existing files remain available; export this run to retry saving retained results without executing again.`,
            stage: "export",
            recovery: "retry-after",
            correlationId: crypto.randomUUID(),
          };
        }
      }
      // A refused/lost execution still needs its captured input evidence. Retrying
      // this publication must never call the executor again.
      if (!run.view.result && run.inputArtifacts) {
        const saveInput = async () => {
          await this.publishArtifacts(
            epoch,
            run.inputArtifacts ?? [],
            run.view.artifacts,
          );
          delete run.inputArtifacts;
        };
        try {
          await saveInput();
        } catch {
          recordEvidenceProblem(run.view, {
            code: EVIDENCE_STORAGE_DIAGNOSTIC,
            message:
              "Captured input evidence could not be saved. Retry saving this Run; execution will not be repeated.",
            stage: "export",
            recovery: "retry-after",
          });
          run.retryEvidence = async () => {
            await saveInput();
            const recovered = withoutEvidenceProblem(run.view.error);
            const catalog = resultCatalog(
              { ...run.view, error: recovered },
              "partial",
              run.prepared.signalTargets,
              run.source,
            );
            if (!(await this.files.saveCatalog(catalog)))
              throw new Error("ARTIFACT_STORAGE_UNAVAILABLE");
            run.view.catalog = catalog;
            if (recovered) run.view.error = recovered;
            else delete run.view.error;
            run.retryEvidence = undefined;
          };
        }
      }
      run.view.catalog = resultCatalog(
        { ...run.view, state: terminalState },
        run.view.result ? collectionStatus : "partial",
        run.prepared.signalTargets,
        run.source,
      );
      const catalogSaveStarted = performance.now();
      if (
        !run.retryEvidence &&
        !(await this.files.saveCatalog(run.view.catalog))
      ) {
        recordEvidenceProblem(run.view, {
          code: "RUN_CATALOG_STORAGE_UNAVAILABLE",
          message:
            "Files were collected, but the durable run directory could not be saved. Keep this run ID and download its evidence before closing the host.",
          stage: "export",
          recovery: "retry-after",
        });
        run.retryEvidence = async () => {
          const catalog = run.view.catalog!;
          const { error, ...saved } = catalog;
          const recovered = withoutEvidenceProblem(error);
          const recoveredCatalog = {
            ...saved,
            ...(recovered ? { error: recovered } : {}),
          };
          if (!(await this.files.saveCatalog(recoveredCatalog)))
            throw new Error("ARTIFACT_STORAGE_UNAVAILABLE");
          run.view.catalog = recoveredCatalog;
          if (recovered) run.view.error = recovered;
          else delete run.view.error;
          if (!run.retainResultData) run.view = releaseRunData(run.view);
          run.retryEvidence = undefined;
        };
      }
      const catalogSaveMs = performance.now() - catalogSaveStarted;
      run.view.details = {
        operation: "catalog",
        runId: run.view.id,
        timing: {
          executionWaitMs,
          resultMaterializationMs,
          catalogSaveMs,
          totalMs: performance.now() - totalStarted,
          ...(managedTiming?.managed.queueMs === undefined
            ? {}
            : { serverQueueMs: managedTiming.managed.queueMs }),
          ...(managedTiming?.managed.executionMs === undefined
            ? {}
            : { serverExecutionMs: managedTiming.managed.executionMs }),
          ...(managedTiming?.managed.runTotalMs === undefined
            ? {}
            : { serverRunTotalMs: managedTiming.managed.runTotalMs }),
          ...(managedTiming
            ? {
                serverInputReadMs: managedTiming.managed.inputReadMs,
                serverUpstreamMs: managedTiming.managed.upstreamMs,
                serverResultCommitMs: managedTiming.managed.resultCommitMs,
                resultFetchMs: managedTiming.managed.resultFetchMs,
                clientWaitMs: managedTiming.managed.clientWaitMs,
                pollCount: managedTiming.managed.pollCount,
                pollSleepMs: managedTiming.managed.pollSleepMs,
              }
            : {}),
        },
      };
      if (epoch !== this.epoch) return;
      run.view.state = terminalState;
      // Do not retain full numeric arrays in memory after complete artifact
      // publication. On publication failure, preserve any otherwise unsaved data.
      if (!run.view.error && !run.retainResultData) {
        run.view = releaseRunData(run.view);
        run.retryEvidence = undefined;
      }
    } finally {
      await releaseEvidence?.();
    }
  }
  private async publishArtifacts(
    epoch: number,
    artifacts: readonly {
      name: string;
      mediaType: string;
      text: string;
      metadata: Pick<ArtifactRef, "role" | "sourcePath" | "analysisIndex">;
    }[],
    retained: ArtifactRef[] = [],
  ): Promise<ArtifactRef[]> {
    if (epoch !== this.epoch)
      throw new ExecutionFailure({
        code: "SESSION_CHANGED",
        message: "The session ended before publication",
        stage: "export",
        recovery: "reauthorize",
      });
    const existing = artifacts.map((item) =>
      retained.find(
        (ref) => ref.name === item.name && ref.role === item.metadata.role,
      ),
    );
    const missing = artifacts.filter((_, index) => !existing[index]);
    const created = await this.files.putMany(missing);
    if (epoch !== this.epoch)
      throw new ExecutionFailure({
        code: "SESSION_CHANGED",
        message: "The session ended before publication",
        stage: "export",
        recovery: "reauthorize",
      });
    let createdIndex = 0;
    return artifacts.map((_, index) => {
      const ref = existing[index] ?? created[createdIndex++];
      if (!ref) throw new Error("ARTIFACT_STORAGE_UNAVAILABLE");
      if (!retained.some((item) => item.id === ref.id)) retained.push(ref);
      return ref;
    });
  }
}
