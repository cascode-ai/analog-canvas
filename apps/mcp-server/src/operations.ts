import { ReceiptTarget, receiptView } from "./receipt-view.js";
import {
  toolMode,
  toolDescription,
  unavailableReason,
  type ToolMode,
} from "./tool-mode.js";
import { agentToolHelp } from "./guidance.generated.js";
import { sha256 } from "./local-source.js";
import { compareExpectedNetlist } from "./netlist-comparison.js";
import { z } from "zod";
import { downloadSimulationArtifact } from "./artifact-download.js";
import { LocalWorkspace, defaultWorkspacePath } from "./local-workspace.js";
import { workspaceTransfer } from "./workspace-transfer.js";
import {
  savedWorkspacePath,
  rememberWorkspacePath,
} from "./workspace-location.js";
import { join } from "node:path";
import { simulationAuthoringTools } from "./simulation-authoring-tools.js";
import { PreparePlotSchema, preparePlot } from "./prepare-plot.js";
import {
  PreviewSchema,
  previewSignal,
  workspaceSyncReceipt,
} from "./workspace-receipt.js";
import { preparedSummary } from "./prepared-summary.js";
import {
  adapterRelease,
  mcpManifestUrl,
  sessionMcpManifest,
  rememberUpdateManifest,
} from "./adapter-release.js";
import {
  SimulationOperationSchema,
  ArtifactRefSchema,
  simulationSpecAnnotationDiagnostics,
} from "@icm/simulation-service/contract";
import {
  SimulationFileOperationSchema,
  type SimulationFileOwner,
} from "@icm/simulation-service/files";
import {
  AGENT_API_VERSION,
  AGENT_MCP_VERSION,
  AgentFileDownloadOptionsSchema,
  AgentGalleryEntryFields,
  AgentGallerySearch,
  GALLERY_FEEDBACK_FLAGS,
  NetlistProcessSchema,
  AgentLocalModelTypesSchema,
  AgentRnlAppearanceSchema,
  AgentWorkspaceActionSchema,
  AgentComponentLibraryActionSchema,
  LocalReviewDeliveryArgsSchema,
} from "@icm/agent-adapter";
import {
  AgentAuthoringCommandSchema,
  AgentSemanticIntentSchema,
  AgentWireIntentSchema,
  AgentSnapshotRequestSchema,
} from "@icm/agent-adapter";
import {
  galleryDownloads,
  AgentSessionError,
  AuthoringActionSchema,
  changedObjectIds,
} from "@icm/agent-client";
import type { AgentRequestTiming } from "@icm/agent-client";
import { siteBinding, type OperationSession } from "./operation-session.js";
import { CanvasTaskError, observedTaskState } from "./web-tasks.js";
import type { ContractTool, Schema } from "./tool-contracts.js";
import {
  diagnosticsCompact,
  editResult,
  inspectConnectivity,
  inspectRegion,
  inspectDocument,
  inspectNet,
  inspectObject,
  resolvePartNames,
  summarizeTextOverlaps,
  verifyInformation,
} from "./results.js";
import {
  deliveryTiming,
  exportFile,
  importFile,
  openGalleryEntry,
  openLocalFile,
  renderPng,
} from "./file-operations.js";
import { compactSchema } from "./compact-schema.js";
import { reviewDelivery } from "./review-delivery.js";
import {
  batchObservation,
  runObservation,
  waitForSimulation,
} from "./simulation-wait.js";
import {
  ContractQueryError,
  DescribeToolArgs,
  ToolContractRegistry,
} from "./tool-contracts.js";
import { SearchArgs, searchCircuit } from "./search.js";
import { editContract } from "./edit-contracts.js";
import { focusedTools, FOCUSED_TOOLS } from "./focused-tools.js";
import { simulationArguments } from "./operation-arguments.js";
import {
  inputIssues,
  inputIssueDetails,
  lazyContract,
} from "./input-contract.js";

/**
 * The default MCP tool surface (Agent rationale) stays compact. The full
 * typed edit union is deliberately NOT injected into tool descriptions; it is
 * available through `advanced_transact`; its full contract is an on-demand
 * resource, not a session permission gate.
 */
type ToolSessionState = OperationSession;

// A rolled-back relay can reject fields added after the client shipped.
// Only negotiate on reads. Missing rights never imply a dedication.
async function readGallery(
  session: ToolSessionState,
  request: Extract<
    Parameters<ToolSessionState["client"]["projectResource"]>[0],
    {
      operation: "list-gallery" | "read-gallery-entry" | "read-gallery-entries";
    }
  >,
) {
  try {
    const response = await session.client.projectResource({
      ...request,
      includeRights: true,
      ...(request.operation === "list-gallery"
        ? request.scope
          ? {}
          : { includeDiscovery: true }
        : { includeLineage: true }),
    });
    return response.ok &&
      response.operation === "read-gallery-entry" &&
      response.entry.revisionId
      ? { ...response, downloads: galleryDownloads(response.entry) }
      : response;
  } catch (error) {
    if (
      !(error instanceof AgentSessionError) ||
      error.code !== "INVALID_REQUEST"
    )
      throw error;
    if (request.operation === "list-gallery" && !request.scope) {
      // The preceding relay supports rights but predates discovery. Never
      // silently drop search criteria when negotiating capabilities.
      if (Object.keys(AgentGallerySearch.shape).some((key) => key in request))
        throw error;
      try {
        return await session.client.projectResource({
          ...request,
          includeRights: true,
          requestId: crypto.randomUUID(),
        });
      } catch (retry) {
        if (
          !(retry instanceof AgentSessionError) ||
          retry.code !== "INVALID_REQUEST"
        )
          throw retry;
      }
    }
    return session.client.projectResource({
      ...request,
      requestId: crypto.randomUUID(),
    });
  }
}

const TaskRef = z.uuid().describe("Task reference returned by open_canvas.");
const OpenCanvasArgs = z.strictObject({
  taskRef: TaskRef.optional(),
  newTask: z
    .boolean()
    .optional()
    .describe(
      "Open a new task in its own tab instead of reusing an open one. Omit it unless this work needs a separate workspace.",
    ),
});
/**
 * Older adapters' guidance passed `approval:"once"`, no longer published
 * (#2829). Accepted for them as `newTask:true`: a new task with this device's
 * trust, as every task gets since #2827, never a tab without it.
 */
const LegacyApproval = z.literal("once").optional();

const ConnectionStatusArgs = z.strictObject({
  taskRef: TaskRef.optional(),
  refresh: z.boolean().optional(),
  update: z
    .boolean()
    .optional()
    .describe(
      "Run one update round now (#2814): switch to the origin's newer release for the next launch.",
    ),
});

const ConnectArgs = z.strictObject({
  claimCode: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Claim code from the editor connect panel. Omit only to resume the intended saved connector. This can take it over from another running MCP process.",
    ),
  detail: z
    .enum(["summary", "full"])
    .optional()
    .describe(
      "Shapes capabilities, the Circuit resource's operations and edits; access (scopes and tools) is always complete. Pairing lists every edit kind; a resume counts them (editKindCount). full lists them on a resume too.",
    ),
});
const SimulationArgs = z
  .strictObject({
    request: SimulationOperationSchema,
    requestId: z.string().min(1).optional(),
    detail: z
      .enum(["summary", "full"])
      .optional()
      .describe(
        "Summary keeps launch/status/diagnostics and directory references. Full includes preparation mappings and run file metadata. Run samples always use files.",
      ),
    waitMs: z
      .number()
      .int()
      .min(0)
      .max(20_000)
      .optional()
      .describe(
        "For run/start/read: hold the same Agent request for up to 20 seconds and return its latest run receipt. Resume a running receipt with read, never another submission.",
      ),
  })
  .superRefine((value, context) => {
    if (
      value.waitMs &&
      !["run", "start", "read"].includes(
        (value.request as { operation?: string }).operation ??
          (value.request as { action?: string }).action ??
          "",
      )
    )
      context.addIssue({
        code: "custom",
        path: ["waitMs"],
        message: "waitMs is supported by run/start/read only",
      });
  });
const ProjectCellsArgs = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("bind-workspace"),
    workspaceId: z.string().min(1).max(256).nullable(),
  }),
  z.strictObject({
    action: z.literal("workspace"),
    request: AgentWorkspaceActionSchema,
  }),
  z.strictObject({ action: z.literal("list-projects") }),
  z.strictObject({
    action: z.literal("list-cells"),
    cloudProjectId: z.string().min(1),
  }),
  z.strictObject({
    action: z.literal("import-cell"),
    cloudProjectId: z.string().min(1),
    sourceDocumentId: z.string().min(1),
    expectedStructureRevision: z.number().int().nonnegative().optional(),
  }),
]);
const UserComponentsArgs = z.strictObject({
  request: AgentComponentLibraryActionSchema,
  requestId: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      "Reuse this ID and identical inputs after an uncertain insertion. Publication also requires a stable idempotencyKey.",
    ),
});
const GalleryCircuitsArgs = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("insert"),
    galleryEntryId: z.string().min(1).max(256),
    sourceDocumentId: z.string().min(1).max(256).optional(),
    targetDocumentId: z.string().min(1).max(256),
    position: z.strictObject({
      x: z.number().finite(),
      y: z.number().finite(),
    }),
    expectedRevision: z.number().int().nonnegative().optional(),
    expectedStructureRevision: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    action: z.literal("list"),
    ...AgentGallerySearch.shape,
    cursor: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(60).optional(),
    scope: z
      .literal("ai-seats")
      .optional()
      .describe(
        "Signed in as an AI account: every AI account's circuits, rejected and withdrawn ones too, each with status and rejectReason.",
      ),
    status: z
      .enum(["public", "rejected", "recycled"])
      .optional()
      .describe('Narrows scope:"ai-seats".'),
  }),
  z.strictObject({
    action: z.literal("cite"),
    galleryEntryId: z.string().min(1),
    revisionId: z
      .string()
      .min(1)
      .describe(
        "Full drawing revisionId from read. Returns citation, availability and permitted Project Code.",
      ),
  }),
  z.strictObject({
    action: z.literal("read"),
    publicCard: z
      .boolean()
      .optional()
      .describe(
        "Read the public measurement and exact test identity with public access only.",
      ),
    galleryEntryId: z.string().min(1),
    netlistFormat: z.enum(["spice", "spectre"]).nullable().optional(),
    namingProfile: z.enum(["native", "cadence-bang"]).optional(),
    portCase: z.enum(["lower", "upper"]).optional(),
    render: z
      .enum(["svg", "png"])
      .optional()
      .describe("Also return the top Cell's figure as an image."),
  }),
  z.strictObject({
    action: z.literal("open"),
    test: z
      .strictObject({
        revisionId: z.string().min(1),
        folderId: z.string().min(1),
        binding: z.string().regex(/^[0-9a-f]{64}$/u),
      })
      .optional()
      .describe(
        "Require the exact publicCard revision, folder and binding before opening the copy.",
      ),
    galleryEntryId: z.string().min(1),
    background: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("read-many"),
    galleryEntryIds: z.array(z.string().min(1)).min(1).max(12),
    netlistFormat: z.enum(["spice", "spectre"]).nullable().optional(),
    namingProfile: z.enum(["native", "cadence-bang"]).optional(),
    portCase: z.enum(["lower", "upper"]).optional(),
  }),
  z.strictObject({
    action: z.literal("publish"),
    ...AgentGalleryEntryFields,
  }),
  z.strictObject({
    action: z.literal("update"),
    galleryEntryId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Defaults to the entry the working copy was published as or opened from.",
      ),
    ...AgentGalleryEntryFields,
    takeOver: z
      .boolean()
      .optional()
      .describe(
        "Signed in as an AI account, publish this redrawn version of another AI account's circuit under your own name: the entry, its link and likes stay, and its earlier versions keep their maker. A person's circuit is never taken over.",
      ),
  }),
  z.strictObject({
    action: z.literal("feedback"),
    galleryEntryId: z.string().min(1),
  }),
  z.strictObject({
    action: z.literal("post-feedback"),
    galleryEntryId: z.string().min(1),
    kind: z
      .enum(["comment", "issue"])
      .optional()
      .describe("Default comment. An issue is what is wrong with the circuit."),
    note: z.string().min(1).max(1_000),
    flags: z
      .array(z.enum(GALLERY_FEEDBACK_FLAGS))
      .max(10)
      .optional()
      .describe("An issue's reasons."),
    device: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("Point at a device on the drawing, by its name."),
    replyTo: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("Answer this message ID instead; words only."),
    previewRevision: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("The version read; a newer one refuses the post as stale."),
  }),
]);
const ProjectCodeArgs = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("read") }),
  z.strictObject({
    action: z.literal("replace"),
    projectCode: z.string().max(2_200_000),
    expectedProjectDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    expectedStructureRevision: z.number().int().nonnegative(),
  }),
]);
const NetlistCodeArgs = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("read"),
    format: z.enum(["spice", "spectre"]).optional(),
    namingProfile: z.enum(["native", "cadence-bang"]).optional(),
    portCase: z.enum(["lower", "upper"]).optional(),
    process: NetlistProcessSchema.optional(),
    /**
     * Write the drawing into the netlist as RNL comments (SPICE+RNL or
     * Spectre+RNL), the same export the Netlist panel writes. Works without a
     * browser in a local workspace.
     */
    rnl: z.boolean().optional(),
    documentId: z.string().min(1).optional(),
    rootDocumentId: z.string().min(1).optional(),
  }),
  z.strictObject({
    action: z.literal("replace"),
    netlist: z.string().max(2_200_000),
    expectedStructureRevision: z.number().int().nonnegative().optional(),
    format: z.enum(["spice", "spectre"]).optional(),
    namingProfile: z.enum(["native", "cadence-bang"]).optional(),
    portCase: z.enum(["lower", "upper"]).optional(),
    documentId: z.string().min(1).optional(),
    rootDocumentId: z.string().min(1).optional(),
  }),
]);
const SimulationFilesArgs = z.strictObject({
  request: z.union([
    PreparePlotSchema,
    SimulationFileOperationSchema,
    z.strictObject({ action: z.literal("workspace") }),
    z.strictObject({
      action: z.literal("sync"),
      preview: PreviewSchema.optional(),
      runId: z.string().min(1),
      fileIds: z.array(z.string().min(1)).optional(),
      analysisIndex: z.number().int().nonnegative().optional(),
      roles: z.array(ArtifactRefSchema.shape.role.unwrap()).min(1).optional(),
    }),
  ]),
  requestId: z.string().min(1).optional(),
  outputPath: z.string().min(1).optional(),
  basePath: z.string().min(1).optional(),
  detail: z
    .enum(["summary", "full"])
    .optional()
    .describe(
      "Sync defaults to paths/counts/timing; full includes each file identity. The local index always retains complete metadata.",
    ),
  refresh: z
    .boolean()
    .optional()
    .describe(
      "Refresh the result directory instead of reusing a complete directory fetched within 30 seconds.",
    ),
});

// Read the authoritative Zod envelope once, without building JSON discovery
// schemas on the hot path. Both entry points normalize here before routing.
const simulationEnvelopeFields = new Set(Object.keys(SimulationArgs.shape));
const fileEnvelopeFields = new Set(Object.keys(SimulationFilesArgs.shape));

/**
 * The text a save left in a source file, read back page by page. Undefined
 * when a read is refused or fails, or when the file no longer holds the text
 * the save left (`textDigest`), so a later edit is never checked as this one.
 */
async function savedSourceText(
  session: ToolSessionState,
  owner: SimulationFileOwner,
  path: string,
  textDigest: string | undefined,
): Promise<string | undefined> {
  let text = "";
  try {
    for (let offset: number | null = 0; offset !== null;) {
      const response = await session.client.fileResource({
        apiVersion: AGENT_API_VERSION,
        requestId: crypto.randomUUID(),
        operation: "simulation-input",
        input: {
          action: "read",
          owner,
          path,
          offset,
          maxChars: 65536,
          detail: "text",
        },
      });
      if (
        !response.ok ||
        response.operation !== "simulation-input" ||
        !response.result.ok ||
        !("textDigest" in response.result) ||
        (textDigest !== undefined && response.result.textDigest !== textDigest)
      )
        return undefined;
      text += response.result.text;
      offset = response.result.nextOffset;
    }
  } catch {
    // The save stands; a check that cannot read it back stays silent.
    return undefined;
  }
  return text;
}

async function localWorkspace(session: ToolSessionState, basePath?: string) {
  const status = await session.client.status();
  if (!status.sessionId)
    throw new Error("Connect before creating or syncing a local workspace");
  // Project.id is not an open-workspace identity: legacy drafts may still use
  // project-main. Resolve the browser's active copy before selecting a disk base.
  const response = await session.client.projectResource({
    apiVersion: AGENT_API_VERSION,
    requestId: crypto.randomUUID(),
    operation: "workspace",
    request: { action: "list" },
  });
  if (!response.ok || response.operation !== "workspace")
    throw new Error(
      response.ok ? "WORKSPACE_IDENTITY_UNAVAILABLE" : response.error.code,
    );
  if (response.result.action !== "list")
    throw new Error("WORKSPACE_IDENTITY_UNAVAILABLE");
  const { activeWorkspaceId, projects } = response.result;
  const selectedWorkspaceId = session.client.workspaceId ?? activeWorkspaceId;
  const active = projects.find(
    (project) => project.workspaceId === selectedWorkspaceId,
  );
  if (!active) throw new Error("WORKSPACE_IDENTITY_UNAVAILABLE");
  const scope = {
    serverUrl: session.client.apiBaseUrl,
    projectId: active.projectId,
    projectIdentity: active.cloudProjectId
      ? `cloud:${active.cloudProjectId}`
      : `draft:${active.workspaceId}`,
    sessionId: status.sessionId,
  };
  const key = `${new URL(scope.serverUrl).origin}\0${scope.projectIdentity}`;
  const defaultPath = defaultWorkspacePath(scope, session.workspaceRoot);
  const selectedPath =
    basePath ??
    session.workspaceBases?.get(key) ??
    (await savedWorkspacePath(defaultPath)) ??
    (session.taskDirectory
      ? defaultWorkspacePath(
          scope,
          join(session.taskDirectory, ".analog-canvas"),
        )
      : defaultPath);
  const workspace = await LocalWorkspace.open(scope, selectedPath);
  await rememberWorkspacePath(defaultPath, workspace.basePath);
  session.workspaceBases ??= new Map();
  session.workspaceBases.set(key, workspace.basePath);
  session.workspaceBase = workspace.basePath;
  return workspace;
}
const ExportFileArgs = AgentFileDownloadOptionsSchema.safeExtend({
  outputPath: z.string().min(1),
});

const ImportFileArgs = z
  .strictObject({
    action: z.enum([
      "stage-project",
      "stage-spice",
      "open-local",
      "import-cell",
      "inspect",
      "discard",
      "request-approval",
      "open",
    ]),
    path: z.string().min(1).optional(),
    rootPath: z.string().min(1).optional(),
    entryPath: z.string().min(1).optional(),
    includePaths: z.array(z.string().min(1)).max(23).optional(),
    namingProfile: z.enum(["native", "cadence-bang"]).optional(),
    modelTypes: AgentLocalModelTypesSchema.optional().describe(
      'For open-local, the device type of each model no delivered card declares, such as a foundry library\'s kept external: {"nch_mac":"nmos"}.',
    ),
    candidateId: z.string().min(1).optional(),
    background: z.boolean().optional(),
    rnlAppearance: AgentRnlAppearanceSchema.optional(),
    documentId: z
      .string()
      .min(1)
      .optional()
      .describe("For inspect, return this staged Cell as documentCode."),
    sourceDocumentId: z.string().min(1).optional(),
    targetDocumentId: z.string().min(1).optional(),
    mode: z.enum(["replace-body", "append"]).optional(),
    expectedStructureRevision: z.number().int().nonnegative().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .superRefine((value, context) => {
    if (value.rnlAppearance && value.action !== "open-local")
      context.addIssue({
        code: "custom",
        path: ["rnlAppearance"],
        message: "RNL appearance is only used for open-local",
      });
    const required =
      value.action === "stage-project"
        ? (["path"] as const)
        : value.action === "stage-spice" || value.action === "open-local"
          ? (["rootPath", "entryPath"] as const)
          : value.action === "import-cell"
            ? ([
                "candidateId",
                "sourceDocumentId",
                "targetDocumentId",
                "mode",
              ] as const)
            : (["candidateId"] as const);
    for (const field of required) {
      if (!value[field]) {
        context.addIssue({
          code: "custom",
          path: [field],
          message: `${field} is required for ${value.action}`,
        });
      }
    }
  });

const DocumentArgs = z.strictObject({
  documentId: z.string().min(1).optional(),
  refresh: z.boolean().optional(),
});
const VerifyArgs = DocumentArgs.extend({
  expectedNetlist: z
    .strictObject({
      text: z
        .string()
        .min(1)
        .max(2_200_000)
        .describe(
          "Structural SPICE reference, not a simulator deck. Comparison is read-only and optional.",
        ),
      cell: z
        .string()
        .min(1)
        .optional()
        .describe("Reference root Cell if more than one is present."),
      compare: z
        .strictObject({
          portOrder: z.boolean().optional(),
          parameters: z.boolean().optional(),
          bindings: z.boolean().optional(),
          declarations: z.boolean().optional(),
        })
        .optional()
        .describe(
          "Checks besides topology, each on unless false; topology is always compared.",
        ),
    })
    .optional(),
  details: z
    .boolean()
    .optional()
    .describe(
      "Include all endpoint/device differences. The default returns counts and inconclusive reasons.",
    ),
});

const StructuredResult = z
  .boolean()
  .optional()
  .describe("Read the result in structuredContent with a short text header.");
const EditDetail = z
  .enum(["compact", "full"])
  .optional()
  .describe(
    "Omit for an effect summary. compact keeps legacy lists. full returns the original edit evidence.",
  );
const InspectArgs = z.strictObject({
  structured: StructuredResult,
  documentId: z.string().min(1).optional(),
  drawingPresentation: z
    .boolean()
    .optional()
    .describe(
      "For an object or a document with detail:full, read body fills, supported symbols and effective drawing order.",
    ),
  refresh: z
    .boolean()
    .optional()
    .describe(
      "Default: reuse clean Snapshot. True: reread after external edits or to reconcile.",
    ),
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("document") }),
    z.strictObject({
      kind: z.literal("object"),
      id: z.string().min(1).optional(),
      name: z.string().min(1).optional(),
    }),
    z.strictObject({
      kind: z.literal("net"),
      id: z.string().min(1).optional(),
      name: z.string().min(1).optional(),
    }),
    z.strictObject({
      kind: z.literal("connectivity"),
      id: z.string().min(1).optional(),
      name: z.string().min(1).optional(),
    }),
    z.strictObject({ kind: z.literal("diagnostics") }),
    z.strictObject({
      kind: z.literal("pins"),
      instanceIds: z.array(z.string().min(1)).min(1).max(64),
    }),
    z.strictObject({
      kind: z.literal("geometry"),
      objectIds: z.array(z.string().min(1)).min(1).max(64),
      textBounds: z
        .boolean()
        .optional()
        .describe(
          "Also measure each annotation's drawn text: text.position (where its alignment end stands) and text.bounds",
        ),
    }),
    z.strictObject({
      kind: z.literal("region"),
      bbox: z
        .strictObject({
          x: z.number().int(),
          y: z.number().int(),
          width: z.number().int().positive(),
          height: z.number().int().positive(),
        })
        .describe(
          "Wires with a segment in or across it (id, Net, polyline) and Junctions in it, as delete-wires bbox takes them",
        ),
    }),
    z.strictObject({ kind: z.literal("activity") }),
    ReceiptTarget,
    z.strictObject({
      kind: z.literal("trace"),
      ...AgentSnapshotRequestSchema.shape.traceNet.unwrap().shape,
    }),
  ]),
  detail: z
    .enum(["compact", "parts", "full"])
    .optional()
    .describe(
      "Document targets only: compact summary (default); parts adds each part's id, name, symbol and position and each Net's id and name; full is the whole Snapshot.",
    ),
});

const ApplyActionsArgs = z.strictObject({
  structured: StructuredResult,
  dryRun: z.boolean().optional(),
  detail: EditDetail,
  mode: z.enum(["all", "each"]).optional(),
  documentId: z.string().min(1).optional(),
  actions: z.array(AuthoringActionSchema).min(1),
});

const ApplyEachActionsArgs = z.strictObject({
  structured: StructuredResult,
  dryRun: z.boolean().optional(),
  detail: EditDetail,
  mode: z.literal("each"),
  documentId: z.string().min(1).optional(),
  actions: z.array(z.unknown()).min(1),
});

const AdvancedTransactArgs = z.strictObject({
  structured: StructuredResult,
  detail: EditDetail,
  documentId: z.string().min(1).optional(),
  edits: z
    .array(z.unknown())
    .min(1)
    .optional()
    .describe(
      "Typed edits; exact fields: analog-canvas://contract/edits/{kind}.",
    ),
  structureEdits: z.array(z.unknown()).min(1).optional(),
  wireIntent: z
    .union([AgentWireIntentSchema, z.array(AgentWireIntentSchema).min(1)])
    .optional(),
  semanticIntent: AgentSemanticIntentSchema.optional(),
  command: AgentAuthoringCommandSchema.optional(),
  dryRun: z
    .boolean()
    .optional()
    .describe("Validate/plan only; no commit or revision change."),
});

const RenderArgs = z.strictObject({
  mode: z.enum(["formal", "diagnostics"]).optional(),
  bounds: z
    .strictObject({
      x: z.number().int(),
      y: z.number().int(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    })
    .optional(),
  documentId: z.string().min(1).optional(),
});

/**
 * A pins read by part ID, Reference or Cell Pin name (#1525). The editor's
 * projection takes IDs; what it does not know is resolved against the
 * Cell's Snapshot and read again, and whatever names no single part is
 * listed with its reason and the IDs it could mean, never dropped.
 */
async function inspectPins(
  session: ToolSessionState,
  requested: readonly string[],
  documentId?: string,
) {
  const first = await session.client.pinsSnapshot(requested, documentId);
  if (!first.missingInstanceIds.length) return first;
  const entry = await session.client.snapshot(first.documentId);
  const { ids, unresolved } = resolvePartNames(
    entry.snapshot.document,
    first.missingInstanceIds,
  );
  const wanted = [...new Set(Object.values(ids))];
  const second = wanted.length
    ? await session.client.pinsSnapshot(wanted, first.documentId)
    : null;
  const seen = new Set(first.instances.map((instance) => instance.id));
  return {
    ...(second ?? first),
    instances: [
      ...first.instances,
      ...(second?.instances ?? []).filter((instance) => !seen.has(instance.id)),
    ],
    missingInstanceIds: unresolved.map((item) => item.name),
    ...(wanted.length ? { resolvedNames: ids } : {}),
    ...(unresolved.length ? { unresolved } : {}),
  };
}

interface ToolEntry {
  definition: ContractTool;
  handle: (args: unknown, session: ToolSessionState) => Promise<unknown>;
}

function sessionHint(error: AgentSessionError, taskRef?: string) {
  if (error.nextAction) return error.nextAction;
  if (
    taskRef &&
    ["unrecoverable-credential", "editor-offline"].includes(error.category)
  )
    return "Call open_canvas with the same taskRef to check its binding.";
  if (
    [
      "CLAIM_ALREADY_REDEEMED",
      "CLAIM_ALREADY_USED",
      "SESSION_TAKEN_OVER",
    ].includes(error.code)
  )
    return "Check the original holder and tab. Resume only the intended saved connector with permission.";
  if (error.category === "unrecoverable-credential")
    return "call connect with a fresh claim code from the editor";
  if (error.category === "editor-offline")
    return "Ask the user to reopen the authorized Project.";
  return undefined;
}

function simulationRecovery(error: AgentSessionError, waiting: boolean) {
  if (error.category === "unrecoverable-credential") return "reauthorize";
  if (waiting) return "read-run";
  if (error.dispatch?.exactRetry) return "retry-same-request";
  if (error.dispatch && error.dispatch.state !== "not-dispatched")
    return "reconcile";
  if (
    error.httpStatus !== undefined &&
    (error.httpStatus >= 500 ||
      error.httpStatus === 429 ||
      error.httpStatus === 408)
  )
    return "retry-same-request";
  return error.category === "request-rejected" &&
    error.code !== "INVALID_RESPONSE"
    ? "fix-input"
    : "retry-same-request";
}

function operationError(
  error: unknown,
  input?: unknown,
  contract?: Record<string, unknown>,
  taskRef?: string,
): unknown {
  if (error instanceof CanvasTaskError)
    return { ok: false, error: error.toJSON() };
  if (error instanceof ContractQueryError)
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        recovery: "fix-input",
      },
    };
  if (error instanceof z.ZodError) {
    return {
      ok: false,
      error: {
        code: "INVALID_TOOL_INPUT",
        message: "Tool arguments do not match the input contract.",
        recovery: "fix-input",
        issues: inputIssues(error.issues, input, [], contract),
        details: inputIssueDetails(error.issues, input),
      },
    };
  }
  if (error instanceof AgentSessionError) {
    return {
      ok: false,
      error: error.toJSON(),
      hint: sessionHint(error, taskRef),
    };
  }
  return {
    ok: false,
    error: {
      code: "TOOL_FAILURE",
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

const ORIGINAL_TOOLS: readonly ToolEntry[] = [
  {
    definition: {
      name: "describe_tool",
      description: agentToolHelp["describe_tool"],
      get inputSchema() {
        return lazyContract(DescribeToolArgs);
      },
    },
    handle: async (args, session) => {
      const query = DescribeToolArgs.parse(args);
      if (query.resource || query.resources) {
        const resources = await import("./resources.js");
        if (!query.resource)
          return {
            resources: resources.listResourceEntries(),
            templates: resources.listResourceTemplates(),
          };
        try {
          return resources.resourcePage(
            query.resource,
            query.offset ?? 0,
            toolMode(session),
          );
        } catch {
          throw new ContractQueryError(
            "INVALID_RESOURCE",
            "Select a listed URI and its returned nextOffset.",
          );
        }
      }
      return query.editKind
        ? {
            contractVersion: AGENT_MCP_VERSION,
            editKind: query.editKind,
            inputSchema: editContract(query.editKind),
          }
        : describeToolContract(query, toolMode(session));
    },
  },
  {
    definition: {
      name: "open_canvas",
      description: agentToolHelp["open_canvas"],
      get inputSchema() {
        return lazyContract(OpenCanvasArgs);
      },
    },
    handle: async (args, session) => {
      const { approval, ...input } = (args ?? {}) as { approval?: unknown };
      const options = OpenCanvasArgs.parse(input);
      if (LegacyApproval.parse(approval) && !options.taskRef)
        options.newTask = true;
      if (!session.webTasks)
        throw new CanvasTaskError(
          "CANVAS_TASK_UNAVAILABLE",
          unavailableReason("local", "open_canvas")!,
        );
      return session.webTasks.open(options);
    },
  },
  {
    definition: {
      name: "connect",
      description: agentToolHelp["connect"],
      get inputSchema() {
        return lazyContract(ConnectArgs);
      },
    },
    handle: async (args, session) => {
      const parsed = ConnectArgs.parse(args ?? {});
      // Read beside pairing; it never rejects, so it never fails connect.
      const manifest = sessionMcpManifest(session.client, true);
      const report = await session.client.connect(parsed.claimCode);
      const release = adapterRelease(
        AGENT_MCP_VERSION,
        await manifest,
        mcpManifestUrl(session.client.apiBaseUrl),
      );
      if (release?.outdated) session.updates?.offered(release.latestVersion);
      const unsupportedEditKinds = report.capabilities.editKinds.filter(
        (kind) => {
          if (kind === "wire") return false;
          try {
            editContract(kind);
            return false;
          } catch (error) {
            if (
              error instanceof ContractQueryError &&
              error.code === "UNKNOWN_EDIT_CONTRACT"
            )
              return true;
            throw error;
          }
        },
      );
      // The edit kinds are most of the reply; a resume counts them and
      // names the call that lists them, which pairing already did (#1525).
      const { editKinds, ...summary } = report.capabilities;
      const detail =
        parsed.detail ?? (report.mode === "claimed" ? "full" : "summary");
      return {
        ok: true,
        // A local workspace is opened, never claimed or resumed from a site.
        mode:
          session.localMode === true
            ? session.localWorkspaceCreated
              ? "new"
              : "opened"
            : report.mode,
        site: siteBinding(session),
        ...(report.previousHolderPid
          ? { previousHolderPid: report.previousHolderPid }
          : {}),
        projectId: report.projectId,
        documentIds: report.documentIds,
        tokenExpiresAt: report.tokenExpiresAt,
        // The session's whole surface: granted scopes and every tool here.
        access: {
          scopes: report.scopes,
          tools: toolGroups(toolMode(session)),
        },
        // The Circuit resource's operations and edits, not the session's.
        capabilities:
          detail === "full"
            ? { resource: "circuit", ...report.capabilities }
            : {
                resource: "circuit",
                ...summary,
                editKindCount: editKinds.length,
                details: { tool: "connect", detail: "full" },
              },
        compatibility: {
          adapterVersion: AGENT_MCP_VERSION,
          ...(release ? { latestVersion: release.latestVersion } : {}),
          status: release?.outdated
            ? "outdated"
            : unsupportedEditKinds.length
              ? "partial"
              : "compatible",
          unsupportedEditKinds,
          ...(release?.outdated
            ? { upgrade: release.upgrade, message: release.message }
            : unsupportedEditKinds.length
              ? {
                  message:
                    "The Editor advertises edits absent from this adapter. Upgrade using this origin's /api/agent/mcp-manifest.json before using those edits; supported operations remain available.",
                }
              : {}),
        },
        projectRead: report.context ? "ready" : "not-read",
        ...(report.contextUnavailable
          ? {
              contextUnavailable: report.contextUnavailable,
              nextAction:
                report.contextUnavailable === "EDITOR_OFFLINE"
                  ? "The editor page is not connected. Read get_context with refresh:true once it is back. If the person closed it, ask for a new connection message."
                  : "Keep this pairing. Read get_context with refresh:true before editing.",
            }
          : {}),
        context: report.context,
        timing: report.timing,
      };
    },
  },
  {
    definition: {
      name: "disconnect",
      description: agentToolHelp["disconnect"],
      get inputSchema() {
        return lazyContract(z.strictObject({}));
      },
    },
    handle: async (_args, session) => {
      await session.client.disconnect();
      return {
        ok: true,
        state: "revoked",
        ...(session.taskRef
          ? {
              taskRef: session.taskRef,
              ended: "task",
              deviceTrust: "unchanged",
            }
          : { ended: "pairing" }),
        connector: "forgotten",
      };
    },
  },
  {
    definition: {
      name: "connection_status",
      description: agentToolHelp["connection_status"],
      get inputSchema() {
        return lazyContract(ConnectionStatusArgs.omit({ taskRef: true }));
      },
    },
    handle: async (args, session) => {
      const {
        refresh = true,
        update,
        taskRef,
      } = ConnectionStatusArgs.parse(args);
      // The one-click update (#2814) runs before the report it changes.
      const updated = update
        ? await session.updates?.update((manifest) =>
            rememberUpdateManifest(session.client, manifest),
          )
        : undefined;
      const task = taskRef ? session.webTasks?.observation(taskRef) : undefined;
      const client = taskRef
        ? task?.client
        : session.webTasks?.hasTasks
          ? undefined
          : session.client;
      // Only observe a task already owned by this process.
      const recent = client
        ?.timingsSince(Math.max(0, client.timingMark() - 5))
        .map(({ startedAtMs: _startedAtMs, ...request }) => request);
      // refresh:false stays local: only a manifest this session already read.
      const [status, manifest] = await Promise.all([
        client
          ?.observeStatus(refresh)
          .catch(() => ({ state: "unknown", lastErrorCode: null })),
        sessionMcpManifest(
          session.client,
          refresh && (!updated || updated.code === "LAUNCHER_ABSENT"),
          !!session.updates,
        ),
      ]);
      const release = adapterRelease(
        AGENT_MCP_VERSION,
        manifest,
        mcpManifestUrl(session.client.apiBaseUrl),
      );
      const runtimeUpdate = await session.updates?.report(release);
      return {
        ...status,
        ...(taskRef
          ? { taskRef, taskState: observedTaskState(task, status) }
          : session.webTasks?.hasTasks
            ? { taskState: "unselected" }
            : {}),
        ...(updated
          ? {
              update:
                updated.code === "LAUNCHER_ABSENT"
                  ? {
                      ...updated,
                      upgrade: release?.upgrade ?? {
                        manifestUrl: mcpManifestUrl(session.client.apiBaseUrl),
                      },
                    }
                  : updated,
            }
          : {}),
        runtime: {
          version: AGENT_MCP_VERSION,
          apiBaseUrl: session.client.apiBaseUrl,
          ...siteBinding(session),
          ...(release
            ? {
                latestVersion: release.latestVersion,
                status: release.outdated ? "outdated" : "current",
                ...(release.outdated
                  ? { upgrade: release.upgrade, message: release.message }
                  : {}),
              }
            : {}),
          ...(runtimeUpdate ? { update: runtimeUpdate } : {}),
        },
        ...(recent?.length ? { recentRequests: recent } : {}),
      };
    },
  },
  {
    definition: {
      name: "project_cells",
      description: agentToolHelp["project_cells"],
      get inputSchema() {
        return lazyContract(ProjectCellsArgs, true);
      },
    },
    handle: async (args, session) => {
      const parsed = ProjectCellsArgs.parse(args);
      if (parsed.action === "bind-workspace")
        return session.client.bindWorkspace(parsed.workspaceId);
      if (parsed.action === "workspace")
        return session.client.projectResource({
          apiVersion: AGENT_API_VERSION,
          requestId: crypto.randomUUID(),
          operation: "workspace",
          request: parsed.request,
        });
      if (parsed.action === "list-projects") {
        return session.client.projectResource({
          apiVersion: AGENT_API_VERSION,
          requestId: crypto.randomUUID(),
          operation: parsed.action,
        });
      }
      if (parsed.action === "list-cells") {
        return session.client.projectResource({
          apiVersion: AGENT_API_VERSION,
          requestId: crypto.randomUUID(),
          operation: parsed.action,
          cloudProjectId: parsed.cloudProjectId,
        });
      }
      const expectedStructureRevision =
        parsed.expectedStructureRevision ??
        (await session.client.snapshot(undefined, { refresh: true })).snapshot
          .project.structureRevision;
      return session.client.projectResource({
        apiVersion: AGENT_API_VERSION,
        requestId: crypto.randomUUID(),
        operation: parsed.action,
        cloudProjectId: parsed.cloudProjectId,
        sourceDocumentId: parsed.sourceDocumentId,
        expectedStructureRevision,
      });
    },
  },
  {
    definition: {
      name: "user_components",
      description: agentToolHelp["user_components"],
      get inputSchema() {
        return lazyContract(UserComponentsArgs, true);
      },
    },
    handle: async (args, session) => {
      const parsed = UserComponentsArgs.parse(args);
      if (parsed.request.action === "publish" && !parsed.request.visibility)
        return {
          ok: false,
          error: {
            code: "VISIBILITY_REQUIRED",
            message:
              "Choose public or private visibility before publishing a component.",
            recovery: "fix-input",
          },
        };
      return session.client.projectResource({
        apiVersion: AGENT_API_VERSION,
        requestId: parsed.requestId ?? crypto.randomUUID(),
        operation: "components",
        request: parsed.request,
      });
    },
  },
  {
    definition: {
      name: "gallery_circuits",
      description: agentToolHelp["gallery_circuits"],
      get inputSchema() {
        return lazyContract(GalleryCircuitsArgs, true);
      },
    },
    handle: async (args, session) => {
      const parsed = GalleryCircuitsArgs.parse(args);
      if (parsed.action === "list") {
        const { action: _action, ...listing } = parsed;
        return readGallery(session, {
          apiVersion: AGENT_API_VERSION,
          requestId: crypto.randomUUID(),
          operation: "list-gallery",
          includeSimulation: true,
          ...listing,
        });
      }
      if (parsed.action === "cite")
        return session.client.projectResource({
          apiVersion: AGENT_API_VERSION,
          requestId: crypto.randomUUID(),
          operation: "read-gallery-revision",
          galleryEntryId: parsed.galleryEntryId,
          revisionId: parsed.revisionId,
        });
      if (parsed.action === "feedback")
        return session.client.projectResource({
          apiVersion: AGENT_API_VERSION,
          requestId: crypto.randomUUID(),
          operation: "read-gallery-feedback",
          galleryEntryId: parsed.galleryEntryId,
        });
      if (parsed.action === "post-feedback") {
        const { action: _action, ...fields } = parsed;
        return session.client.projectResource({
          apiVersion: AGENT_API_VERSION,
          requestId: crypto.randomUUID(),
          operation: "post-gallery-feedback",
          ...fields,
        });
      }
      if (parsed.action === "open")
        return openGalleryEntry(
          session.client,
          parsed.galleryEntryId,
          parsed.background === true,
          parsed.test,
        );
      if (parsed.action === "publish" || parsed.action === "update") {
        const { action, ...fields } = parsed;
        return session.client.projectResource({
          apiVersion: AGENT_API_VERSION,
          requestId: crypto.randomUUID(),
          ...(action === "publish"
            ? { operation: "publish-gallery-entry", ...fields }
            : { operation: "update-gallery-entry", ...fields }),
        });
      }
      if (parsed.action === "insert") {
        const current =
          parsed.expectedRevision === undefined ||
          parsed.expectedStructureRevision === undefined
            ? (
                await session.client.snapshot(parsed.targetDocumentId, {
                  refresh: true,
                })
              ).snapshot
            : null;
        return session.client.projectResource({
          apiVersion: AGENT_API_VERSION,
          requestId: crypto.randomUUID(),
          operation: "insert-gallery-entry",
          galleryEntryId: parsed.galleryEntryId,
          ...(parsed.sourceDocumentId
            ? { sourceDocumentId: parsed.sourceDocumentId }
            : {}),
          targetDocumentId: parsed.targetDocumentId,
          position: parsed.position,
          expectedRevision:
            parsed.expectedRevision ?? current!.document.revision,
          expectedStructureRevision:
            parsed.expectedStructureRevision ??
            current!.project.structureRevision,
        });
      }
      const common = {
        apiVersion: AGENT_API_VERSION,
        requestId: crypto.randomUUID(),
        ...(parsed.netlistFormat === undefined
          ? {}
          : { netlistFormat: parsed.netlistFormat }),
        ...(parsed.namingProfile
          ? { namingProfile: parsed.namingProfile }
          : {}),
        ...(parsed.portCase ? { portCase: parsed.portCase } : {}),
      } as const;
      return parsed.action === "read"
        ? readGallery(session, {
            ...common,
            operation: "read-gallery-entry",
            ...(parsed.publicCard ? { publicCard: true } : {}),
            includeSimulation: true,
            galleryEntryId: parsed.galleryEntryId,
            ...(parsed.render ? { render: parsed.render } : {}),
          })
        : readGallery(session, {
            ...common,
            operation: "read-gallery-entries",
            includeSimulation: true,
            galleryEntryIds: parsed.galleryEntryIds,
          });
    },
  },
  {
    definition: {
      name: "project_code",
      description: agentToolHelp["project_code"],
      get inputSchema() {
        return lazyContract(ProjectCodeArgs, true);
      },
    },
    handle: async (args, session) => {
      const parsed = ProjectCodeArgs.parse(args);
      if (parsed.action === "read") {
        const result = await session.client.projectResource({
          apiVersion: AGENT_API_VERSION,
          requestId: crypto.randomUUID(),
          operation: "read-project-code",
        });
        return result.ok && result.operation === "read-project-code"
          ? {
              ...result,
              expectedProjectDigest: sha256(Buffer.from(result.projectCode)),
            }
          : result;
      }
      const { expectedStructureRevision, expectedProjectDigest } = parsed;
      return session.client.projectResource({
        apiVersion: AGENT_API_VERSION,
        requestId: crypto.randomUUID(),
        operation: "replace-project-code",
        projectCode: parsed.projectCode,
        expectedProjectDigest,
        expectedStructureRevision,
      });
    },
  },
  {
    definition: {
      name: "netlist_code",
      description: agentToolHelp["netlist_code"],
      get inputSchema() {
        return lazyContract(NetlistCodeArgs, true);
      },
    },
    handle: async (args, session) => {
      const parsed = NetlistCodeArgs.parse(args);
      const named = parsed.documentId ?? parsed.rootDocumentId;
      // An RNL file without a Cell named holds the whole Project.
      const documentId =
        named ??
        (parsed.action === "read" && parsed.rnl
          ? undefined
          : await session.client.resolveDocumentId());
      if (parsed.action === "read") {
        const result = await session.client.projectResource({
          apiVersion: AGENT_API_VERSION,
          requestId: crypto.randomUUID(),
          operation: "read-netlist",
          ...(parsed.format ? { format: parsed.format } : {}),
          ...(parsed.rnl ? { rnl: true } : {}),
          ...(parsed.process ? { process: parsed.process } : {}),
          ...(parsed.namingProfile
            ? { namingProfile: parsed.namingProfile }
            : {}),
          ...(parsed.portCase ? { portCase: parsed.portCase } : {}),
          ...(documentId ? { documentId } : {}),
        });
        return result.ok && result.operation === "read-netlist"
          ? { ...result, exportStatus: result.netlist.status }
          : result;
      }
      const expectedStructureRevision =
        parsed.expectedStructureRevision ??
        (await session.client.snapshot(undefined, { refresh: true })).snapshot
          .project.structureRevision;
      return session.client.projectResource({
        apiVersion: AGENT_API_VERSION,
        requestId: crypto.randomUUID(),
        operation: "replace-netlist",
        netlist: parsed.netlist,
        expectedStructureRevision,
        ...(parsed.format ? { format: parsed.format } : {}),
        ...(parsed.namingProfile
          ? { namingProfile: parsed.namingProfile }
          : {}),
        ...(parsed.portCase ? { portCase: parsed.portCase } : {}),
        ...(documentId ? { documentId } : {}),
      });
    },
  },
  {
    definition: {
      name: "simulation",
      description: agentToolHelp["simulation"],
      get inputSchema() {
        return lazyContract(SimulationArgs);
      },
    },
    handle: async (args, session) => {
      const parsed = SimulationArgs.parse(args);
      const { request, requestId, waitMs = 0, detail = "summary" } = parsed;
      const effectiveRequestId = requestId ?? crypto.randomUUID();
      let runId = "runId" in request ? request.runId : undefined;
      const { projectId, sessionId } = await session.client.status();
      const owner = { projectId, sessionId, ...session.client.readTarget };
      let waiting = false;
      try {
        const waitStarted = Date.now();
        const response = await session.client.simulationResource({
          ...request,
          ...(request.operation === "capabilities"
            ? { detail: request.detail ?? "summary" }
            : {}),
          ...(waitMs > 0 && ["run", "start", "read"].includes(request.operation)
            ? { waitMs }
            : {}),
          apiVersion: AGENT_API_VERSION,
          requestId: effectiveRequestId,
        });
        if (response.ok && "run" in response) runId = response.run.id;
        waiting = waitMs > 0 && response.ok && "run" in response;
        const remainingWaitMs = Math.max(
          0,
          waitMs - (Date.now() - waitStarted),
        );
        const observed = remainingWaitMs
          ? await waitForSimulation(session.client, response, remainingWaitMs)
          : response;
        const result = {
          ...observed,
          owner,
          ...(observed.requestId !== effectiveRequestId
            ? {
                observationRequestId: observed.requestId,
                requestId: effectiveRequestId,
              }
            : {}),
          ...(observed.ok && "batch" in observed
            ? batchObservation(observed.batch)
            : {}),
          ...(observed.ok && "run" in observed
            ? runObservation(observed.run, waitMs, observed.operation)
            : {}),
        };
        if (detail === "summary" && result.ok && "prepared" in result) {
          return { ...result, prepared: preparedSummary(result.prepared) };
        }
        if (detail === "summary" && result.ok && "batch" in result) {
          return {
            ...result,
            batch: {
              ...result.batch,
              items: result.batch.items.map((item) => ({
                ...item,
                prepared: preparedSummary(item.prepared),
              })),
            },
          };
        }
        if (
          detail === "summary" &&
          result.ok &&
          "run" in result &&
          result.run.details?.collection === "complete"
        ) {
          const { artifacts, catalog: _catalog, ...run } = result.run;
          return {
            ...result,
            runId,
            run: {
              ...run,
              projection: "summary",
              artifactCount: artifacts.length,
              fileMetadata: { operation: "catalog", runId: run.id },
            },
          };
        }
        return { ...result, ...(runId ? { runId } : {}) };
      } catch (error) {
        if (!(error instanceof AgentSessionError)) throw error;
        return {
          ok: false,
          requestId: effectiveRequestId,
          owner,
          ...(runId ? { runId } : {}),
          ...("batchId" in request
            ? {
                batchId: request.batchId,
                nextRequest: {
                  operation: "read-batch",
                  batchId: request.batchId,
                },
              }
            : {}),
          ...((waiting || request.operation === "read") && runId
            ? { nextRequest: { operation: "read", runId } }
            : {}),
          error: {
            ...error.toJSON(),
            stage: waiting ? "read" : request.operation,
            ...(error.httpStatus === undefined
              ? {}
              : { httpStatus: error.httpStatus }),
            recovery: simulationRecovery(error, waiting),
          },
        };
      }
    },
  },
  ...simulationAuthoringTools,
  {
    definition: {
      name: "simulation_files",
      description: agentToolHelp["simulation_files"],
      get inputSchema() {
        return lazyContract(SimulationFilesArgs);
      },
    },
    handle: async (args, session) => {
      const parsed = SimulationFilesArgs.parse(args);
      const { request, requestId, outputPath, basePath, detail, refresh } =
        parsed;
      if (request.action === "workspace") {
        // status() is a cached local observation, not a network lease refresh.
        const status = await session.client.status();
        if (status.sessionId && status.projectId) {
          try {
            return (await localWorkspace(session, basePath)).describe();
          } catch (error) {
            // Explicit old indexes are still inspectable, never writable or
            // silently attached to an identity they did not record.
            if (
              !basePath ||
              !(error instanceof Error) ||
              error.message !== "WORKSPACE_LEGACY_INDEX_READ_ONLY"
            )
              throw error;
            const legacy = await LocalWorkspace.inspect(basePath);
            if (legacy.projectIdentity !== null) throw error;
            return { ...legacy, legacyReadOnly: true };
          }
        }
        const path = basePath ?? session.workspaceBase;
        if (path) {
          try {
            const result = await LocalWorkspace.inspect(path);
            session.workspaceBase = result.basePath;
            return result;
          } catch (error) {
            if (
              !(error instanceof Error) ||
              error.message !== "WORKSPACE_NOT_FOUND"
            )
              throw error;
          }
        }
        return (await localWorkspace(session, basePath)).describe();
      }
      if (request.action === "sync" || request.action === "prepare-plot") {
        const response = await session.client.simulationMetadataResource(
          {
            apiVersion: AGENT_API_VERSION,
            requestId: requestId ?? crypto.randomUUID(),
            operation: "catalog",
            runId: request.runId,
          },
          { refresh },
        );
        if (!response.ok || !("catalog" in response)) return response;
        const workspace = await localWorkspace(session, basePath);
        if (request.action === "prepare-plot")
          return preparePlot(
            workspace,
            response.catalog,
            request,
            workspaceTransfer(session.client),
          );
        const result = await workspace.sync(
          response.catalog,
          workspaceTransfer(session.client),
          request.fileIds,
          { analysisIndex: request.analysisIndex, roles: request.roles },
        );
        const receipt =
          detail === "full" ? result : workspaceSyncReceipt(result);
        return {
          ...receipt,
          inputRevision: response.catalog.inputRevision,
          source: response.catalog.source,
          collection: response.catalog.collection,
          ...(request.preview
            ? { preview: await previewSignal(result.files, request.preview) }
            : {}),
        };
      }
      if (
        outputPath &&
        request.action !== "artifact" &&
        request.action !== "download"
      )
        return {
          ok: false,
          error: {
            code: "OUTPUT_REQUIRES_ARTIFACT",
            message: "outputPath is only used for artifact downloads",
            recovery: "fix-input",
          },
        };
      if (outputPath && request.action === "artifact" && request.offset !== 0)
        return {
          ok: false,
          error: {
            code: "EXPORT_REQUIRES_START",
            message: "A local export starts at offset 0",
            recovery: "fix-input",
          },
        };
      const response =
        request.action === "download" ||
        (outputPath && request.action === "artifact")
          ? await session.client.prepareArtifactDownload(
              request.artifactId,
              requestId,
              (await session.client.artifactTransferVersion()) === 2
                ? { consumerId: crypto.randomUUID() }
                : {},
            )
          : await session.client.fileResource({
              apiVersion: AGENT_API_VERSION,
              requestId: requestId ?? crypto.randomUUID(),
              operation: "simulation-input",
              input: request,
            });
      if (!response.ok || response.operation !== "simulation-input")
        return response;
      if (
        request.action === "artifact" &&
        response.result.ok &&
        "artifact" in response.result &&
        "nextOffset" in response.result
      ) {
        const { offset, nextOffset } = response.result;
        return {
          ...response.result,
          truncated: offset !== 0 || nextOffset !== null,
          evaluation: "not-evaluated",
        };
      }
      if (outputPath && response.result.ok && "download" in response.result) {
        const { artifact } = response.result;
        const transfer = workspaceTransfer(session.client, response);
        const saved = await downloadSimulationArtifact(
          artifact,
          outputPath,
          (offset) => transfer(artifact, offset),
        );
        await transfer.completed?.(artifact).catch(() => {});
        return saved;
      }
      if (
        !outputPath &&
        request.action === "download" &&
        response.result.ok &&
        "download" in response.result
      ) {
        const { artifact } = response.result;
        const workspace = await localWorkspace(session, basePath);
        return {
          ...(await workspace.download(
            artifact,
            workspaceTransfer(session.client, response),
          )),
          basePath: workspace.basePath,
          indexPath: workspace.indexPath,
        };
      }
      if (
        request.action === "update" &&
        response.result.ok &&
        "source" in response.result
      ) {
        // The editor's receipt is a strict published schema, so the client
        // checks what it saved, with the parser a run uses (#1398): a file
        // written whole from the request, a file an edit changed read back
        // once. A warning, not a refusal: the file is saved and the run
        // proceeds.
        const saved = new Map(
          request.writes.map(({ path, text }) => [path, text]),
        );
        for (const file of response.result.update?.files ?? []) {
          if (file.action === "removed" || saved.has(file.path)) continue;
          const text = await savedSourceText(
            session,
            request.owner,
            file.path,
            file.textDigest,
          );
          if (text !== undefined) saved.set(file.path, text);
        }
        const specWarnings = [...saved].flatMap(([path, text]) =>
          simulationSpecAnnotationDiagnostics(path, text).map(
            ({ sourceRef, message }) => ({
              path,
              line: sourceRef.start.line,
              message,
            }),
          ),
        );
        if (specWarnings.length) return { ...response.result, specWarnings };
      }
      return response.result;
    },
  },
  {
    definition: {
      name: "export_file",
      description: agentToolHelp["export_file"],
      get inputSchema() {
        return lazyContract(ExportFileArgs);
      },
    },
    handle: async (args, session) => {
      const receipt = await exportFile(
        session.client,
        ExportFileArgs.parse(args),
      );
      return session.taskRef
        ? { ...receipt, taskRef: session.taskRef }
        : receipt;
    },
  },
  {
    definition: {
      name: "review_delivery",
      description: agentToolHelp["review_delivery"],
      get inputSchema() {
        return lazyContract(LocalReviewDeliveryArgsSchema, true);
      },
    },
    handle: async (args, session) => {
      // Any task reads the Project its tab holds: a Web task, a trusted
      // one or a Claim-paired tab.
      LocalReviewDeliveryArgsSchema.parse(args ?? {});
      const receipt = await reviewDelivery(session.client);
      return session.taskRef
        ? { ...receipt, taskRef: session.taskRef }
        : receipt;
    },
  },
  {
    definition: {
      name: "import_file",
      description: agentToolHelp["import_file"],
      get inputSchema() {
        return lazyContract(ImportFileArgs);
      },
    },
    handle: async (args, session) => {
      const parsed = ImportFileArgs.parse(args);
      const reason = unavailableReason(
        toolMode(session),
        "import_file",
        parsed.action,
      );
      if (reason)
        throw new AgentSessionError(
          "WEBSITE_REQUIRED",
          reason,
          "request-rejected",
        );
      if (parsed.action === "open-local") {
        // A refusal keeps the usual error and recovery hint, and reports the
        // stages it ran.
        const timingMs = deliveryTiming();
        try {
          return await openLocalFile(
            session.client,
            {
              rootPath: parsed.rootPath!,
              entryPath: parsed.entryPath!,
              ...(parsed.background === undefined
                ? {}
                : { background: parsed.background }),
              ...(parsed.rnlAppearance
                ? { rnlAppearance: parsed.rnlAppearance }
                : {}),
              ...(parsed.modelTypes ? { modelTypes: parsed.modelTypes } : {}),
              ...(session.taskRef ? { taskRef: session.taskRef } : {}),
            },
            timingMs,
          );
        } catch (error) {
          return {
            ...(operationError(
              error,
              args,
              undefined,
              session.taskRef,
            ) as object),
            timingMs,
          };
        }
      }
      return importFile(
        session.client,
        parsed.action === "stage-project"
          ? { action: parsed.action, path: parsed.path! }
          : parsed.action === "stage-spice"
            ? {
                action: parsed.action,
                rootPath: parsed.rootPath!,
                entryPath: parsed.entryPath!,
                ...(parsed.namingProfile
                  ? { namingProfile: parsed.namingProfile }
                  : {}),
                ...(parsed.includePaths
                  ? { includePaths: parsed.includePaths }
                  : {}),
              }
            : parsed.action === "import-cell"
              ? {
                  action: parsed.action,
                  candidateId: parsed.candidateId!,
                  sourceDocumentId: parsed.sourceDocumentId!,
                  targetDocumentId: parsed.targetDocumentId!,
                  mode: parsed.mode!,
                  ...(parsed.expectedStructureRevision === undefined
                    ? {}
                    : {
                        expectedStructureRevision:
                          parsed.expectedStructureRevision,
                      }),
                  ...(parsed.expectedRevision === undefined
                    ? {}
                    : { expectedRevision: parsed.expectedRevision }),
                }
              : {
                  action: parsed.action,
                  candidateId: parsed.candidateId!,
                  ...(parsed.documentId
                    ? { documentId: parsed.documentId }
                    : {}),
                  ...(parsed.background === undefined
                    ? {}
                    : { background: parsed.background }),
                },
      );
    },
  },
  {
    definition: {
      name: "get_context",
      description: agentToolHelp["get_context"],
      get inputSchema() {
        return lazyContract(DocumentArgs);
      },
    },
    handle: async (args, session) => {
      const parsed = DocumentArgs.parse(args ?? {});
      const cached = session.client.cachedSnapshot(parsed.documentId);
      const state = await session.client.documentState(parsed.documentId, {
        refresh: parsed.refresh ?? false,
      });
      return {
        ...session.client.readTarget,
        projectId: state.projectId,
        structureRevision: state.structureRevision,
        scopes: session.client.grantedScopes,
        documentId: state.documentId,
        documentName: state.documentName,
        revision: state.revision,
        instanceCount: state.instanceCount,
        netCount: state.netCount,
        errors: state.counts.errors,
        warnings: state.counts.warnings,
        connection: session.client.connection.snapshot.state,
        fetchedAt:
          !parsed.refresh && cached && !cached.dirty
            ? cached.fetchedAt
            : Date.now(),
      };
    },
  },
  {
    definition: {
      name: "inspect",
      description: agentToolHelp["inspect"],
      get inputSchema() {
        return lazyContract(InspectArgs);
      },
    },
    handle: async (args, session) => {
      const parsed = InspectArgs.parse(args);
      if (
        parsed.drawingPresentation &&
        parsed.target.kind !== "object" &&
        !(parsed.target.kind === "document" && parsed.detail === "full")
      )
        return {
          error: {
            code: "INVALID_REQUEST",
            message:
              "drawingPresentation requires an object or a document with detail:full",
          },
        };
      if (parsed.target.kind === "receipt") {
        const read = await session.client.readReceipt(
          parsed.target.ref,
          parsed.documentId,
        );
        return read.ok ? receiptView(read.receipt, parsed.target) : read;
      }
      if (parsed.target.kind === "activity") {
        // The relay's record spans every process of the session; this
        // process's receipts add the edits it made itself.
        const relay = await session.client
          .relayActivity()
          .then((operations) => ({ operations }))
          .catch((error: unknown) => ({
            unavailable: error instanceof Error ? error.message : "unknown",
          }));
        const local = await session.client
          .recentTransactions()
          .then((transactions) => ({ transactions }))
          .catch((error: unknown) => ({
            transactions: [],
            receiptsUnavailable:
              error instanceof AgentSessionError
                ? error.code
                : "RECEIPT_UNAVAILABLE",
          }));
        return {
          session: relay,
          ...local,
          scope: "current-mcp-process",
        };
      }
      if (parsed.target.kind === "trace")
        return session.client.traceNet(
          {
            netId: parsed.target.netId,
            ...(parsed.target.hierarchyPath
              ? { hierarchyPath: parsed.target.hierarchyPath }
              : {}),
          },
          parsed.documentId,
        );
      if (parsed.target.kind === "pins")
        return inspectPins(
          session,
          parsed.target.instanceIds,
          parsed.documentId,
        );
      if (parsed.target.kind === "geometry")
        return session.client.geometrySnapshot(
          parsed.target.objectIds,
          parsed.documentId,
          parsed.target.textBounds ? { textBounds: true } : {},
        );
      if (parsed.target.kind === "diagnostics") {
        const state = await session.client.documentState(parsed.documentId, {
          refresh: parsed.refresh ?? false,
          diagnostics: "items",
        });
        const items = state.diagnostics ?? [];
        return {
          revision: state.revision,
          counts: state.counts,
          items,
        };
      }
      const entry = await session.client.snapshot(parsed.documentId, {
        refresh: parsed.refresh ?? false,
        ...(parsed.drawingPresentation ? { drawingPresentation: true } : {}),
      });
      switch (parsed.target.kind) {
        case "document":
          return inspectDocument(entry, parsed.detail ?? "compact");
        case "object": {
          const found = inspectObject(entry, parsed.target);
          const instance = entry.snapshot.document.instances.find(
            (candidate) => candidate.id === found.id,
          );
          if (!instance) return found;
          // A part's labels, for a move without a full read (#1518). The
          // editor lists them only when asked: released clients parse its
          // instance records strictly.
          return session.client
            .pinsSnapshot([instance.id], entry.documentId, {
              instanceLabels: true,
            })
            .then((pins) => ({
              ...found,
              annotations: pins.instances[0]?.annotations ?? [],
            }))
            .catch((error: unknown) => ({
              ...found,
              annotationsUnavailable:
                error instanceof Error ? error.message : "unknown",
            }));
        }
        case "net":
          return inspectNet(entry, parsed.target);
        case "connectivity":
          return inspectConnectivity(entry, parsed.target);
        case "region":
          return inspectRegion(entry, parsed.target.bbox);
      }
    },
  },
  {
    definition: {
      name: "search",
      description: agentToolHelp["search"],
      get inputSchema() {
        return lazyContract(SearchArgs);
      },
    },
    handle: async (args, session) => {
      return searchCircuit(session.client, SearchArgs.parse(args));
    },
  },
  {
    definition: {
      name: "apply_actions",
      description: agentToolHelp["apply_actions"],
      get inputSchema() {
        return lazyContract(ApplyActionsArgs);
      },
    },
    handle: async (args, session) => {
      const parsed =
        typeof args === "object" &&
        args !== null &&
        (args as { mode?: unknown }).mode === "each"
          ? ApplyEachActionsArgs.parse(args)
          : ApplyActionsArgs.parse(args);
      const report = await session.client.applyActions(parsed.actions, {
        dryRunOnly: parsed.dryRun ?? false,
        ...(parsed.mode ? { mode: parsed.mode } : {}),
        ...(parsed.documentId ? { documentId: parsed.documentId } : {}),
      });
      return editResult(report, parsed.detail, session);
    },
  },
  {
    definition: {
      name: "advanced_transact",
      description: agentToolHelp["advanced_transact"],
      get inputSchema() {
        return lazyContract(AdvancedTransactArgs);
      },
    },
    handle: async (args, session) => {
      const parsed = AdvancedTransactArgs.parse(args);
      const {
        documentId: _documentId,
        dryRun: _dryRun,
        detail: _detail,
        structured: _structured,
        ...payload
      } = parsed;
      const report = await session.client.advancedTransact(payload, {
        ...(parsed.documentId ? { documentId: parsed.documentId } : {}),
        ...(parsed.dryRun !== undefined ? { dryRun: parsed.dryRun } : {}),
      });
      return editResult(report, parsed.detail, session);
    },
  },
  {
    definition: {
      name: "verify",
      description: agentToolHelp["verify"],
      get inputSchema() {
        return lazyContract(VerifyArgs);
      },
    },
    handle: async (args, session) => {
      const client = session.client;
      const parsed = VerifyArgs.parse(args ?? {});
      const documentId = parsed.documentId;
      const before = client.cachedSnapshot(documentId);
      const fresh = await client.refreshSnapshot(documentId, {
        drawingPresentation:
          before?.snapshot.document.drawingOrder !== undefined,
      });
      const changed =
        before && before.documentId === fresh.documentId
          ? changedObjectIds(before.snapshot, fresh.snapshot)
          : [];
      const counts = diagnosticsCompact(fresh).counts;
      const { information, omitted } = verifyInformation(fresh);
      const project = fresh.snapshot.project;
      const comparison = parsed.expectedNetlist
        ? await compareExpectedNetlist(
            client,
            fresh.documentId,
            parsed.expectedNetlist,
            parsed.details,
            fresh.snapshot.document.netlist?.name,
            project,
          )
        : undefined;
      return {
        projectId: project.id,
        documentId: fresh.documentId,
        structureRevision: project.structureRevision,
        checks: {
          diagnostics: "fresh",
          reference:
            comparison?.exportStatus ?? comparison?.status ?? "not-run",
          simulation: "not-run",
        },
        revision: fresh.revision,
        ...counts,
        textOverlaps: summarizeTextOverlaps(fresh.diagnostics),
        ...(information.length ? { information } : {}),
        ...(omitted ? { informationOmitted: omitted } : {}),
        changedObjectIds: changed,
        ...(comparison ? { comparison } : {}),
      };
    },
  },
  {
    definition: {
      name: "render",
      description: agentToolHelp["render"],
      get inputSchema() {
        return lazyContract(RenderArgs);
      },
    },
    handle: async (args, session) => {
      const parsed = RenderArgs.parse(args);
      const documentId = await session.client.resolveDocumentId(
        parsed.documentId,
      );
      const response = await session.client.render({
        ...(parsed.mode ? { mode: parsed.mode } : {}),
        ...(parsed.bounds ? { bounds: parsed.bounds } : {}),
        documentId,
      });
      return response.artifact.mode === "formal"
        ? {
            ...response,
            png: await renderPng(session.client, documentId, parsed.bounds),
          }
        : response;
    },
  },
];

const TOOLS: readonly ToolEntry[] = [
  ...ORIGINAL_TOOLS,
  ...focusedTools(ORIGINAL_TOOLS, (name) => agentToolHelp[name]),
];

export function hasOperation(name: string): boolean {
  return TOOLS.some((t) => t.definition.name === name);
}

export function operationDefinitions(mode: ToolMode = "web"): ContractTool[] {
  return TOOLS.map(({ definition }) => {
    const result = structuredClone(definition);
    result.description = toolDescription(mode, result.name, result.description);
    if (mode === "web" && acceptsTaskRef(result.name))
      addTaskRef(result.inputSchema);
    return result;
  });
}

function acceptsTaskRef(name: string): boolean {
  return !["open_canvas", "connect", "describe_tool"].includes(name);
}

// A task reference is an envelope field, outside operation-specific arguments.
function addTaskRef(schema: Schema): void {
  if (schema.properties || schema.type === "object")
    schema.properties = {
      ...(schema.properties as Schema | undefined),
      taskRef: {
        type: "string",
        format: "uuid",
        description: "Task reference from open_canvas.",
      },
    };
  for (const key of ["oneOf", "anyOf"] as const)
    for (const branch of (schema[key] as Schema[] | undefined) ?? [])
      addTaskRef(branch);
}

/** Groups of the tools without a `circuit_` or `simulation` prefix. */
const TOOL_GROUP: Readonly<Record<string, string>> = {
  describe_tool: "session",
  connect: "session",
  open_canvas: "session",
  disconnect: "session",
  connection_status: "session",
  get_context: "circuit",
  inspect: "circuit",
  search: "circuit",
  apply_actions: "circuit",
  advanced_transact: "circuit",
  verify: "circuit",
  render: "circuit",
  project_cells: "project",
  project_code: "project",
  netlist_code: "project",
  gallery_circuits: "gallery",
  user_components: "components",
  export_file: "files",
  review_delivery: "files",
  import_file: "files",
};

/** Every offered tool, independently of the caller's current grants. */
export function toolGroups(mode: ToolMode = "web"): Record<string, string[]> {
  const groups: Record<string, string[]> = {};
  for (const {
    definition: { name },
  } of TOOLS) {
    if (unavailableReason(mode, name)) continue;
    const group =
      TOOL_GROUP[name] ??
      (name.startsWith("circuit_")
        ? "circuit"
        : name.startsWith("simulation")
          ? "simulation"
          : "other");
    (groups[group] ??= []).push(name);
  }
  return groups;
}

const registries = new Map<ToolMode, ToolContractRegistry>();
export function describeToolContract(
  query: z.infer<typeof DescribeToolArgs>,
  mode: ToolMode = "web",
) {
  DescribeToolArgs.parse(query);
  let registry = registries.get(mode);
  if (!registry) {
    registry = new ToolContractRegistry(
      operationDefinitions(mode),
      AGENT_MCP_VERSION,
      mode,
      FOCUSED_TOOLS,
    );
    registries.set(mode, registry);
  }
  return registry.describe(query);
}

/** On-demand complete input contract; dispatch still parses the original schema. */
export function toolInputSchema(
  name: string,
  mode: ToolMode = "web",
): Record<string, unknown> | undefined {
  const original = TOOLS.find((tool) => tool.definition.name === name)
    ?.definition.inputSchema;
  if (!original) return undefined;
  const schema = structuredClone(original);
  if (mode === "web" && acceptsTaskRef(name)) addTaskRef(schema);
  const reason = unavailableReason(mode, name);
  if (reason)
    schema.description = [reason, schema.description].filter(Boolean).join(" ");
  const compact = compactSchema(schema);
  return JSON.stringify(compact).length < JSON.stringify(schema).length
    ? compact
    : schema;
}

/** Marker for a tool that completed with a structured failure payload. */
export class ToolFailure {
  constructor(readonly value: unknown) {}
}

interface OperationOptions {
  reportStartup?: boolean;
  inlineReceipts?: boolean;
}

/** One execution boundary for both adapters. Results contain no protocol blocks. */
export async function executeOperation(
  name: string,
  args: unknown,
  session: OperationSession,
  options: OperationOptions = {},
): Promise<unknown> {
  const tool = TOOLS.find((entry) => entry.definition.name === name);
  if (!tool)
    return { ok: false, error: { code: "UNKNOWN_TOOL", message: name } };
  // Status accepts a Web task reference for observation only. It always runs on the process.
  if (
    name !== "connection_status" &&
    acceptsTaskRef(name) &&
    args &&
    typeof args === "object" &&
    "taskRef" in args
  ) {
    const { taskRef, ...input } = args;
    try {
      // JSON cannot pass undefined. An in-process caller may omit it that way.
      if (taskRef !== undefined) {
        const ref = TaskRef.parse(taskRef);
        if (!session.webTasks)
          throw new CanvasTaskError(
            "CANVAS_TASK_UNAVAILABLE",
            "This operation has no Web task session.",
          );
        if (name === "disconnect") z.strictObject({}).parse(input);
        return await session.webTasks.withSession(
          ref,
          (scoped) => invokeOperation(tool, input, scoped, options),
          name === "disconnect",
        );
      }
      args = input;
    } catch (error) {
      return operationError(error);
    }
  }
  if (
    name !== "open_canvas" &&
    name !== "describe_tool" &&
    name !== "connection_status" &&
    session.webTasks?.hasTasks
  )
    return operationError(
      new CanvasTaskError(
        "CANVAS_TASK_REQUIRED",
        "Pass the taskRef from open_canvas to work with its browser tab.",
      ),
    );
  return invokeOperation(tool, args, session, options);
}

async function invokeOperation(
  tool: ToolEntry,
  args: unknown,
  session: OperationSession,
  options: OperationOptions,
): Promise<unknown> {
  const { name } = tool.definition;
  const started = performance.now();
  // A session without a network client (offline discovery) has no hops.
  const mark = session.client?.timingMark?.();
  let result: unknown;
  let input: unknown = args ?? {};
  try {
    const source =
      FOCUSED_TOOLS.find((tool) => tool.name === name)?.source ?? name;
    if (source === "simulation" || source === "simulation_files")
      input = simulationArguments(
        input,
        source === "simulation" ? simulationEnvelopeFields : fileEnvelopeFields,
        source === "simulation" ? "operation" : "action",
      );
    const inline =
      options.inlineReceipts &&
      (source === "apply_actions" || source === "advanced_transact");
    result = await tool.handle(
      input,
      inline ? { ...session, inlineReceipts: true } : session,
    );
  } catch (error) {
    result = operationError(
      error,
      input,
      error instanceof z.ZodError ? tool.definition.inputSchema : undefined,
      session.taskRef,
    );
  }
  const requests = mark === undefined ? [] : session.client.timingsSince(mark);
  const previousWarning = session.timingWarning;
  if (requests.length) session.timingWarning = timingWarningCode(requests);
  return withTiming(
    result,
    performance.now() - started,
    requests,
    options.reportStartup === true,
    name,
    previousWarning,
  );
}

/** Legacy relay segment threshold; it includes completion, not only editor work. */
const SLOW_EDITOR_MS = 5000;

/** The timing warning these requests earn, if any. */
function timingWarningCode(
  requests: readonly AgentRequestTiming[],
): "SLOW_RELAY" | "EDITOR_BACKGROUND" | undefined {
  if (requests.some((request) => (request.relayMs ?? 0) > SLOW_EDITOR_MS))
    return "SLOW_RELAY";
  return requests.some((request) => request.editorVisibility === "hidden")
    ? "EDITOR_BACKGROUND"
    : undefined;
}

/**
 * Where a call's time went (#1227): the whole call, each request hop by hop
 * (relay forward, editor work and its tab's visibility), and for a one-shot
 * CLI process its startup before the first request, which a CPU-starved
 * host stretches. Visibility is an observation; latency warnings remain
 * neutral until the phase measurements identify a cause.
 */
export function withTiming(
  result: unknown,
  totalMs: number,
  requests: readonly AgentRequestTiming[],
  reportStartup: boolean,
  operation?: string,
  /** The warning the session's last timed call reported: shown only once. */
  previousWarning?: string,
): unknown {
  if (
    !requests.length ||
    typeof result !== "object" ||
    result === null ||
    Array.isArray(result)
  )
    return result;
  const slowest = Math.max(...requests.map((request) => request.relayMs ?? 0));
  const code = timingWarningCode(requests);
  return {
    ...result,
    timing: {
      totalMs: Math.round(totalMs),
      ...(operation ? { operation } : {}),
      ...(reportStartup ? { startupMs: requests[0]!.startedAtMs } : {}),
      ...(requests.length > 8
        ? {
            requestCount: requests.length,
            requestsOmitted: requests.length - 8,
          }
        : {}),
      requests: requests
        .slice(-8)
        .map(({ startedAtMs: _startedAtMs, ...request }) => request),
      // A standing warning shows once, then again only after it changed.
      ...(code && code !== previousWarning
        ? {
            warning: {
              code,
              message:
                code === "SLOW_RELAY"
                  ? `Relay forwarding and completion took ${Math.round(slowest / 1000)} s; inspect the phase timings to locate the delay. Tab visibility alone does not establish its cause.`
                  : "The Analog Canvas tab reported hidden while answering. This is a visibility observation, not a latency diagnosis.",
            },
          }
        : {}),
    },
  };
}
