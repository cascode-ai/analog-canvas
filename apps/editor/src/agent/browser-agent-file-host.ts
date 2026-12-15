import { independentBranch, loadBranch } from "../gallery-lineage";
import { omittedGlyphsRefusal } from "@icm/exporters";
import {
  AGENT_API_VERSION,
  AGENT_FILE_CANDIDATE_TTL_MS,
  AGENT_FILE_RESOURCE_MAX_BYTES,
  AGENT_IMPORT_COVERAGE_LOCATION_LIMIT,
  base64DecodeBytes,
  base64EncodeBytes,
  localSourceIdentity,
  cellRevisionsDigest,
  matchesAgentReviewTarget,
  type AgentImportCoverage,
  type AgentFileCandidateSummary,
  type AgentFileResourceRequest,
  type AgentFileResourceResponse,
  type AgentLocalModelTypes,
  type AgentLocalProjectReceipt,
  type AgentLocalSource,
  type AgentReviewReceipt,
} from "@icm/agent-adapter";
import {
  SimulationFiles,
  type ArtifactPublisher,
} from "@icm/simulation-service/files";
import type {
  ProjectTransaction,
  ProjectTransactionResult,
} from "@icm/edit-engine";
import { planProjectCellBodyImport } from "@icm/edit-engine";
import { createSimulationProjectFileHost } from "../features/simulation/project-file-host";
import {
  createBrowserFormalExportSource,
  type FormalExportSource,
  type RasterExport,
} from "@icm/exporters";
import { parseProject, serializeProject } from "@icm/project-protocol";
import type { CircuitProject, SchematicDocument } from "@icm/model";
import type { RnlAppearance } from "@icm/rnl";
import {
  importNetlistSources,
  ledgerCoverage,
} from "../features/netlist-export/netlist-source-import";
import { withImportedInstanceDisplays } from "../features/instance-display/imported-instance-displays";
import type { SymbolResolver } from "@icm/symbols";
import { prepareDocumentFormulaArtifacts } from "../features/text-editing/formula-artifacts";
import { importChunk } from "../components/chunk-import";
import { simulationFileEngine } from "../features/simulation/file-engine";
import { createBrowserSimulationArtifactStore } from "../features/simulation/browser-simulation-artifact-store";

type StoredCandidate = {
  project: CircuitProject;
  summary: AgentFileCandidateSummary;
  rnlAppearance?: RnlAppearance;
  /** The device types the local circuit was staged with. */
  modelTypes?: AgentLocalModelTypes;
};

export type OpenLocalProject = (request: {
  sourceVersion: string;
  background: boolean;
  rnlAppearance: RnlAppearance;
  taskRef?: string;
  /** Device types the Agent gave: a copy imported under others is another
   * delivery (`matchesLocalDelivery`). */
  modelTypes?: AgentLocalModelTypes;
  candidate?: { project: CircuitProject; source: AgentLocalSource };
}) => Promise<AgentLocalProjectReceipt | "blocked" | null>;

export type AgentReviewWorkspace = Pick<
  AgentReviewReceipt,
  "workspaceId" | "workspaceGeneration" | "sourceVersion"
>;

/**
 * Formal figures drawn without a page (local mode, #1498): the source
 * measured and the PNG drawn by resvg, as the browser measures and draws
 * them. The PDF writer emits the same scene as paths and text.
 */
export interface HeadlessFigureExports {
  source: typeof createBrowserFormalExportSource;
  png(
    ...args: Parameters<typeof createBrowserFormalExportSource>
  ): Promise<RasterExport>;
  pdf(
    source: FormalExportSource,
  ): Promise<import("@icm/exporters/browser-pdf").VectorPdfExport>;
  /** The SVG with its text faces embedded (#2427). */
  svg(svg: string): Promise<string>;
}

export interface BrowserAgentFileHostOptions {
  /** Draw SVG and PNG files without a browser page. */
  headlessFigures?: HeadlessFigureExports;
  openLocalProject?: OpenLocalProject;
  getReviewWorkspace?: () => AgentReviewWorkspace | undefined;
  getActiveDocumentId?: () => string;
  commitProjectStructure?: (
    project: CircuitProject,
    activeDocumentId: string,
  ) => void;
  loadProjectCode?: () => Promise<
    typeof import("../features/project-code/project-code")
  >;
  fetch?: typeof fetch;
  browserExecution?: boolean;
  getProjectSessionId: () => string;
  getProject: () => CircuitProject;
  getDocument: (documentId: string) => SchematicDocument | null;
  getResolver: () => SymbolResolver;
  onApprovalRequested: (candidate: AgentFileCandidateSummary) => void;
  openProjectInNewTab?: (
    project: CircuitProject,
    background?: boolean,
  ) => Promise<boolean>;
  /** What keeps the editor from opening another Project now, or null. */
  describeOpenBlocker?: () => string | null;
  dispatchProjectTransaction?: (
    request: ProjectTransaction,
  ) => ProjectTransactionResult;
}

/**
 * Browser-only endpoint for named File Resource requests. It owns short-lived
 * candidate bytes and parsed projects. Simulation downloads register immutable
 * byte replicas with the existing authorized relay storage.
 * A staged candidate has no authority to replace the live project by itself.
 */
export class BrowserAgentFileHost {
  get workspaceId(): string | undefined {
    return this.options.getReviewWorkspace?.()?.workspaceId;
  }

  readonly simulationFiles: SimulationFiles;
  private readonly candidates = new Map<string, StoredCandidate>();
  private readonly boundProjectSessionId: string;
  private readonly reviewGeneration = crypto.randomUUID();
  setArtifactPublisher(
    publisher: ArtifactPublisher,
    options?: { leasedDownloads?: boolean },
  ) {
    this.simulationFiles.setArtifactPublisher(publisher, options);
  }

  constructor(private readonly options: BrowserAgentFileHostOptions) {
    this.boundProjectSessionId = options.getProjectSessionId();
    this.simulationFiles = new SimulationFiles(
      Date.now,
      options.dispatchProjectTransaction
        ? createSimulationProjectFileHost({
            getProject: options.getProject,
            getProjectSessionId: options.getProjectSessionId,
            dispatch: options.dispatchProjectTransaction,
            actor: { kind: "agent", id: "simulation-file-resource" },
          })
        : undefined,
      simulationFileEngine(options),
      createBrowserSimulationArtifactStore(options.getProject().id, undefined, {
        retainSession: true,
      }),
    );
  }

  async handle(
    request: AgentFileResourceRequest,
  ): Promise<AgentFileResourceResponse> {
    if (this.options.getProjectSessionId() !== this.boundProjectSessionId) {
      return this.error(
        request,
        "PROJECT_REPLACED",
        "The Agent session is bound to a Project that has been replaced",
      );
    }
    this.removeExpired();
    switch (request.operation) {
      case "simulation-input":
        return {
          apiVersion: AGENT_API_VERSION,
          requestId: request.requestId,
          operation: request.operation,
          ok: true,
          result: await this.simulationFiles.handle(request.input),
        };
      case "download":
        return this.download(request);
      case "review":
        return this.reviewDelivery(request);
      case "stage":
        return this.stage(request);
      case "locate-local": {
        if (!this.options.openLocalProject)
          return this.error(
            request,
            "FILE_OPEN_UNAVAILABLE",
            "Local delivery needs a Canvas Web editor",
          );
        const delivery = await this.options.openLocalProject({
          sourceVersion: request.sourceVersion,
          background: request.background ?? false,
          rnlAppearance: request.rnlAppearance ?? "canvas",
          ...(request.taskRef ? { taskRef: request.taskRef } : {}),
          ...(request.modelTypes ? { modelTypes: request.modelTypes } : {}),
        });
        if (delivery === "blocked") return this.openBlocked(request);
        return {
          apiVersion: AGENT_API_VERSION,
          requestId: request.requestId,
          operation: "locate-local",
          ok: true,
          delivery,
        };
      }
      case "import-cell":
        return this.importCell(request);
      case "inspect": {
        const candidate = this.candidates.get(request.candidateId);
        const document = request.documentId
          ? candidate?.project.documents.find(
              (d) => d.id === request.documentId,
            )
          : undefined;
        if (candidate && request.documentId && !document)
          return this.error(
            request,
            "DOCUMENT_NOT_FOUND",
            "Cell is not present in this staged candidate",
          );
        return candidate
          ? {
              apiVersion: AGENT_API_VERSION,
              requestId: request.requestId,
              operation: "inspect",
              ok: true,
              candidate: candidate.summary,
              ...(document ? { documentCode: JSON.stringify(document) } : {}),
            }
          : this.error(
              request,
              "FILE_CANDIDATE_NOT_FOUND",
              "Candidate is unavailable or expired",
            );
      }
      case "discard": {
        const existed = this.candidates.delete(request.candidateId);
        return existed
          ? {
              apiVersion: AGENT_API_VERSION,
              requestId: request.requestId,
              operation: "discard",
              ok: true,
              discarded: true,
            }
          : this.error(
              request,
              "FILE_CANDIDATE_NOT_FOUND",
              "Candidate is unavailable or expired",
            );
      }
      case "request-approval": {
        const candidate = this.candidates.get(request.candidateId);
        if (!candidate)
          return this.error(
            request,
            "FILE_CANDIDATE_NOT_FOUND",
            "Candidate is unavailable or expired",
          );
        this.options.onApprovalRequested(candidate.summary);
        return {
          apiVersion: AGENT_API_VERSION,
          requestId: request.requestId,
          operation: "request-approval",
          ok: true,
          candidate: candidate.summary,
          approval: "pending-human",
        };
      }
      case "open": {
        const candidate = this.candidates.get(request.candidateId);
        if (!candidate)
          return this.error(
            request,
            "FILE_CANDIDATE_NOT_FOUND",
            "Candidate is unavailable or expired",
          );
        if (candidate.summary.source) {
          if (!this.options.openLocalProject)
            return this.error(
              request,
              "FILE_OPEN_UNAVAILABLE",
              "Local delivery needs a Canvas Web editor",
            );
          const { source } = candidate.summary;
          const delivery = await this.options.openLocalProject({
            sourceVersion: source.version,
            background: request.background ?? false,
            rnlAppearance: candidate.rnlAppearance ?? "canvas",
            ...(request.taskRef ? { taskRef: request.taskRef } : {}),
            ...(candidate.modelTypes
              ? { modelTypes: candidate.modelTypes }
              : {}),
            candidate: { project: candidate.project, source },
          });
          if (delivery === "blocked") return this.openBlocked(request);
          if (!delivery)
            return this.error(
              request,
              "FILE_LOAD_UNCONFIRMED",
              "The editor could not confirm the imported Project tab",
            );
          this.candidates.delete(request.candidateId);
          return {
            apiVersion: AGENT_API_VERSION,
            requestId: request.requestId,
            operation: "open",
            ok: true,
            delivery,
          };
        }
        if (!this.options.openProjectInNewTab)
          return this.error(
            request,
            "FILE_OPEN_UNAVAILABLE",
            "Opening a new Project tab is unavailable in this editor",
          );
        const branch = request.galleryBranch;
        const opening = branch
          ? await loadBranch(
              branch.entryId,
              branch.revisionId,
              this.options.fetch,
            ).catch(() => independentBranch(candidate.project))
          : candidate.project;
        if (
          !(await this.options.openProjectInNewTab(opening, request.background))
        )
          return this.openBlocked(request);
        this.candidates.delete(request.candidateId);
        return {
          apiVersion: AGENT_API_VERSION,
          requestId: request.requestId,
          operation: "open",
          ok: true,
        };
      }
    }
  }

  private openBlocked(
    request: AgentFileResourceRequest,
  ): AgentFileResourceResponse {
    return this.error(
      request,
      "FILE_OPEN_BLOCKED",
      `Can't open the imported Project yet: ${this.options.describeOpenBlocker?.() ?? "another Project operation is running"}`,
    );
  }

  /** Called only by a visible browser confirmation. */
  consumeApproved(candidateId: string): CircuitProject | null {
    this.removeExpired();
    const candidate = this.candidates.get(candidateId);
    if (!candidate) return null;
    this.candidates.delete(candidateId);
    return candidate.project;
  }

  discard(candidateId: string): void {
    this.candidates.delete(candidateId);
  }

  clear(): void {
    this.simulationFiles.clear();
    this.candidates.clear();
  }

  private async importCell(
    request: Extract<AgentFileResourceRequest, { operation: "import-cell" }>,
  ): Promise<AgentFileResourceResponse> {
    if (!this.options.commitProjectStructure)
      return this.error(
        request,
        "FILE_IMPORT_UNAVAILABLE",
        "This Editor cannot commit a staged Cell",
      );
    let code: typeof import("../features/project-code/project-code");
    try {
      code = await importChunk(
        "Project Code",
        this.options.loadProjectCode ??
          (() => import("../features/project-code/project-code")),
      );
    } catch {
      return this.error(
        request,
        "PROJECT_FEATURE_LOAD_FAILED",
        "Project Code could not load; no edit was attempted. Check connectivity and save before refreshing the Editor.",
      );
    }
    // The lazy import may yield while the human replaces/edits the Project.
    if (this.options.getProjectSessionId() !== this.boundProjectSessionId)
      return this.error(
        request,
        "PROJECT_REPLACED",
        "The bound Project was replaced before Cell import",
      );
    this.removeExpired();
    const candidate = this.candidates.get(request.candidateId);
    if (!candidate)
      return this.error(
        request,
        "FILE_CANDIDATE_NOT_FOUND",
        "Candidate is unavailable or expired",
      );
    const current = this.options.getProject();
    if (current.structureRevision !== request.expectedStructureRevision)
      return this.error(
        request,
        "STALE_STRUCTURE_REVISION",
        "Project changed; inspect the target and submit a new request",
      );
    const target = current.documents.find(
      (d) => d.id === request.targetDocumentId,
    );
    if (!target)
      return this.error(
        request,
        "DOCUMENT_NOT_FOUND",
        "Target Cell is not present in this Project",
      );
    if (target.revision !== request.expectedRevision)
      return this.error(
        request,
        "STALE_REVISION",
        "Target Cell changed; inspect it and submit a new request",
      );
    try {
      const composed = planProjectCellBodyImport(
        current,
        candidate.project,
        request.sourceDocumentId,
        request.targetDocumentId,
        request.mode,
        request.candidateId,
      );
      const active =
        this.options.getActiveDocumentId?.() ?? current.topDocumentId;
      const planned = code.planProjectCodeCommit(
        current,
        code.formatProjectCode(composed.project),
        active,
      );
      if (!planned.ok)
        return this.error(request, "CELL_IMPORT_INVALID", planned.message);
      this.options.commitProjectStructure(
        planned.project,
        planned.activeDocumentId,
      );
      this.candidates.delete(request.candidateId);
      return {
        apiVersion: AGENT_API_VERSION,
        requestId: request.requestId,
        operation: "import-cell",
        ok: true,
        targetDocumentId: request.targetDocumentId,
        importedDocumentIds: composed.importedDocumentIds,
        structureRevision: planned.project.structureRevision,
        revision: planned.project.documents.find(
          (d) => d.id === request.targetDocumentId,
        )!.revision,
      };
    } catch (error) {
      return this.error(
        request,
        "CELL_IMPORT_REJECTED",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async reviewDelivery(
    request: Extract<AgentFileResourceRequest, { operation: "review" }>,
  ): Promise<AgentFileResourceResponse> {
    // One snapshot answers both what is drawn and how it compares.
    const project = this.options.getProject();
    const resolver = this.options.getResolver();
    const workspace = this.options.getReviewWorkspace?.();
    const workspaceId = workspace?.workspaceId;
    if (request.includeTarget && !project.source.entry)
      return this.error(
        request,
        "REVIEW_SOURCE_UNAVAILABLE",
        "No imported reference. Use verify for current diagnostics or supply expectedNetlist for a structural comparison.",
      );
    if (!workspaceId || !project.source.entry)
      return this.error(
        request,
        "REVIEW_WORKSPACE_REQUIRED",
        "Open a Project imported from a netlist in a Canvas Web tab",
      );
    const { embeddedReviewBundle } = await import("./embedded-review-source");
    const { compareReviewSource, incompleteCells } =
      await import("./review-source-comparison");
    const source = await embeddedReviewBundle(project.source);
    if (!source)
      return this.error(
        request,
        "REVIEW_SOURCE_UNAVAILABLE",
        "The Project's netlist and its dependencies could not be verified",
      );
    const top = project.documents.find((d) => d.id === project.topDocumentId);
    if (!top)
      return this.error(
        request,
        "REVIEW_TARGET_CHANGED",
        "The reviewed top Cell is unavailable.",
      );
    const target = request.includeTarget
      ? {
          ...workspace,
          projectId: project.id,
          structureRevision: project.structureRevision,
          documentId: top.id,
          revision: top.revision,
          cellRevisionsDigest: cellRevisionsDigest(project),
        }
      : undefined;
    const comparison = await compareReviewSource(
      project,
      source,
      request.includeTarget,
    );
    if (
      project !== this.options.getProject() ||
      this.options.getProjectSessionId() !== this.boundProjectSessionId ||
      workspace.workspaceGeneration !==
        this.options.getReviewWorkspace?.()?.workspaceGeneration
    )
      return this.error(
        request,
        "REVIEW_TARGET_CHANGED",
        "The working copy changed during comparison. Review the current Project.",
      );
    return {
      apiVersion: AGENT_API_VERSION,
      requestId: request.requestId,
      operation: "review",
      ok: true,
      delivery: {
        workspaceId,
        ...(target ? { target } : {}),
        source: { entryPath: source.entryPath, version: source.version },
        incompleteCells: incompleteCells(project, resolver),
      },
      comparison,
    };
  }

  private async download(
    request: Extract<AgentFileResourceRequest, { operation: "download" }>,
  ): Promise<AgentFileResourceResponse> {
    try {
      if (request.artifact === "simulation-plot") {
        return this.error(
          request,
          "SIMULATION_PLOT_RETIRED",
          "Built-in simulation plots are retired. Read raw/CSV artifacts through simulation_files and plot externally.",
        );
      }
      const project = this.options.getProject();
      if (request.artifact === "project") {
        const bytes = new TextEncoder().encode(serializeProject(project));
        return this.artifactResponse(
          request,
          "project.icproj.json",
          "application/json",
          bytes,
        );
      }
      const document = request.documentId
        ? this.options.getDocument(request.documentId)
        : null;
      if (!document)
        return this.error(
          request,
          request.expected ? "REVIEW_TARGET_CHANGED" : "DOCUMENT_NOT_FOUND",
          "Document is not present in this Project",
        );
      if (
        request.artifact === "eda-source" ||
        request.artifact === "eda-source-v3"
      ) {
        const { exportEdaSourceFile, describeEdaSourceRefusal } =
          await importChunk(
            "eda-source export",
            () => import("@icm/project-protocol/eda-source"),
          );
        const exported = exportEdaSourceFile(
          project,
          document.id,
          request.artifact,
        );
        // A Cell the format cannot carry gets no file, only its reasons.
        if (exported.status === "blocked")
          return this.error(
            request,
            "EDA_SOURCE_UNSUPPORTED",
            describeEdaSourceRefusal(exported.diagnostics),
          );
        return this.artifactResponse(
          request,
          exported.file.name,
          exported.file.mediaType,
          new TextEncoder().encode(exported.file.text),
        );
      }
      const wantsReview =
        request.includeReview || request.expected || request.bounds;
      const workspace = wantsReview
        ? this.options.getReviewWorkspace?.()
        : undefined;
      const review: AgentReviewReceipt | undefined = wantsReview
        ? {
            ...workspace,
            workspaceGeneration:
              workspace?.workspaceGeneration ?? this.reviewGeneration,
            projectId: project.id,
            structureRevision: project.structureRevision,
            documentId: document.id,
            revision: document.revision,
            ...(request.includeCellRevisions ||
            request.expected?.cellRevisionsDigest
              ? { cellRevisionsDigest: cellRevisionsDigest(project) }
              : {}),
            sourceStatus: document.sourceStatus,
            unplacedInstances: document.instances.filter(
              (item) => !item.placement,
            ).length,
            ...(request.bounds ? { bounds: request.bounds } : {}),
          }
        : undefined;
      if (
        request.expected &&
        (!review || !matchesAgentReviewTarget(review, request.expected))
      )
        return this.error(
          request,
          "REVIEW_TARGET_CHANGED",
          "The Canvas no longer shows the requested revision. Read the live Project before taking a new image.",
        );
      const headless = this.options.headlessFigures;
      const resolver = this.options.getResolver();
      const options = {
        title: project.name,
        ...(request.bounds ? { bounds: request.bounds } : {}),
      };
      const prepare = async <T>(render: () => Promise<T>): Promise<T> => {
        const prepared = await prepareDocumentFormulaArtifacts(document);
        try {
          return await render();
        } finally {
          prepared.release();
        }
      };
      const prepareSource = () =>
        prepare(() =>
          (headless?.source ?? createBrowserFormalExportSource)(
            document,
            resolver,
            options,
          ),
        );
      let artifact: {
        name: string;
        mediaType: string;
        bytes: Uint8Array;
        notice?: string;
      };
      if (request.artifact === "svg") {
        const source = await prepareSource();
        const svg = headless
          ? await headless.svg(source.svg)
          : await (
              await importChunk(
                "SVG export",
                () => import("@icm/exporters/browser-svg-fonts"),
              )
            ).embedFormalSvgFontsInBrowser(source.svg);
        artifact = {
          name: "schematic.svg",
          mediaType: "image/svg+xml",
          bytes: new TextEncoder().encode(svg),
        };
      } else if (request.artifact === "png") {
        const png = headless
          ? await prepare(() => headless.png(document, resolver, options))
          : await (
              await importChunk(
                "PNG export",
                () => import("@icm/exporters/browser-raster"),
              )
            ).rasterizeFormalSvgInBrowser(await prepareSource(), undefined, {
              fitToLimits: true,
            });
        artifact = {
          name: "schematic.png",
          mediaType: png.mediaType,
          bytes: png.bytes,
          ...(png.reduced && request.includeWarnings
            ? { notice: `PNG scaled to fit at ${png.width} × ${png.height} px` }
            : {}),
        };
      } else {
        const source = await prepareSource();
        const pdf = headless
          ? await headless.pdf(source)
          : await (
              await importChunk(
                "PDF export",
                () => import("@icm/exporters/browser-pdf"),
              )
            ).vectorizeFormalSvgInBrowser(source);
        // A client released before `warnings` refuses a response field it
        // does not know: one that has not asked for them gets the
        // characters named in a refusal instead (#2179).
        if (pdf.notice && !request.includeWarnings)
          return this.error(
            request,
            "PDF_CHARACTERS_LEFT_OUT",
            omittedGlyphsRefusal(pdf.omitted),
          );
        artifact = {
          name: "schematic.pdf",
          mediaType: "application/pdf",
          bytes: pdf.bytes,
          ...(pdf.notice ? { notice: pdf.notice } : {}),
        };
      }
      const response = await this.artifactResponse(
        request,
        artifact.name,
        artifact.mediaType,
        artifact.bytes,
        review,
        artifact.notice,
      );
      if (
        review &&
        (this.options.getProjectSessionId() !== this.boundProjectSessionId ||
          this.options.getProject() !== project ||
          this.options.getReviewWorkspace?.()?.workspaceGeneration !==
            workspace?.workspaceGeneration)
      )
        return this.error(
          request,
          "REVIEW_TARGET_CHANGED",
          "The live Canvas changed while exporting. Read its current revision before retrying.",
        );
      return response;
    } catch (error) {
      return this.error(
        request,
        "FILE_EXPORT_FAILED",
        error instanceof Error ? error.message : "Formal export failed",
      );
    }
  }

  private async stage(
    request: Extract<AgentFileResourceRequest, { operation: "stage" }>,
  ): Promise<AgentFileResourceResponse> {
    const decoded = await this.decodeFiles(request);
    if (!decoded.ok) return this.error(request, decoded.code, decoded.message);
    if (request.entryPath && !isVirtualSourcePath(request.entryPath)) {
      return this.error(
        request,
        "FILE_CONTENT_INVALID",
        "entryPath is not a safe virtual source path",
      );
    }
    try {
      let project: CircuitProject | null = null;
      let diagnostics: AgentFileCandidateSummary["diagnostics"] = [];
      let local: { source: AgentLocalSource; importMs: number } | undefined;
      let importCoverage: AgentImportCoverage | undefined;
      if (request.kind === "local-circuit") {
        const entryPath = request.entryPath;
        if (!entryPath)
          return this.error(
            request,
            "FILE_CONTENT_INVALID",
            "Local delivery requires entryPath",
          );
        const inputs = decoded.files.map(({ name, bytes }, index) => ({
          path: name,
          bytes,
          sha256: request.files[index]!.sha256,
        }));
        const start = performance.now();
        const { importLocalCircuit, LocalCircuitImportError } =
          await import("./import-local-circuit");
        const imported = await importLocalCircuit(inputs, entryPath, {
          ...(request.rnlAppearance
            ? { appearance: request.rnlAppearance }
            : {}),
          ...(request.modelTypes ? { modelTypes: request.modelTypes } : {}),
        }).catch((error: unknown) => {
          if (error instanceof LocalCircuitImportError) return error;
          throw error;
        });
        if (request.includeImportCoverage && imported.ledger)
          importCoverage = ledgerCoverage(
            imported.ledger,
            AGENT_IMPORT_COVERAGE_LOCATION_LIMIT,
          );
        if (imported instanceof LocalCircuitImportError)
          return this.error(
            request,
            "FILE_IMPORT_FAILED",
            imported.message,
            importCoverage,
          );
        project = imported.project;
        diagnostics = imported.diagnostics;
        const identityFiles =
          imported.format === "project"
            ? request.files
            : project.source.files.flatMap(({ path, hash }) =>
                hash.startsWith("sha256:")
                  ? [{ name: path, sha256: hash.slice(7) }]
                  : [],
              );
        local = {
          importMs: performance.now() - start,
          source: {
            version: await sha256(
              new TextEncoder().encode(
                localSourceIdentity(entryPath, identityFiles),
              ),
            ),
            entryPath,
            files: request.files.map(({ name, sha256, byteLength }) => ({
              path: name,
              sha256,
              byteLength,
            })),
            format: imported.format,
            drawing: imported.drawing,
            electrical: imported.electrical,
            diagnostics,
          },
        };
      } else if (request.kind === "project") {
        if (decoded.files.length !== 1)
          return this.error(
            request,
            "FILE_CONTENT_INVALID",
            "Project stage accepts exactly one .icproj.json file",
          );
        project = parseProject(
          new TextDecoder().decode(decoded.files[0]!.bytes),
        );
      } else {
        const entries = decoded.files.filter((file) =>
          /\.(?:cir|sp|spi)$/iu.test(file.name),
        );
        const entryPath =
          request.entryPath ?? (entries.length === 1 ? entries[0]!.name : null);
        if (!entryPath)
          return this.error(
            request,
            "FILE_CONTENT_INVALID",
            "Structural SPICE requires entryPath or exactly one .cir/.sp/.spi source",
          );
        const inputs = decoded.files.map((file) => ({
          path: file.name,
          bytes: file.bytes,
        }));
        const result = await importNetlistSources(inputs, entryPath, {
          namingProfile: request.namingProfile ?? "native",
        });
        diagnostics = result.diagnostics.flatMap((item) =>
          item.severity === "warning" || item.severity === "error"
            ? [{ severity: item.severity, message: item.message }]
            : [],
        );
        if (result.status !== "imported") {
          return this.error(
            request,
            "FILE_IMPORT_FAILED",
            diagnostics[0]?.message ?? "Structural SPICE import failed",
          );
        }
        project = withImportedInstanceDisplays(result.project);
      }
      const candidateId = `candidate-${crypto.randomUUID()}`;
      const expiresAt = new Date(
        Date.now() + AGENT_FILE_CANDIDATE_TTL_MS,
      ).toISOString();
      const summary: AgentFileCandidateSummary = {
        candidateId,
        kind: request.kind,
        expiresAt,
        projectName: project.name,
        documentCount: project.documents.length,
        instanceCount: project.documents.reduce(
          (total, document) => total + document.instances.length,
          0,
        ),
        documents: project.documents.map((d) => ({
          id: d.id,
          name: d.name,
          instanceCount: d.instances.length,
          terminalNames: d.netlist?.terminals.map((t) => t.name) ?? [],
        })),
        diagnostics,
        ...local,
      };
      this.candidates.set(candidateId, {
        project,
        summary,
        ...(local?.source.format === "rnl"
          ? { rnlAppearance: request.rnlAppearance ?? "canvas" }
          : {}),
        ...(local && request.kind === "local-circuit" && request.modelTypes
          ? { modelTypes: request.modelTypes }
          : {}),
      });
      return {
        apiVersion: AGENT_API_VERSION,
        requestId: request.requestId,
        operation: "stage",
        ok: true,
        candidate: summary,
        ...(importCoverage ? { importCoverage } : {}),
      };
    } catch (error) {
      return this.error(
        request,
        request.kind === "local-circuit"
          ? "FILE_IMPORT_FAILED"
          : "FILE_CONTENT_INVALID",
        error instanceof Error ? error.message : "File content is invalid",
      );
    }
  }

  private async decodeFiles(
    request: Pick<
      Extract<AgentFileResourceRequest, { operation: "stage" }>,
      "files"
    >,
  ): Promise<
    | { ok: true; files: { name: string; bytes: Uint8Array }[] }
    | { ok: false; code: string; message: string }
  > {
    let total = 0;
    const files: { name: string; bytes: Uint8Array }[] = [];
    const names = new Set<string>();
    for (const file of request.files) {
      if (!isVirtualSourcePath(file.name)) {
        return {
          ok: false,
          code: "FILE_CONTENT_INVALID",
          message: `File name is not a safe virtual source path: ${file.name}`,
        };
      }
      if (names.has(file.name)) {
        return {
          ok: false,
          code: "FILE_CONTENT_INVALID",
          message: `Duplicate virtual source path: ${file.name}`,
        };
      }
      names.add(file.name);
      const bytes = base64DecodeBytes(file.data);
      if (!bytes || bytes.byteLength !== file.byteLength)
        return {
          ok: false,
          code: "FILE_CONTENT_INVALID",
          message: `Invalid base64 or byteLength for ${file.name}`,
        };
      total += bytes.byteLength;
      if (total > AGENT_FILE_RESOURCE_MAX_BYTES)
        return {
          ok: false,
          code: "FILE_TOO_LARGE",
          message: "Combined staged files exceed the File Resource limit",
        };
      if ((await sha256(bytes)) !== file.sha256)
        return {
          ok: false,
          code: "FILE_INTEGRITY_MISMATCH",
          message: `sha256 mismatch for ${file.name}`,
        };
      files.push({ name: file.name, bytes });
    }
    return { ok: true, files };
  }

  private async artifactResponse(
    request: Extract<AgentFileResourceRequest, { operation: "download" }>,
    name: string,
    mediaType: string,
    bytes: Uint8Array,
    review?: AgentReviewReceipt,
    notice?: string,
  ): Promise<AgentFileResourceResponse> {
    if (bytes.byteLength > AGENT_FILE_RESOURCE_MAX_BYTES)
      return this.error(
        request,
        "FILE_TOO_LARGE",
        mediaType === "image/png"
          ? `PNG exceeds the ${AGENT_FILE_RESOURCE_MAX_BYTES / 1_000_000} MB File Resource limit. Export SVG or pass smaller bounds.`
          : "Formal artifact exceeds the File Resource limit",
      );
    return {
      apiVersion: AGENT_API_VERSION,
      requestId: request.requestId,
      operation: "download",
      ok: true,
      ...(review ? { review } : {}),
      ...(notice ? { warnings: [notice] } : {}),
      artifact: await fileArtifact(name, mediaType, bytes),
    };
  }

  private error(
    request: AgentFileResourceRequest,
    code: string,
    message: string,
    importCoverage?: AgentImportCoverage,
  ): AgentFileResourceResponse {
    return {
      apiVersion: AGENT_API_VERSION,
      requestId: request.requestId,
      operation: request.operation,
      ok: false,
      error: { code, message },
      ...(importCoverage ? { importCoverage } : {}),
    };
  }

  private removeExpired(): void {
    const now = Date.now();
    for (const [id, candidate] of this.candidates) {
      if (Date.parse(candidate.summary.expiresAt) <= now)
        this.candidates.delete(id);
    }
  }
}

function isVirtualSourcePath(value: string): boolean {
  if (
    value.startsWith("/") ||
    value.includes("\\") ||
    /^[a-z][a-z0-9+.-]*:/iu.test(value)
  )
    return false;
  return value
    .split("/")
    .every(
      (segment) => segment.length > 0 && segment !== "." && segment !== "..",
    );
}

async function fileArtifact(
  name: string,
  mediaType: string,
  bytes: Uint8Array,
) {
  return {
    name,
    mediaType,
    encoding: "base64" as const,
    data: base64EncodeBytes(bytes),
    byteLength: bytes.byteLength,
    sha256: await sha256(bytes),
  };
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new Uint8Array(bytes).buffer,
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
