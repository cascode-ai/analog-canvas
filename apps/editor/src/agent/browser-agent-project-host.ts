import { matchesGalleryRevision } from "../gallery-revision";
import { cellReceipt, rememberCopy } from "../gallery-lineage";
import { aiSeatCursor, readAiSeatCursor } from "../gallery-ai-seat-page";
import {
  AGENT_API_VERSION,
  AgentGalleryEntryReadSchema,
  AgentGallerySearch,
  AgentGalleryRevisionSchema,
  AgentGalleryEntrySummarySchema,
  base64EncodeBytes,
  type AgentGalleryEntryRead,
  type AgentGalleryFigure,
  type AgentGalleryEntrySummary,
  type AgentNetlistCellRead,
  type AgentNetlistRead,
  type AgentProjectResourceRequest,
  type AgentProjectResourceResponse,
} from "@icm/agent-adapter";
import type {
  ProjectStructureEdit,
  ProjectTransactionResult,
  ProjectTransactionOptions,
} from "@icm/edit-engine";
import { planProjectCellImport } from "@icm/edit-engine";
import { createBrowserFormalExportSource } from "@icm/exporters";
import type { CircuitProject } from "@icm/model";
import { createDesignNetlistExport, type NetlistFormat } from "@icm/netlist";
import { formatProjectFile, parseProject } from "@icm/project-protocol";
import { builtInSymbols, createProjectSymbolResolver } from "@icm/symbols";

import {
  listCloudProjects,
  type CloudProjectListOutcome,
} from "../features/editor-shell/cloud-projects";
import {
  loadCloudProjectForCellImport,
  type CloudCellImportLoadResult,
} from "../features/hierarchy/cloud-cell-import";
import { loadGalleryFeed, type GalleryFeedEntry } from "../gallery-client";
import { isRequestFailure, requestFailureOf } from "../request-failure";
import { planNetlistCodeEdit } from "../features/netlist-export/netlist-code-edit";
import {
  netlistModelInclude,
  netlistProcessProjection,
  processValueConversionCode,
  type ProcessValueConversion,
} from "../features/netlist-export/netlist-process";
import type { NetlistModelLibrary } from "../features/netlist-export/netlist-process-presets";
import type { RnlReader } from "../features/netlist-export/rnl-read";
import { importChunk } from "../components/chunk-import";
import type { AgentGalleryPublishRequest } from "./agent-gallery-publish";
import type { AgentGalleryFeedbackRequest } from "./agent-gallery-feedback";
import { prepareDocumentFormulaArtifacts } from "../features/text-editing/formula-artifacts";
import { captureGalleryDrawing } from "../features/editor-shell/gallery-import";
import { approvedEffect, type ConfirmEffect } from "./agent-service-options";
import { sha256Hex } from "@icm/derived";
import { handleAgentComponents } from "./browser-agent-components";
import {
  planProjectCopyPlacement,
  applyProjectCopyPlacement,
} from "../features/clipboard/project-copy";

/** Anyone reads the Gallery; listing an account's own entries needs it signed in. */
const GALLERY_SIGN_IN_MESSAGE =
  "Sign in to the Editor first to list the AI accounts' entries";

export interface BrowserAgentProjectHostOptions {
  confirmEffect?: ConfirmEffect;
  localWorkspace?: boolean;
  projectTransactionOptions?: ProjectTransactionOptions;
  isProjectAvailable?: () => boolean;
  loadProjectCode?: () => Promise<
    typeof import("../features/project-code/project-code")
  >;
  workspace?: (
    request: Extract<AgentProjectResourceRequest, { operation: "workspace" }>,
  ) => Promise<AgentProjectResourceResponse>;
  getProjectSessionId: () => string;
  getProject: () => CircuitProject;
  getActiveDocumentId: () => string;
  commitProjectStructure: (
    project: CircuitProject,
    activeDocumentId: string,
  ) => void;
  fetch?: typeof fetch;
  listProjects?: () => Promise<CloudProjectListOutcome>;
  loadProject?: (cloudProjectId: string) => Promise<CloudCellImportLoadResult>;
  dispatchProjectTransaction: (request: {
    transactionId: string;
    projectId: string;
    expectedStructureRevision: number;
    actor: { kind: "agent"; id: string };
    edits: ProjectStructureEdit[];
  }) => ProjectTransactionResult;
  /** Publish to Gallery for an Agent (createAgentGalleryPublisher). */
  publishToGallery?: (
    request: AgentGalleryPublishRequest,
  ) => Promise<AgentProjectResourceResponse>;
  /** An entry's feedback, read and added to (createAgentGalleryFeedback). */
  galleryFeedback?: (
    request: AgentGalleryFeedbackRequest,
  ) => Promise<AgentProjectResourceResponse>;
  /**
   * The same netlist with its drawing written as RNL. The page supplies the
   * runtime Worker; a headless workspace supplies the runtime core. Left out,
   * an `rnl` read reports RNL_UNAVAILABLE.
   */
  readRnl?: RnlReader;
  /**
   * The reader's GPDK045 model library, as the Netlist configuration names
   * it; left out, its defaults. A Spectre read of a GPDK045 Project includes it.
   */
  netlistModels?: () => NetlistModelLibrary | undefined;
}

/** Browser authority for the signed-in Cloud Project shelf and live Project. */
export class BrowserAgentProjectHost {
  private readonly boundProjectSessionId: string;

  constructor(private readonly options: BrowserAgentProjectHostOptions) {
    this.boundProjectSessionId = options.getProjectSessionId();
  }

  async handle(
    request: AgentProjectResourceRequest,
  ): Promise<AgentProjectResourceResponse> {
    let projectCode:
      typeof import("../features/project-code/project-code") | null = null;
    if (
      request.operation === "read-project-code" ||
      request.operation === "replace-project-code"
    ) {
      try {
        projectCode = await importChunk(
          "Project Code",
          this.options.loadProjectCode ??
            (() => import("../features/project-code/project-code")),
        );
      } catch {
        // importChunk retains the original cause in the browser console. A load
        // failure is not proof of a stale deployment, nor a failed code commit.
        return this.error(
          request,
          "PROJECT_FEATURE_LOAD_FAILED",
          "Project Code could not load; no edit was attempted. Check connectivity and save work before refreshing the Editor page. Repeating this tool call may not recover a stale page. The browser console contains the load cause; the Agent session remains usable.",
          "refresh",
        );
      }
    }
    // Load before checking session/revision, so a change during the deferred
    // import cannot apply an old request to a replacement Project.
    if (request.operation === "workspace") {
      return this.options.workspace
        ? this.options.workspace(request)
        : this.error(
            request,
            "WORKSPACE_UNAVAILABLE",
            "Open the Editor to access its workspace",
            "retry",
          );
    }
    if (this.options.getProjectSessionId() !== this.boundProjectSessionId) {
      return this.error(
        request,
        "PROJECT_REPLACED",
        "The Agent session is bound to a Project that has been replaced",
        "refresh",
      );
    }
    if (request.operation === "components") {
      return handleAgentComponents(
        request,
        this.options,
        () => this.options.getProjectSessionId() === this.boundProjectSessionId,
      );
    }
    if (request.operation === "list-gallery") {
      const discovery =
        request.includeDiscovery ||
        Object.keys(AgentGallerySearch.shape).some((key) => key in request);
      if (request.scope === "ai-seats")
        return discovery
          ? this.error(
              request,
              "GALLERY_PUBLIC_ONLY",
              "Search is available on the public Gallery only",
              "fix-input",
            )
          : this.listAiSeatEntries(request);
      if (request.status)
        return this.error(
          request,
          "GALLERY_STATUS_NEEDS_SCOPE",
          'status narrows scope:"ai-seats" only; the public Gallery lists public entries',
          "fix-input",
        );
      const page = await loadGalleryFeed(this.options.fetch ?? fetch, {
        ...(request.query ? { q: request.query } : {}),
        ...(request.fields ? { fields: request.fields } : {}),
        ...(request.tier ? { tier: request.tier } : {}),
        ...(request.order ? { order: request.order } : {}),
        ...(request.seed ? { seed: request.seed } : {}),
        ...(request.source ? { source: request.source } : {}),
        ...(request.author ? { author: request.author } : {}),
        ...(request.tags ? { tags: request.tags } : {}),
        ...(request.ownerUserId && { ownerUserId: request.ownerUserId }),
        ...(request.ai && { ai: request.ai }),
        ...(request.parts && { parts: request.parts }),
        ...(request.subcomponents && { subcomponents: request.subcomponents }),
        ...(request.withoutReference && { withoutReference: true }),
        ...(request.liked && { liked: true }),
        ...(request.attention && { attention: true }),
        ...(request.attentionKind && { attentionKind: request.attentionKind }),
        ...(request.netlistable === false
          ? { withoutNetlist: true }
          : request.netlistable
            ? { netlistable: true }
            : {}),
        ...(request.sim ? { sim: true } : {}),
        ...(request.cursor ? { cursor: request.cursor } : {}),
        ...(request.limit === undefined ? {} : { limit: request.limit }),
      });
      if (isRequestFailure(page)) {
        return this.error(
          request,
          "GALLERY_UNAVAILABLE",
          `The public Gallery could not be read: ${page.message}`,
          "retry",
        );
      }
      return {
        apiVersion: AGENT_API_VERSION,
        requestId: request.requestId,
        operation: request.operation,
        ok: true,
        entries: page.entries.map((entry) => ({
          ...this.gallerySummary(
            entry,
            request.includeSimulation,
            request.includeRights,
          ),
          ...(discovery
            ? {
                revisionId: entry.revisionId,
                ...(typeof entry.publicationRevision === "number"
                  ? { publicationRevision: entry.publicationRevision }
                  : {}),
                hasSimulationMaterials: entry.hasSimulationMaterials,
                process: entry.process,
                devices: entry.devices,
                analyses: entry.analyses,
                measurements: entry.measurements,
              }
            : {}),
        })),
        nextCursor: page.nextCursor,
        total: page.total,
      };
    }
    if (request.operation === "read-gallery-revision") {
      const { galleryEntryId, revisionId } = request;
      try {
        const response = await (this.options.fetch ?? fetch)(
          `/api/gallery/${encodeURIComponent(galleryEntryId)}/revisions/${encodeURIComponent(revisionId)}`,
          { cache: "no-store", credentials: "omit", redirect: "error" },
        );
        if (response.ok) {
          const revision = AgentGalleryRevisionSchema.parse(
            await response.json(),
          );
          if (matchesGalleryRevision(revision, galleryEntryId, revisionId))
            return {
              apiVersion: AGENT_API_VERSION,
              requestId: request.requestId,
              operation: request.operation,
              ok: true,
              ...revision,
            };
        }
      } catch {
        // Never use the latest entry when an exact read fails.
      }
      return this.error(
        request,
        "GALLERY_ENTRY_INVALID",
        "Could not verify this public Gallery revision.",
        "retry",
      );
    }
    if (
      request.operation === "read-gallery-entry" ||
      request.operation === "insert-gallery-entry"
    ) {
      return this.handleGalleryEntry(request);
    }
    if (request.operation === "read-gallery-entries") {
      return this.readGalleryEntries(request);
    }
    if (
      request.operation === "publish-gallery-entry" ||
      request.operation === "update-gallery-entry"
    ) {
      return this.options.publishToGallery
        ? this.options.publishToGallery(request)
        : this.error(
            request,
            "GALLERY_PUBLISH_UNAVAILABLE",
            "This Editor cannot publish to the Gallery",
            "refresh",
          );
    }
    if (
      request.operation === "read-gallery-feedback" ||
      request.operation === "post-gallery-feedback"
    ) {
      return this.options.galleryFeedback
        ? this.options.galleryFeedback(request)
        : this.error(
            request,
            "GALLERY_FEEDBACK_UNAVAILABLE",
            "This Editor cannot read or post Gallery feedback",
            "refresh",
          );
    }
    if (request.operation === "read-project-code") {
      const project = this.options.getProject();
      return {
        apiVersion: AGENT_API_VERSION,
        requestId: request.requestId,
        operation: request.operation,
        ok: true,
        projectCode: projectCode!.formatProjectCode(project),
        structureRevision: project.structureRevision,
      };
    }
    if (request.operation === "replace-project-code") {
      const current = this.options.getProject();
      if (current.structureRevision !== request.expectedStructureRevision) {
        return this.stale(request, current.structureRevision);
      }
      if (!projectCode)
        return this.error(
          request,
          "PROJECT_FEATURE_LOAD_FAILED",
          "Project Code is unavailable.",
          "refresh",
        );
      const digest = sha256Hex(projectCode.formatProjectCode(current));
      if (
        (this.options.localWorkspace || request.expectedProjectDigest) &&
        request.expectedProjectDigest !== digest
      )
        return this.error(
          request,
          "PROJECT_TARGET_CHANGED",
          "Read Project Code again and confirm the complete working copy before replacing it.",
          "refresh",
        );
      const plan = projectCode.planProjectCodeCommit(
        current,
        request.projectCode,
        this.options.getActiveDocumentId(),
      );
      if (!plan.ok) {
        return this.error(
          request,
          "PROJECT_CODE_INVALID",
          plan.message,
          "fix-input",
        );
      }
      if (plan.changed) {
        if (
          !this.options.localWorkspace &&
          !approvedEffect(
            this.options.confirmEffect,
            "replace the entire Project working copy",
            {
              projectId: current.id,
              name: current.name,
              structureRevision: current.structureRevision,
              cells: current.documents.length,
              replacementName: plan.project.name,
              replacementCells: plan.project.documents.length,
              currentDigest: digest,
              replacementDigest: sha256Hex(request.projectCode),
            },
          )
        )
          return this.error(
            request,
            "USER_INTENT_REQUIRED",
            "Whole working copy replacement was not approved.",
            "fix-input",
          );
        if (
          current !== this.options.getProject() ||
          this.boundProjectSessionId !== this.options.getProjectSessionId() ||
          this.options.isProjectAvailable?.() === false
        )
          return this.error(
            request,
            "PROJECT_TARGET_CHANGED",
            "The reviewed Project changed.",
            "refresh",
          );
        try {
          this.options.commitProjectStructure(
            plan.project,
            plan.activeDocumentId,
          );
        } catch (error) {
          return this.error(
            request,
            "PROJECT_CODE_COMMIT_FAILED",
            error instanceof Error ? error.message : String(error),
            "refresh",
          );
        }
      }
      return {
        apiVersion: AGENT_API_VERSION,
        requestId: request.requestId,
        operation: request.operation,
        ok: true,
        applied: plan.changed,
        structureRevision: this.options.getProject().structureRevision,
        activeDocumentId: plan.activeDocumentId,
      };
    }
    if (request.operation === "read-netlist") {
      let project = this.options.getProject();
      let conversions: ProcessValueConversion[] = [];
      if (request.process) {
        try {
          ({ project, conversions } = netlistProcessProjection(
            project,
            request.process,
          ));
        } catch (error) {
          return this.error(
            request,
            "NETLIST_PROCESS_FAILED",
            error instanceof Error ? error.message : String(error),
            "fix-input",
          );
        }
      }
      const rootDocumentId = request.documentId ?? request.rootDocumentId;
      if (request.rnl) {
        if (!this.options.readRnl)
          return this.error(
            request,
            "RNL_UNAVAILABLE",
            "This host cannot write RNL; use the Editor or a local workspace.",
            "refresh",
          );
        return {
          apiVersion: AGENT_API_VERSION,
          requestId: request.requestId,
          operation: request.operation,
          ok: true,
          structureRevision: project.structureRevision,
          netlist: await this.options.readRnl(project, {
            format: request.format,
            namingProfile: request.namingProfile,
            portCase: request.portCase,
            rootDocumentId,
          }),
          // RNL is a whole-file export; a Cell's plain netlist is not the
          // same document and would not carry the hierarchy's records.
          cells: [],
        };
      }
      // Each resistor or capacitor the Process converted by value warns in
      // its Cell's read and in the whole netlist's.
      const converted = <
        T extends { diagnostics: AgentNetlistRead["diagnostics"] },
      >(
        read: T,
        documentIds: ReadonlySet<string> | undefined,
      ): T => ({
        ...read,
        diagnostics: [
          ...conversions
            .filter(
              (conversion) =>
                !documentIds || documentIds.has(conversion.documentId),
            )
            .map((conversion) => ({
              severity: "warning" as const,
              code: processValueConversionCode(conversion),
              message: conversion.message,
              objectIds: [conversion.instanceId],
            })),
          ...read.diagnostics,
        ],
      });
      return {
        apiVersion: AGENT_API_VERSION,
        requestId: request.requestId,
        operation: request.operation,
        ok: true,
        structureRevision: project.structureRevision,
        netlist: converted(
          this.readNetlist(project, {
            ...request,
            ...(rootDocumentId ? { rootDocumentId } : {}),
          }),
          undefined,
        ),
        cells: project.documents.map((document) =>
          converted(
            this.readNetlistCell(project, document.id, request),
            new Set([document.id]),
          ),
        ),
      };
    }
    if (request.operation === "replace-netlist") {
      return this.replaceNetlist(request);
    }
    if (request.operation === "list-projects") {
      const listed = await (this.options.listProjects ?? listCloudProjects)();
      if (listed.status !== "listed") {
        return this.error(
          request,
          listed.status === "signed-out"
            ? "SIGN_IN_REQUIRED"
            : "CLOUD_UNAVAILABLE",
          listed.status === "signed-out"
            ? "Sign in to inspect Cloud Project Cells"
            : listed.message,
          listed.status === "signed-out" ? "sign-in" : "retry",
        );
      }
      return {
        apiVersion: AGENT_API_VERSION,
        requestId: request.requestId,
        operation: request.operation,
        ok: true,
        projects: listed.projects.map(
          ({ id, name, revision, updatedAt, schemaVersion }) => ({
            id,
            name,
            revision,
            updatedAt,
            schemaVersion,
          }),
        ),
      };
    }

    const loaded = await (
      this.options.loadProject ?? loadCloudProjectForCellImport
    )(request.cloudProjectId);
    if (!loaded.ok) {
      return this.error(
        request,
        "SOURCE_PROJECT_UNAVAILABLE",
        loaded.message,
        loaded.message.includes("Sign in") ? "sign-in" : "retry",
      );
    }
    if (request.operation === "list-cells") {
      return {
        apiVersion: AGENT_API_VERSION,
        requestId: request.requestId,
        operation: request.operation,
        ok: true,
        project: {
          id: request.cloudProjectId,
          name: loaded.project.name,
        },
        cells: loaded.project.documents.map((document) => ({
          documentId: document.id,
          name: document.name,
          netlistName: document.netlist?.name ?? null,
          formalPorts:
            document.netlist?.terminals.map(({ name, direction }) => ({
              name,
              direction,
            })) ?? [],
        })),
      };
    }

    const destination = this.options.getProject();
    if (destination.structureRevision !== request.expectedStructureRevision) {
      return this.error(
        request,
        "STALE_STRUCTURE_REVISION",
        `Expected Project structure revision ${request.expectedStructureRevision}, current revision is ${destination.structureRevision}`,
        "refresh",
      );
    }
    const plan = planProjectCellImport(
      destination,
      loaded.project,
      request.sourceDocumentId,
    );
    if (!plan.ok) {
      return this.error(request, plan.code, plan.message, "fix-input");
    }
    if (plan.status === "already-imported") {
      return {
        apiVersion: AGENT_API_VERSION,
        requestId: request.requestId,
        operation: request.operation,
        ok: true,
        status: plan.status,
        rootDocumentId: plan.rootDocumentId,
        importedDocumentIds: [...plan.importedDocumentIds],
        structureRevision: destination.structureRevision,
      };
    }
    const result = this.options.dispatchProjectTransaction({
      transactionId: `agent-import-cell-${request.requestId}`,
      projectId: destination.id,
      expectedStructureRevision: request.expectedStructureRevision,
      actor: { kind: "agent", id: "project-resource" },
      edits: [...plan.edits],
    });
    if (!result.ok) {
      return this.error(
        request,
        result.error.code,
        result.diagnostics[0]?.message ?? result.error.message,
        result.error.code.includes("STALE") ? "refresh" : "fix-input",
      );
    }
    return {
      apiVersion: AGENT_API_VERSION,
      requestId: request.requestId,
      operation: request.operation,
      ok: true,
      status: "imported",
      rootDocumentId: plan.rootDocumentId,
      importedDocumentIds: [...plan.importedDocumentIds],
      structureRevision: result.structureRevision,
    };
  }

  /**
   * Every AI account's entries, rejected and withdrawn ones with their status
   * and reason, for an AI account to redo and take over (#1540). The Gallery
   * pages them newest first, including their current moderation status.
   */
  private async listAiSeatEntries(
    request: Extract<
      AgentProjectResourceRequest,
      { operation: "list-gallery" }
    >,
  ): Promise<AgentProjectResourceResponse> {
    const position = request.cursor
      ? readAiSeatCursor(request.cursor, request.status)
      : null;
    if (request.cursor && !position)
      return this.error(
        request,
        "INVALID_CURSOR",
        "Restart this listing to request a fresh cursor",
        "fix-input",
      );
    const params = new URLSearchParams({
      scope: "ai-seats",
      limit: String(request.limit ?? 30),
    });
    if (request.status) params.set("status", request.status);
    if (request.cursor) params.set("cursor", request.cursor);
    let page: {
      total: number;
      nextCursor: string | null;
      entries: (GalleryFeedEntry & {
        status: "public" | "rejected" | "recycled";
        rejectReason: string | null;
      })[];
    };
    try {
      const response = await (this.options.fetch ?? fetch)(
        `/api/gallery/mine?${params}`,
        { credentials: "same-origin", cache: "no-store" },
      );
      if (response.status === 401)
        return this.error(
          request,
          "SIGN_IN_REQUIRED",
          GALLERY_SIGN_IN_MESSAGE,
          "sign-in",
        );
      if (!response.ok) {
        const failure = await requestFailureOf(response);
        if (response.status === 400 && request.cursor)
          return this.error(
            request,
            "INVALID_CURSOR",
            "Restart this listing to request a fresh cursor",
            "fix-input",
          );
        if (response.status !== 403)
          return this.error(
            request,
            "GALLERY_UNAVAILABLE",
            failure.message,
            "retry",
          );
        return this.error(
          request,
          "AI_ACCOUNT_REQUIRED",
          "Only an AI account lists the AI accounts' entries; the Editor is signed in as a person",
          "fix-input",
        );
      }
      page = await response.json();
      // An older Worker serves the complete, ordered list during rollout or rollback.
      if (
        Array.isArray(page.entries) &&
        page.total === undefined &&
        page.nextCursor === undefined
      ) {
        const listed = page.entries.filter(
          (entry) => !request.status || entry.status === request.status,
        );
        const remaining =
          position && "offset" in position
            ? listed.slice(position.offset)
            : position
              ? listed.filter(
                  (entry) =>
                    entry.createdAt < position.createdAt ||
                    (entry.createdAt === position.createdAt &&
                      entry.id < position.id),
                )
              : listed;
        const entries = remaining.slice(0, request.limit ?? 30);
        const last = entries.at(-1);
        page = {
          entries,
          total: listed.length,
          nextCursor:
            last && remaining.length > entries.length
              ? aiSeatCursor(last, request.status)
              : null,
        };
      }
      if (
        !Array.isArray(page.entries) ||
        !Number.isSafeInteger(page.total) ||
        !(page.nextCursor === null || typeof page.nextCursor === "string")
      )
        throw new Error("Invalid Gallery page");
    } catch {
      return this.error(
        request,
        "GALLERY_UNAVAILABLE",
        "The AI accounts' Gallery entries could not be read",
        "retry",
      );
    }
    return {
      apiVersion: AGENT_API_VERSION,
      requestId: request.requestId,
      operation: request.operation,
      ok: true,
      entries: page.entries.map((entry) => ({
        ...this.gallerySummary(
          entry,
          request.includeSimulation,
          request.includeRights,
        ),
        status: entry.status,
        ...(entry.rejectReason ? { rejectReason: entry.rejectReason } : {}),
      })),
      nextCursor: page.nextCursor,
      total: page.total,
    };
  }

  private async handleGalleryEntry(
    request: Extract<
      AgentProjectResourceRequest,
      { operation: "read-gallery-entry" | "insert-gallery-entry" }
    >,
  ): Promise<AgentProjectResourceResponse> {
    const publicCard =
      request.operation === "read-gallery-entry" && request.publicCard;
    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)(
        `/api/gallery/${encodeURIComponent(request.galleryEntryId)}${publicCard ? "?publicCard=1" : ""}`,
        { credentials: publicCard ? "omit" : "same-origin" },
      );
    } catch {
      return this.error(
        request,
        "GALLERY_UNAVAILABLE",
        "The public Gallery entry could not be read",
        "retry",
      );
    }
    if (!response.ok) {
      if (response.status === 404)
        return this.error(
          request,
          "GALLERY_ENTRY_NOT_FOUND",
          "The Gallery entry does not exist",
          "fix-input",
        );
      return this.error(
        request,
        "GALLERY_UNAVAILABLE",
        (await requestFailureOf(response)).message,
        "retry",
      );
    }
    let payload: {
      entry?: Partial<AgentGalleryEntrySummary>;
      publicCard?: boolean;
      measurement?: AgentGalleryEntryRead["measurement"];
      simulationCheck?: AgentGalleryEntryRead["simulationCheck"];
      projectText?: unknown;
    };
    try {
      payload = await response.json();
    } catch {
      return this.error(
        request,
        "GALLERY_ENTRY_INVALID",
        "The Gallery entry is not valid JSON",
        "fix-input",
      );
    }
    if (
      (publicCard && payload.publicCard !== true) ||
      typeof payload.projectText !== "string"
    ) {
      return this.error(
        request,
        "GALLERY_ENTRY_INVALID",
        "The Gallery entry does not contain Project Code",
        "retry",
      );
    }
    let project: CircuitProject;
    try {
      project = parseProject(payload.projectText);
    } catch (error) {
      return this.error(
        request,
        "GALLERY_PROJECT_INVALID",
        error instanceof Error ? error.message : String(error),
        "retry",
      );
    }
    if (request.operation === "insert-gallery-entry") {
      const receipt = await cellReceipt(
        request.galleryEntryId,
        payload.entry?.revisionId,
        this.options.fetch,
      );
      const result = this.insertGalleryDrawing(request, project);
      if (result.ok && receipt)
        rememberCopy(this.options.getProject(), receipt);
      return result;
    }
    const entry = this.gallerySummary(
      {
        id: request.galleryEntryId,
        name: project.name,
        author: "",
        description: "",
        createdAt: "",
        schemaVersion: project.schemaVersion,
        tags: [],
        ...payload.entry,
      },
      request.includeSimulation,
      request.includeRights,
    );
    let figure: AgentGalleryFigure | undefined;
    if (request.render) {
      try {
        figure = await this.galleryFigure(project, request.render);
      } catch (error) {
        return this.error(
          request,
          "GALLERY_RENDER_FAILED",
          error instanceof Error
            ? error.message
            : "The figure could not be drawn",
          "retry",
        );
      }
    }
    // Public cards already carry the exact Project Code used for the test binding.
    let projectCode = payload.projectText;
    if (!publicCard) {
      const readable = formatProjectFile(projectCode);
      if (
        AgentGalleryEntryReadSchema.shape.projectCode.safeParse(readable)
          .success
      )
        projectCode = readable;
    }
    return {
      apiVersion: AGENT_API_VERSION,
      requestId: request.requestId,
      operation: request.operation,
      ok: true,
      entry: {
        ...entry,
        ...((publicCard || request.includeLineage) && payload.entry?.revisionId
          ? {
              revisionId: payload.entry.revisionId,
              sources: payload.entry.sources,
              derivatives: payload.entry.derivatives,
            }
          : {}),
      },
      ...(figure ? { figure } : {}),
      ...(publicCard && payload.measurement
        ? { measurement: payload.measurement }
        : {}),
      ...(!request.includeSimulation || payload.simulationCheck === undefined
        ? {}
        : { simulationCheck: payload.simulationCheck }),
      projectCode,
      netlist:
        request.netlistFormat === null
          ? null
          : this.readNetlist(project, {
              format: request.netlistFormat ?? "spice",
              namingProfile: request.namingProfile,
              portCase: request.portCase,
            }),
    };
  }

  private insertGalleryDrawing(
    request: Extract<
      AgentProjectResourceRequest,
      { operation: "insert-gallery-entry" }
    >,
    imported: CircuitProject,
  ): AgentProjectResourceResponse {
    // The Gallery download must not retarget a write to a replacement Project.
    if (
      this.options.isProjectAvailable?.() === false ||
      this.options.getProjectSessionId() !== this.boundProjectSessionId
    )
      return this.error(
        request,
        "PROJECT_REPLACED",
        "The target Project was replaced or closed while reading the Gallery",
        "refresh",
      );
    const before = this.options.getProject();
    const target = before.documents.find(
      (item) => item.id === request.targetDocumentId,
    );
    if (!target)
      return this.error(
        request,
        "TARGET_CELL_NOT_FOUND",
        "The target Cell no longer exists",
        "refresh",
      );
    if (
      before.structureRevision !== request.expectedStructureRevision ||
      target.revision !== request.expectedRevision
    )
      return this.error(
        request,
        "PROJECT_CONTEXT_STALE",
        "The target changed while reading the Gallery; inspect it and re-plan the insert",
        "refresh",
      );
    try {
      const drawing = captureGalleryDrawing(imported, request.sourceDocumentId);
      if (!drawing)
        return this.error(
          request,
          "COPY_EMPTY",
          "The Gallery Cell has no placeable drawing; nothing inserted",
          "fix-input",
        );
      const plan = planProjectCopyPlacement(
        before,
        target,
        drawing.clipboard,
        {
          x: request.position.x - drawing.anchor.x,
          y: request.position.y - drawing.anchor.y,
        },
        1,
      );
      const next = applyProjectCopyPlacement(
        plan,
        { kind: "agent", id: "gallery-insert" },
        this.options.projectTransactionOptions,
      );
      try {
        this.options.commitProjectStructure(
          next,
          this.options.getActiveDocumentId(),
        );
      } catch (error) {
        // A notification can fail after the controller has committed. Inspect
        // current state before deciding whether a new insert is necessary.
        return this.error(
          request,
          "GALLERY_INSERT_COMMIT_FAILED",
          `Insert commit could not be confirmed; refresh the target before retrying: ${error instanceof Error ? error.message : String(error)}`,
          "refresh",
        );
      }
      return {
        apiVersion: AGENT_API_VERSION,
        requestId: request.requestId,
        operation: request.operation,
        ok: true,
        galleryEntryId: request.galleryEntryId,
        sourceDocumentId: drawing.sourceDocumentId,
        targetDocumentId: target.id,
        structureRevision: next.structureRevision,
        revision: next.documents.find((item) => item.id === target.id)!
          .revision,
        instanceIds: [...plan.instanceIds],
        mapping: plan.mapping,
        importedDocumentIds: next.documents
          .filter((item) => !before.documents.some((old) => old.id === item.id))
          .map((item) => item.id),
        importedFileIds: next.source.files
          .filter(
            (item) => !before.source.files.some((old) => old.id === item.id),
          )
          .map((item) => item.id),
      };
    } catch (error) {
      return this.error(
        request,
        "GALLERY_INSERT_FAILED",
        error instanceof Error ? error.message : String(error),
        "fix-input",
      );
    }
  }

  /** The top Cell, drawn by the same formal exporter as a file export. */
  private async galleryFigure(
    project: CircuitProject,
    render: "svg" | "png",
  ): Promise<AgentGalleryFigure> {
    const document =
      project.documents.find((item) => item.id === project.topDocumentId) ??
      project.documents[0]!;
    const prepared = await prepareDocumentFormulaArtifacts(document);
    let source: Awaited<ReturnType<typeof createBrowserFormalExportSource>>;
    try {
      source = await createBrowserFormalExportSource(
        document,
        createProjectSymbolResolver(project, builtInSymbols),
        { title: project.name },
      );
    } finally {
      prepared.release();
    }
    const bytes =
      render === "svg"
        ? new TextEncoder().encode(source.svg)
        : (
            await (
              await importChunk(
                "PNG export",
                () => import("@icm/exporters/browser-raster"),
              )
            ).rasterizeFormalSvgInBrowser(source)
          ).bytes;
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new Uint8Array(bytes).buffer,
    );
    return {
      documentId: document.id,
      mediaType: render === "svg" ? "image/svg+xml" : "image/png",
      encoding: "base64",
      data: base64EncodeBytes(bytes),
      byteLength: bytes.byteLength,
      sha256: [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join(""),
    };
  }

  private async readGalleryEntries(
    request: Extract<
      AgentProjectResourceRequest,
      { operation: "read-gallery-entries" }
    >,
  ): Promise<AgentProjectResourceResponse> {
    const results = await Promise.all(
      request.galleryEntryIds.map((galleryEntryId, index) =>
        this.handleGalleryEntry({
          apiVersion: AGENT_API_VERSION,
          requestId: `${request.requestId}-${index + 1}`,
          operation: "read-gallery-entry",
          ...(request.includeSimulation ? { includeSimulation: true } : {}),
          ...(request.includeRights ? { includeRights: true } : {}),
          ...(request.includeLineage ? { includeLineage: true } : {}),
          galleryEntryId,
          ...(request.netlistFormat === undefined
            ? {}
            : { netlistFormat: request.netlistFormat }),
          ...(request.namingProfile
            ? { namingProfile: request.namingProfile }
            : {}),
          ...(request.portCase ? { portCase: request.portCase } : {}),
        }),
      ),
    );
    const entries: AgentGalleryEntryRead[] = [];
    let byteLength = 0;
    for (const [index, result] of results.entries()) {
      if (!result.ok) {
        return this.error(
          request,
          result.error.code,
          result.error.message,
          result.error.recovery,
        );
      }
      if (result.operation !== "read-gallery-entry") {
        return this.error(
          request,
          "GALLERY_ENTRY_INVALID",
          "The Gallery batch returned an unexpected result",
          "retry",
        );
      }
      const entry: AgentGalleryEntryRead = {
        entry: result.entry,
        projectCode: result.projectCode,
        ...(result.simulationCheck === undefined
          ? {}
          : { simulationCheck: result.simulationCheck }),
        netlist: result.netlist,
      };
      const entryBytes = new TextEncoder().encode(
        JSON.stringify(entry),
      ).byteLength;
      // Keep the relay envelope comfortably below its 6 MB ceiling. A single
      // large entry is still returned because the one-entry operation already
      // guarantees that same payload contract.
      if (entries.length > 0 && byteLength + entryBytes > 4_500_000) {
        return {
          apiVersion: AGENT_API_VERSION,
          requestId: request.requestId,
          operation: request.operation,
          ok: true,
          entries,
          remainingEntryIds: request.galleryEntryIds.slice(index),
        };
      }
      entries.push(entry);
      byteLength += entryBytes;
    }
    return {
      apiVersion: AGENT_API_VERSION,
      requestId: request.requestId,
      operation: request.operation,
      ok: true,
      entries,
      remainingEntryIds: [],
    };
  }

  private replaceNetlist(
    request: Extract<
      AgentProjectResourceRequest,
      { operation: "replace-netlist" }
    >,
  ): AgentProjectResourceResponse {
    const project = this.options.getProject();
    if (project.structureRevision !== request.expectedStructureRevision) {
      return this.stale(request, project.structureRevision);
    }
    const rootDocumentId = request.documentId ?? request.rootDocumentId;
    const format = request.format ?? "spice";
    const baseline = createDesignNetlistExport(project, {
      format,
      namingProfile: request.namingProfile ?? "native",
      ...(request.portCase ? { portCase: request.portCase } : {}),
      includeLocations: true,
      ...(rootDocumentId ? { rootDocumentId } : {}),
      modelInclude: this.modelInclude(project, format),
    });
    if (baseline.status !== "ready") {
      return this.error(
        request,
        "NETLIST_BLOCKED",
        baseline.diagnostics[0]?.message ??
          "The current Project cannot generate an editable netlist",
        "fix-input",
      );
    }
    const plan = planNetlistCodeEdit(project, baseline, request.netlist);
    if (!plan.ok) {
      return this.error(
        request,
        "NETLIST_EDIT_INVALID",
        plan.line === undefined
          ? plan.message
          : `Line ${plan.line} changes more than a value. A netlist edit changes device names, models and parameter values, in the lines read-netlist gave; change connections with circuit edits. Nothing was changed.`,
        "fix-input",
      );
    }
    if (!plan.edits.length) {
      return {
        apiVersion: AGENT_API_VERSION,
        requestId: request.requestId,
        operation: request.operation,
        ok: true,
        applied: false,
        structureRevision: project.structureRevision,
      };
    }
    const result = this.options.dispatchProjectTransaction({
      transactionId: `agent-replace-netlist-${request.requestId}`,
      projectId: project.id,
      expectedStructureRevision: request.expectedStructureRevision,
      actor: { kind: "agent", id: "project-resource" },
      edits: plan.edits,
    });
    if (!result.ok) {
      return this.error(
        request,
        result.error.code,
        result.diagnostics[0]?.message ?? result.error.message,
        result.error.code.includes("STALE") ? "refresh" : "fix-input",
      );
    }
    return {
      apiVersion: AGENT_API_VERSION,
      requestId: request.requestId,
      operation: request.operation,
      ok: true,
      applied: result.applied,
      structureRevision: result.structureRevision,
    };
  }

  private modelInclude(project: CircuitProject, format: NetlistFormat) {
    return netlistModelInclude(project, format, this.options.netlistModels?.());
  }

  private readNetlist(
    project: CircuitProject,
    options: {
      format?: "spice" | "spectre" | undefined;
      namingProfile?: "native" | "cadence-bang" | undefined;
      portCase?: "lower" | "upper" | undefined;
      rootDocumentId?: string | undefined;
    },
  ): AgentNetlistRead {
    const format = options.format ?? "spice";
    const result = createDesignNetlistExport(project, {
      format,
      namingProfile: options.namingProfile ?? "native",
      ...(options.portCase ? { portCase: options.portCase } : {}),
      ...(options.rootDocumentId
        ? { rootDocumentId: options.rootDocumentId }
        : {}),
      modelInclude: this.modelInclude(project, format),
    });
    return {
      documentId: options.rootDocumentId ?? project.topDocumentId,
      format,
      status: result.status,
      text: result.status === "ready" ? result.file.text : null,
      diagnostics: result.diagnostics.map(
        ({ severity, code, message, objectIds }) => ({
          severity,
          code,
          message,
          objectIds: [...objectIds],
        }),
      ),
    };
  }

  private readNetlistCell(
    project: CircuitProject,
    documentId: string,
    options: {
      format?: "spice" | "spectre" | undefined;
      namingProfile?: "native" | "cadence-bang" | undefined;
      portCase?: "lower" | "upper" | undefined;
    },
  ): AgentNetlistCellRead {
    const netlist = this.readNetlist(project, {
      ...options,
      rootDocumentId: documentId,
    });
    return { ...netlist, documentId };
  }

  /** An entry as the Agent API states it, its saved AI mark included (#1439). */
  private gallerySummary(
    entry: {
      id: string;
      name: string;
      author: string;
      description: string;
      createdAt: string;
      schemaVersion: number;
      tags?: readonly string[] | undefined;
      netlistable?: boolean | undefined;
      likes?: number | undefined;
      aiGenerated?: boolean | undefined;
      publicSimulation?: boolean | undefined;
      simVerified?: boolean | undefined;
      rights?: unknown;
      card?: AgentGalleryEntrySummary["card"];
    },
    includeSimulation = false,
    includeRights = false,
  ): AgentGalleryEntrySummary {
    const rights = AgentGalleryEntrySummarySchema.shape.rights.safeParse(
      entry.rights,
    );
    return {
      ...(includeRights && rights.success && rights.data
        ? { rights: rights.data }
        : {}),
      id: entry.id,
      name: entry.name,
      author: entry.author,
      description: entry.description,
      createdAt: entry.createdAt,
      schemaVersion: entry.schemaVersion,
      tags: [...(entry.tags ?? [])],
      ...(entry.netlistable === undefined
        ? {}
        : { netlistable: entry.netlistable }),
      ...(entry.likes === undefined ? {} : { likes: entry.likes }),
      aiGenerated: entry.aiGenerated === true,
      ...(!includeSimulation || entry.publicSimulation === undefined
        ? {}
        : { publicSimulation: entry.publicSimulation }),
      ...(includeSimulation && entry.simVerified ? { simVerified: true } : {}),
      ...(includeSimulation && entry.card ? { card: entry.card } : {}),
    };
  }

  private stale(
    request: AgentProjectResourceRequest,
    currentRevision: number,
  ): AgentProjectResourceResponse {
    return this.error(
      request,
      "STALE_STRUCTURE_REVISION",
      `Expected Project structure revision ${"expectedStructureRevision" in request ? request.expectedStructureRevision : "unknown"}, current revision is ${currentRevision}`,
      "refresh",
    );
  }

  private error(
    request: AgentProjectResourceRequest,
    code: string,
    message: string,
    recovery: "sign-in" | "refresh" | "fix-input" | "retry",
  ): AgentProjectResourceResponse {
    return {
      apiVersion: AGENT_API_VERSION,
      requestId: request.requestId,
      operation: request.operation,
      ok: false,
      error: { code, message, recovery },
    };
  }
}
