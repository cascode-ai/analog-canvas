import {
  forgetDerivedDocument,
  resolveDocumentLogicalNets,
  resolveDocumentRoutingGeometry,
  sha256Hex,
} from "@icm/derived";
import { designNetlistNetNames } from "@icm/netlist";
import {
  actionRefusalNaming,
  planActions,
  type ActionPlan,
} from "./authoring-plan.js";
import { buildPlanningDocument } from "./authoring-helper.js";
import {
  executeTransaction,
  executeProjectTransaction,
  planWireBatch,
} from "@icm/edit-engine";
import type { SchematicEdit } from "@icm/edit-engine";
import {
  foldNetName,
  junctionElectricalEndpoints,
  routeElectricalConnections,
  routeEnd,
  type CircuitProject,
  type Point,
  type SchematicDocument,
} from "@icm/model";
import { buildSvgScene, renderDocumentSvg } from "@icm/render-svg";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  type SymbolResolver,
} from "@icm/symbols";

import { base64EncodeUtf8, utf8ByteLength } from "./platform.js";
import { addedAmbiguousJunctions } from "./diagnostics.js";
import {
  createDiagnosticReader,
  snapshotResolverSource,
} from "./diagnostic-reader.js";
import type {
  AgentHostSemanticIntentResult,
  AgentOperationHost,
} from "./host.js";
import { AgentCommandPlanningError } from "./host.js";
import { parseAgentCircuitRequest } from "./request-contract.js";
import {
  AGENT_API_VERSION,
  AGENT_SNAPSHOT_VERSION,
  AgentCircuitResponseSchema,
  AgentProjectStructureEditSchema,
  AgentSchematicEditSchema,
} from "./schema.js";
import type {
  AgentCircuitResponse,
  AgentDiagnostic,
  AgentDiff,
  AgentLimits,
  AgentFileResourceCapability,
  AgentPermissions,
  AgentRenderRequest,
  AgentSessionSnapshot,
  AgentSimulationResourceCapability,
  AgentProjectResourceCapability,
} from "./schema.js";
import { AgentAuthoringCommandSchema } from "./authoring-command.js";
import {
  buildCommittedProjectConnectivityIndex,
  traceHierarchyNet,
} from "@icm/derived";
import assembleAgentSessionSnapshot, {
  agentAnnotationTextMeasure,
  buildAgentBootstrapSnapshot,
  selectAgentGeometry,
  selectAgentInstances,
} from "./snapshot.js";
import { terminalConnectivity } from "./terminal-connectivity.js";
import { runActionCalls, runEachActionCall } from "./action-calls.js";
import { placedInstances } from "./placed-instances.js";
import { diagnosticCounts, diagnosticDeltaOf } from "./diagnostic-report.js";

const OPERATIONS = ["capabilities", "snapshot", "transact", "render"] as const;

/**
 * Advertise the typed edits the Agent can use. `wire` advertises the mutually-exclusive
 * high-level `wireIntent` transaction form, not a SchematicEdit member.
 */
export const AGENT_EDIT_KINDS = Object.freeze([
  ...AgentSchematicEditSchema.options.map((option) => option.shape.kind.value),
  "wire",
]);

const DEFAULT_AGENT_LIMITS: AgentLimits = {
  maxSnapshotBytes: 4_000_000,
  maxTransactionEdits: 256,
  maxRenderBytes: 1_000_000,
  maxRequestBytes: 256_000,
  changeHistoryEntries: 32,
};

export interface AgentDocumentStore {
  getDocument(documentId?: string): SchematicDocument;
  commitDocument(document: SchematicDocument): void;
  getProject?(): CircuitProject;
  commitProject?(project: CircuitProject): void;
}

export interface AgentCircuitServiceOptions {
  agentId: string;
  store: AgentDocumentStore;
  resolver: SymbolResolver;
  permissions: AgentPermissions;
  limits?: Partial<AgentLimits>;
  /** The IDs an action list makes; random unless a test fixes them. */
  allocateId?: (prefix: string) => string;
}

/**
 * Editor/browser host mode: the service reads the live Project/resolver and
 * dispatches `transact` through the host's unified controller/history path
 * (Agent rationale) instead of invoking `executeTransaction` + a private
 * commit. Use this in the browser; use {@link AgentCircuitServiceOptions} for
 * the in-process/loopback host.
 */
export interface AgentCircuitHostServiceOptions {
  agentId: string;
  host: AgentOperationHost;
  permissions: AgentPermissions;
  limits?: Partial<AgentLimits>;
  /** Advertised independently from the four Circuit operations. */
  fileResource?: AgentFileResourceCapability;
  /** The Simulation Resource sibling, advertised the same way. */
  simulationResource?: AgentSimulationResourceCapability;
  /** Cloud Project Cell discovery/import sibling. */
  projectResource?: AgentProjectResourceCapability;
  /** The IDs an action list makes; random unless a test fixes them. */
  allocateId?: (prefix: string) => string;
}

export interface AgentCircuitService {
  readonly limits: AgentLimits;
  handle(input: unknown): AgentCircuitResponse;
}

function errorResponse(
  apiVersion: typeof AGENT_API_VERSION,
  requestId: string,
  operation: "error" | "snapshot" | "transact" | "render",
  code: string,
  message: string,
  revision?: number,
  diagnostics: AgentDiagnostic[] = [],
): AgentCircuitResponse {
  return AgentCircuitResponseSchema.parse({
    apiVersion,
    requestId,
    operation,
    ok: false,
    ...(revision === undefined ? {} : { revision }),
    error: { code, message },
    diagnostics,
  });
}

function collectResolvedRoutes(
  document: SchematicDocument,
  resolver: SymbolResolver,
  changedObjectIds: readonly string[],
): Array<{ routeId: string; polyline: Point[] }> {
  if (changedObjectIds.length === 0 || document.routes.length === 0) return [];
  const changed = new Set(changedObjectIds);
  if (!document.routes.some((route) => changed.has(route.id))) return [];
  const routingGeometry = resolveDocumentRoutingGeometry(document, resolver);
  const result: Array<{ routeId: string; polyline: Point[] }> = [];
  for (const route of document.routes) {
    if (!changed.has(route.id)) continue;
    const polyline = routingGeometry.routes.get(route.id)?.centerline ?? null;
    if (polyline && polyline.length >= 2) {
      result.push({ routeId: route.id, polyline: [...polyline] });
    }
  }
  return result;
}

function agentEditCategory(
  kind: SchematicEdit["kind"],
): "geometry" | "connectivity" | "presentation" {
  switch (kind) {
    case "noop":
    case "add_instance":
    case "remove_instance":
    case "set_instance_symbol":
    case "place_instance":
    case "move_instance":
    case "rotate_instance":
    case "mirror_instance":
    case "move_junction":
    case "align_instances":
      return "geometry";
    case "patch_instance_netlist_parameters":
    case "set_instance_reference":
    case "set_instance_style_override":
    case "set_body_fill":
    case "reorder_drawing_objects":
    case "set_route_style_override":
    case "set_junction_style_override":
    case "set_object_document_style":
    case "set_instance_signal_flow_parameters":
      return "presentation";
    case "set_instance_netlist":
    case "migrate_label_signal":
    case "undo":
    case "redo":
    case "unplace_instance":
    case "clear_cell_drawing":
    case "reset_cell_placement":
    case "reset_cell_body":
    case "upsert_connectivity_evidence":
    case "remove_connectivity_evidence":
    case "set_property_terminal_net":
    case "set_instance_binding":
    case "bulk_patch_instance_netlist":
    case "create_cell_interface":
    case "add_cell_terminal":
    case "update_cell_terminal":
    case "remove_cell_terminal":
    case "reorder_cell_terminals":
    case "set_cell_formal_parameters":
      return "connectivity";
    case "set_route_path":
    case "route_orthogonal":
    case "add_junction":
    case "set_junction_signal":
    case "attach_endpoint_to_route":
    case "remove_junction":
    case "remove_route_geometry":
    case "cut_connection":
    case "connect_endpoints":
    case "create_base_net":
    case "add_power_rail":
    case "merge_nets":
    case "set_mos_bulk_defaults":
    case "reconcile_mos_bulk":
    case "clear_mos_bulk_default":
    case "disconnect_endpoint":
    case "add_no_connect":
    case "remove_no_connect":
    case "set_inductor_coupling":
    case "remove_inductor_coupling":
      return "connectivity";
    case "upsert_schematic_annotation":
    case "remove_schematic_annotation":
    case "upsert_drafting_object":
    case "remove_drafting_object":
    case "set_presentation_style":
    case "set_document_grid":
    case "set_cell_symbol_presentation":
    // Native array authoring plans this edit. The request schema owns direct edit exposure.
    case "set_instance_group":
    case "set_layout_group":
    case "remove_layout_group":
    case "set_layout_constraint":
    case "remove_layout_constraint":
      return "presentation";
  }
}

/**
 * Whether `edits` can introduce a new VISUAL_AMBIGUOUS_JUNCTION (a non-aggregate
 * Junction lying on a Route of another Net). Skips the preview dry-run when the
 * transaction cannot move or create any Route or Junction, or only places/moves
 * unwired instances (#2892).
 */
function mayAddAmbiguousJunctions(
  document: SchematicDocument,
  edits: readonly SchematicEdit[],
): boolean {
  const canHaveJunction =
    document.junctions.length > 0 ||
    edits.some(
      (edit) =>
        edit.kind === "add_junction" ||
        edit.kind === "route_orthogonal" ||
        edit.kind === "attach_endpoint_to_route" ||
        edit.kind === "add_power_rail" ||
        edit.kind === "undo" ||
        edit.kind === "redo",
    );
  if (!canHaveJunction) return false;
  const canHaveRoute =
    document.routes.length > 0 ||
    edits.some(
      (edit) =>
        edit.kind === "route_orthogonal" ||
        edit.kind === "add_power_rail" ||
        edit.kind === "set_route_path" ||
        edit.kind === "undo" ||
        edit.kind === "redo",
    );
  if (!canHaveRoute) return false;

  let wiredOrAnchoredInstances: Set<string> | undefined;
  const instanceTouchesRouting = (instanceId: string): boolean => {
    if (!wiredOrAnchoredInstances) {
      wiredOrAnchoredInstances = new Set<string>();
      for (const route of document.routes) {
        for (const endpoint of [
          route.start,
          routeEnd(route),
          ...routeElectricalConnections(route).flatMap(
            (edge) => edge.endpoints,
          ),
        ]) {
          if (endpoint.kind === "terminal") {
            wiredOrAnchoredInstances.add(endpoint.instanceId);
          }
        }
      }
      for (const junction of document.junctions) {
        if (junction.contactAnchor) {
          wiredOrAnchoredInstances.add(junction.contactAnchor.instanceId);
        }
        for (const item of junctionElectricalEndpoints(junction)) {
          if (item.endpoint.kind === "terminal") {
            wiredOrAnchoredInstances.add(item.endpoint.instanceId);
          }
        }
      }
    }
    return wiredOrAnchoredInstances.has(instanceId);
  };

  for (const edit of edits) {
    const category = agentEditCategory(edit.kind);
    if (category === "presentation") continue;
    // oxlint-disable-next-line typescript/switch-exhaustiveness-check -- remaining edit kinds conservatively check for ambiguous junctions
    switch (edit.kind) {
      case "noop":
      case "add_instance":
      case "remove_instance":
      case "unplace_instance":
      case "set_instance_netlist":
      case "set_instance_binding":
      case "bulk_patch_instance_netlist":
      case "set_property_terminal_net":
      case "set_mos_bulk_defaults":
      case "reconcile_mos_bulk":
      case "clear_mos_bulk_default":
      case "add_no_connect":
      case "remove_no_connect":
      case "set_inductor_coupling":
      case "remove_inductor_coupling":
      case "create_cell_interface":
      case "add_cell_terminal":
      case "update_cell_terminal":
      case "remove_cell_terminal":
      case "reorder_cell_terminals":
      case "set_cell_formal_parameters":
      case "create_base_net":
      case "remove_junction":
      case "remove_route_geometry":
        continue;
      case "move_instance":
      case "rotate_instance":
      case "mirror_instance":
      case "place_instance":
      case "set_instance_symbol":
        if (instanceTouchesRouting(edit.instanceId)) return true;
        continue;
      case "align_instances":
        if (edit.instanceIds.some(instanceTouchesRouting)) return true;
        continue;
      default:
        return true;
    }
  }
  return false;
}

export function agentEditPermissions(
  edit: SchematicEdit,
): readonly (keyof AgentPermissions["edit"])[] {
  const category = agentEditCategory(edit.kind);
  return edit.kind === "add_instance" && edit.instance.bodyFill
    ? [category, "presentation"]
    : [category];
}

function checkEditPermissions(
  edit: SchematicEdit,
  permissions: AgentPermissions["edit"],
) {
  const required = agentEditPermissions(edit);
  const denied = required.find((permission) => !permissions[permission]);
  return denied
    ? {
        code: "PERMISSION_DENIED",
        message: `${denied} edit permission is not granted`,
      }
    : null;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function renderArtifact(
  request: AgentRenderRequest,
  document: SchematicDocument,
  resolver: SymbolResolver,
  diagnostics: AgentDiagnostic[],
): { svg: string; diagnostics: AgentDiagnostic[] } {
  const options = request.bounds ? { bounds: request.bounds } : {};
  let svg = renderDocumentSvg(document, resolver, options);
  if (request.mode === "diagnostics") {
    const scene = buildSvgScene(document, resolver, options);
    const lines = diagnostics
      .slice(0, 20)
      .map(
        (item, index) =>
          `<text x="${scene.viewBox.x + 6}" y="${scene.viewBox.y + 16 + index * 14}">${escapeXml(`${item.severity.toUpperCase()} ${item.code}: ${item.objectIds?.join(", ") ?? ""}`)}</text>`,
      )
      .join("");
    svg = svg.replace(
      "</svg>",
      `<g data-layer="agent-diagnostics" fill="#b00020" font-family="sans-serif" font-size="10px">${lines}</g></svg>`,
    );
  }
  return { svg, diagnostics };
}

/**
 * An unnamed Net by the name the netlist writes it under, such as `net0`
 * (#2865), as a Snapshot Net ID; read once, when an action first asks.
 */
function unnamedNetsByExportedName(
  project: CircuitProject,
  document: SchematicDocument,
): (name: string) => string | undefined {
  let byName: Map<string, string> | undefined;
  return (name) => {
    if (!byName) {
      const unnamed = resolveDocumentLogicalNets(document).groups.filter(
        (group) => !group.name && group.baseNetIds[0],
      );
      const names = designNetlistNetNames(
        project,
        document.id,
        unnamed.map((group) => group.baseNetIds[0]!),
      );
      byName = new Map(
        unnamed.flatMap((group) => {
          const exported = names.get(group.baseNetIds[0]!);
          return exported ? [[foldNetName(exported), group.id]] : [];
        }),
      );
    }
    return byName.get(foldNetName(name));
  };
}

export function createAgentCircuitService(
  options: AgentCircuitServiceOptions | AgentCircuitHostServiceOptions,
): AgentCircuitService {
  const limits = { ...DEFAULT_AGENT_LIMITS, ...options.limits };
  const history: AgentDiff[] = [];
  let snapshotCache:
    | {
        project: CircuitProject | undefined;
        document: SchematicDocument;
        resolver: object;
        includeSourceSpans: boolean;
        instanceLabels: boolean;
        drawingPresentation: boolean;
        snapshot: AgentSessionSnapshot;
      }
    | undefined;
  let bootstrapSnapshotCache:
    | {
        project: CircuitProject | undefined;
        document: SchematicDocument;
        context: ReturnType<typeof buildAgentBootstrapSnapshot>;
      }
    | undefined;
  const diagnosticsFor = createDiagnosticReader();
  function snapshotFor(
    project: CircuitProject | undefined,
    document: SchematicDocument,
    resolver: SymbolResolver,
    includeSourceSpans: boolean,
    instanceLabels?: boolean,
    drawingPresentation?: boolean,
  ) {
    const symbols = snapshotResolverSource(project, document, resolver);
    const cached = snapshotCache;
    if (
      symbols &&
      cached?.resolver === symbols &&
      cached.project === project &&
      cached.document === document &&
      cached.includeSourceSpans === includeSourceSpans &&
      (instanceLabels === undefined ||
        cached.instanceLabels === instanceLabels) &&
      (drawingPresentation === undefined ||
        cached.drawingPresentation === drawingPresentation)
    )
      return cached.snapshot;
    const flags = {
      includeSourceSpans,
      instanceLabels: instanceLabels ?? false,
      drawingPresentation: drawingPresentation ?? false,
    };
    const snapshot = assembleAgentSessionSnapshot(
      {
        ...(project ? { project } : {}),
        document,
        resolver,
        ...flags,
      },
      diagnosticsFor,
    );
    snapshotCache = symbols
      ? { project, document, resolver: symbols, ...flags, snapshot }
      : undefined;
    return snapshot;
  }
  /** Planning reads instances/nets/annotations only; skip diagnostic sweeps. */
  function planningSnapshotFor(
    project: CircuitProject | undefined,
    document: SchematicDocument,
    resolver: SymbolResolver,
  ) {
    const symbols = snapshotResolverSource(project, document, resolver);
    const cached = snapshotCache;
    if (
      symbols &&
      cached?.resolver === symbols &&
      cached.project === project &&
      cached.document === document &&
      !cached.includeSourceSpans
    )
      return cached.snapshot;
    return assembleAgentSessionSnapshot(
      {
        ...(project ? { project } : {}),
        document,
        resolver,
        includeSourceSpans: false,
        instanceLabels: false,
        drawingPresentation: false,
      },
      () => [],
    );
  }
  const response = (input: unknown): AgentCircuitResponse =>
    AgentCircuitResponseSchema.parse(input);
  const useHost = "host" in options;
  const host = useHost
    ? (options as AgentCircuitHostServiceOptions).host
    : null;
  const fileResource = useHost
    ? (options as AgentCircuitHostServiceOptions).fileResource
    : undefined;
  const simulationResource = useHost
    ? (options as AgentCircuitHostServiceOptions).simulationResource
    : undefined;
  const projectResource = useHost
    ? (options as AgentCircuitHostServiceOptions).projectResource
    : undefined;
  const storeOptions = (
    useHost ? null : options
  ) as AgentCircuitServiceOptions | null;

  /** Whether a list's calls are running, which never split again. */
  let runningCalls = false;
  const allocateId =
    options.allocateId ??
    ((prefix: string) => `${prefix}-${crypto.randomUUID()}`);
  const service: AgentCircuitService = {
    limits,
    handle(input: unknown): AgentCircuitResponse {
      const parsed = parseAgentCircuitRequest(input);
      if (!parsed.success) {
        return parsed.response;
      }
      let request = parsed.data;
      const fail = (
        operation: "error" | "snapshot" | "transact" | "render",
        code: string,
        message: string,
        revision?: number,
        diagnostics: AgentDiagnostic[] = [],
      ) =>
        errorResponse(
          request.apiVersion,
          request.requestId,
          operation,
          code,
          message,
          revision,
          diagnostics,
        );
      if (request.operation === "capabilities") {
        const snapshotPermission = options.permissions.snapshot;
        const semanticControl = Boolean(
          options.permissions.semanticControl &&
          host?.semanticControlAvailable?.(),
        );
        const simulation =
          !simulationResource || request.includeRunRecord
            ? simulationResource
            : {
                ...simulationResource,
                operations: simulationResource.operations.filter(
                  (operation) => operation !== "record",
                ),
              };
        const productionPermissions = {
          ...options.permissions,
          snapshot: snapshotPermission,
          semanticControl,
        };
        return response({
          apiVersion: request.apiVersion,
          requestId: request.requestId,
          operation: "capabilities",
          ok: true,
          capabilities: {
            apiVersions: [AGENT_API_VERSION],
            snapshotVersions: [AGENT_SNAPSHOT_VERSION],
            operations: OPERATIONS,
            editKinds: [
              ...AGENT_EDIT_KINDS,
              ...((host?.getProject?.() ?? storeOptions?.store.getProject?.())
                ? AgentProjectStructureEditSchema.options.map(
                    (option) => option.shape.kind.value,
                  )
                : []),
            ],
            commandKinds: host?.planAuthoringCommand
              ? AgentAuthoringCommandSchema.options.map(
                  (option) => option.shape.kind.value,
                )
              : [],
            transactionForms: [
              "edits",
              "wireIntent",
              "structureEdits",
              ...(semanticControl ? ["semanticIntent"] : []),
              ...(host?.planAuthoringCommand ? ["command", "actions"] : []),
              // Not a form: a transact may ask for `placed` (#2697) or `each` (#2896).
              "placed",
              ...(host?.planAuthoringCommand && host?.atomically
                ? ["each"]
                : []),
            ],
            permissions: productionPermissions,
            limits,
            // `resources` exists only when the file sibling does: the schema
            // makes `file` its required member, so a simulation-only advert
            // has nowhere to go and would be a lie about what is reachable.
            ...(fileResource
              ? {
                  resources: {
                    file: fileResource,
                    ...(simulation ? { simulation } : {}),
                    ...(projectResource ? { project: projectResource } : {}),
                  },
                }
              : {}),
          },
        });
      }

      // Every stateful operation carries the selected documentId.
      const documentId = request.documentId!;
      const document = host
        ? host.getDocument(documentId)
        : storeOptions!.store.getDocument(documentId);
      if (!document || documentId !== document.id) {
        return fail(
          request.operation,
          "DOCUMENT_NOT_FOUND",
          `The service is not bound to Document ${documentId}`,
          document?.revision,
        );
      }
      const resolver = host ? host.getResolver() : storeOptions!.resolver;
      const project = host
        ? host.getProject?.()
        : storeOptions!.store.getProject?.();
      // In-process callers can edit a draft or a delegated catalog in place
      // between requests without advancing the Document revision.
      if (!snapshotResolverSource(project, document, resolver)) {
        forgetDerivedDocument(document);
        const stored = project?.documents.find(
          (cell) => cell.id === document.id,
        );
        if (stored && stored !== document) forgetDerivedDocument(stored);
      }

      if (request.operation === "snapshot") {
        if (!options.permissions.snapshot) {
          return fail(
            "snapshot",
            "PERMISSION_DENIED",
            "Snapshot permission is not granted",
            document.revision,
          );
        }
        if (
          ["bootstrap", "state", "folder-directory"].includes(
            request.projection ?? "full",
          ) &&
          (request.includeSourceSpans === true ||
            request.traceNet !== undefined)
        ) {
          return fail(
            "snapshot",
            "INVALID_REQUEST",
            "Lightweight Snapshot projections cannot include source spans or a Net trace; request the full projection",
            document.revision,
          );
        }
        if (
          request.diagnosticDetail !== undefined &&
          request.projection !== "state"
        ) {
          return fail(
            "snapshot",
            "INVALID_REQUEST",
            "diagnosticDetail applies only to the state projection",
            document.revision,
          );
        }
        if (
          (request.projection === "geometry") !==
            (request.geometryIds !== undefined) ||
          (request.projection === "geometry" &&
            (request.includeSourceSpans === true ||
              request.traceNet !== undefined))
        ) {
          return fail(
            "snapshot",
            "INVALID_REQUEST",
            "Geometry Snapshot requires geometryIds and cannot include source spans or a Net trace",
            document.revision,
          );
        }
        if (
          request.textBounds !== undefined &&
          request.projection !== "geometry"
        ) {
          return fail(
            "snapshot",
            "INVALID_REQUEST",
            "textBounds applies only to the geometry projection",
            document.revision,
          );
        }
        if (
          request.instanceLabels !== undefined &&
          request.projection !== undefined &&
          request.projection !== "full" &&
          request.projection !== "pins"
        ) {
          return fail(
            "snapshot",
            "INVALID_REQUEST",
            "instanceLabels applies only to the full and pins projections",
            document.revision,
          );
        }
        if (
          request.drawingPresentation !== undefined &&
          (request.projection ?? "full") !== "full"
        ) {
          return fail(
            "snapshot",
            "INVALID_REQUEST",
            "drawingPresentation applies only to the full projection",
            document.revision,
          );
        }
        if (
          (request.projection === "pins") !==
            (request.instanceIds !== undefined) ||
          (request.projection === "pins" &&
            (request.includeSourceSpans || request.traceNet))
        )
          return fail(
            "snapshot",
            "INVALID_REQUEST",
            "Pins Snapshot requires instanceIds and cannot include source spans or a Net trace",
            document.revision,
          );
        if (request.projection === "pins") {
          const instances = selectAgentInstances(
            {
              document,
              resolver,
              ...(project ? { project } : {}),
              instanceLabels: request.instanceLabels === true,
            },
            request.instanceIds!,
          );
          const found = new Set(instances.map((instance) => instance.id));
          const result = {
            apiVersion: request.apiVersion,
            requestId: request.requestId,
            operation: "snapshot" as const,
            ok: true as const,
            projection: "pins" as const,
            projectId: project?.id ?? `project-${document.id}`,
            structureRevision: project?.structureRevision ?? 0,
            documentId: document.id,
            revision: document.revision,
            instances,
            ...(document.mosBulkDefaults
              ? { mosBulkDefaults: document.mosBulkDefaults }
              : {}),
            missingInstanceIds: [...new Set(request.instanceIds!)].filter(
              (id) => !found.has(id),
            ),
          };
          if (utf8ByteLength(JSON.stringify(result)) > limits.maxSnapshotBytes)
            return fail(
              "snapshot",
              "SNAPSHOT_TOO_LARGE",
              "Pins Snapshot exceeds the response budget",
              document.revision,
            );
          return response(result);
        }
        if (request.projection === "geometry") {
          const selected = selectAgentGeometry(
            document,
            request.geometryIds!,
            request.textBounds
              ? agentAnnotationTextMeasure(document, resolver)
              : undefined,
          );
          const result = {
            apiVersion: request.apiVersion,
            requestId: request.requestId,
            operation: "snapshot" as const,
            ok: true as const,
            projection: "geometry" as const,
            projectId: project?.id ?? `project-${document.id}`,
            structureRevision: project?.structureRevision ?? 0,
            documentId: document.id,
            revision: document.revision,
            ...selected,
          };
          if (utf8ByteLength(JSON.stringify(result)) > limits.maxSnapshotBytes)
            return fail(
              "snapshot",
              "SNAPSHOT_TOO_LARGE",
              `Geometry Snapshot content exceeds ${limits.maxSnapshotBytes} bytes`,
              document.revision,
            );
          return response(result);
        }
        if (request.projection === "state") {
          const diagnostics = diagnosticsFor(project, document, resolver);
          const result = {
            apiVersion: request.apiVersion,
            requestId: request.requestId,
            operation: "snapshot" as const,
            ok: true as const,
            projection: "state" as const,
            projectId: project?.id ?? `project-${document.id}`,
            structureRevision: project?.structureRevision ?? 0,
            documentId: document.id,
            documentName: document.name,
            revision: document.revision,
            instanceCount: document.instances.length,
            netCount: document.nets.length,
            counts: diagnosticCounts(diagnostics),
            ...(request.diagnosticDetail === "items" ? { diagnostics } : {}),
          };
          if (utf8ByteLength(JSON.stringify(result)) > limits.maxSnapshotBytes)
            return fail(
              "snapshot",
              "SNAPSHOT_TOO_LARGE",
              `State Snapshot content exceeds ${limits.maxSnapshotBytes} bytes`,
              document.revision,
            );
          return response(result);
        }
        if (request.projection === "folder-directory") {
          const result = {
            apiVersion: request.apiVersion,
            requestId: request.requestId,
            operation: "snapshot" as const,
            ok: true as const,
            projection: "folder-directory" as const,
            projectId: project?.id ?? `project-${document.id}`,
            structureRevision: project?.structureRevision ?? 0,
            documentId: document.id,
            revision: document.revision,
            folders: (project?.simulationFolders ?? []).map((folder) => ({
              id: folder.id,
              name: folder.name,
              entry: folder.input.entry,
              circuitBindings: folder.input.circuitBindings,
            })),
          };
          if (utf8ByteLength(JSON.stringify(result)) > limits.maxSnapshotBytes)
            return fail(
              "snapshot",
              "SNAPSHOT_TOO_LARGE",
              `Folder directory exceeds ${limits.maxSnapshotBytes} bytes`,
              document.revision,
            );
          return response(result);
        }
        const includeSourceSpans = request.includeSourceSpans === true;
        if (includeSourceSpans && !options.permissions.sourceSpans) {
          return fail(
            "snapshot",
            "PERMISSION_DENIED",
            "Source-span permission is not granted",
            document.revision,
          );
        }
        if (request.projection === "bootstrap") {
          const cachedBootstrap = bootstrapSnapshotCache;
          const context =
            cachedBootstrap !== undefined &&
            cachedBootstrap.project === project &&
            cachedBootstrap.document === document
              ? cachedBootstrap.context
              : buildAgentBootstrapSnapshot({
                  ...(project ? { project } : {}),
                  document,
                });
          bootstrapSnapshotCache = { project, document, context };
          if (context.byteLength > limits.maxSnapshotBytes) {
            return fail(
              "snapshot",
              "SNAPSHOT_TOO_LARGE",
              `Bootstrap Snapshot content exceeds ${limits.maxSnapshotBytes} bytes`,
              document.revision,
            );
          }
          return response({
            apiVersion: request.apiVersion,
            requestId: request.requestId,
            operation: "snapshot",
            ok: true,
            projection: "bootstrap",
            revision: document.revision,
            context,
          });
        }
        const instanceLabels = request.instanceLabels === true;
        const drawingPresentation = request.drawingPresentation === true;
        const snapshot = snapshotFor(
          project,
          document,
          resolver,
          includeSourceSpans,
          instanceLabels,
          drawingPresentation,
        );
        if (snapshot.byteLength > limits.maxSnapshotBytes) {
          return fail(
            "snapshot",
            "SNAPSHOT_TOO_LARGE",
            `Snapshot content exceeds ${limits.maxSnapshotBytes} bytes`,
            document.revision,
          );
        }
        return response({
          apiVersion: request.apiVersion,
          requestId: request.requestId,
          operation: "snapshot",
          ok: true,
          revision: document.revision,
          snapshot,
          diagnostics: snapshot.document.diagnostics,
          ...(request.traceNet
            ? {
                trace: (() => {
                  if (!project) return null;
                  // A global trace reads child and global Nets outside the selected
                  // Cell. In-place working-copy edits may keep their revisions.
                  if (!snapshotResolverSource(project, document, resolver)) {
                    for (const cell of project.documents)
                      if (
                        cell !== document &&
                        !snapshotResolverSource(undefined, cell, resolver)
                      )
                        forgetDerivedDocument(cell);
                  }
                  const trace = traceHierarchyNet(
                    buildCommittedProjectConnectivityIndex(project, resolver),
                    document.id,
                    request.traceNet.netId,
                    undefined,
                    request.traceNet.hierarchyPath ?? [],
                  );
                  return trace
                    ? {
                        highlights: trace.highlights.map(
                          ({
                            documentId,
                            netId,
                            hierarchyPath,
                            routes,
                            junctions,
                            visibleEndpoints,
                          }) => ({
                            documentId,
                            netId,
                            hierarchyPath,
                            routes,
                            junctions,
                            visibleEndpoints,
                          }),
                        ),
                        hops: trace.hops,
                      }
                    : null;
                })(),
              }
            : {}),
        });
      }

      if (request.operation === "transact" && request.actions) {
        // The editor plans the list against the Document it holds, then
        // answers the one transaction it is.
        if (!host?.planAuthoringCommand)
          return fail(
            "transact",
            "COMMAND_HOST_REQUIRED",
            "This operation needs the live editor planning adapter",
            document.revision,
          );
        if (request.actionMode === "each" && !runningCalls) {
          const atomically = host.atomically?.bind(host);
          if (!atomically)
            return fail(
              "transact",
              "COMMAND_HOST_REQUIRED",
              "Best-effort action lists require an undo-grouping editor host",
              document.revision,
            );
          runningCalls = true;
          const kept = [...history];
          try {
            const answer = runEachActionCall({
              request: { ...request, actions: request.actions },
              host,
              atomically,
              handle: (input) => service.handle(input),
              diagnosticsFor,
              before: { project, document, resolver },
              semanticControlPermitted: Boolean(
                options.permissions.semanticControl,
              ),
            });
            if (
              !answer.ok ||
              request.dryRun ||
              (answer.operation === "transact" && !answer.applied)
            )
              history.splice(0, history.length, ...kept);
            return response(answer);
          } finally {
            runningCalls = false;
          }
        }
        // Planning a list that needs the Document reads it, as a Snapshot
        // would, so it needs the same permission.
        const snapshotDenied = new Error("Snapshot permission is not granted");
        let plan: ActionPlan;
        try {
          plan = planActions(request.actions, {
            allocateId,
            planningDocument: () => {
              if (!options.permissions.snapshot) throw snapshotDenied;
              return buildPlanningDocument({ project, document, resolver });
            },
            snapshot: () => {
              if (!options.permissions.snapshot) throw snapshotDenied;
              return planningSnapshotFor(project, document, resolver);
            },
            ...(project
              ? {
                  unnamedNetIdByExportedName: unnamedNetsByExportedName(
                    project,
                    document,
                  ),
                }
              : {}),
          });
        } catch (error) {
          if (error !== snapshotDenied) throw error;
          return fail(
            "transact",
            "PERMISSION_DENIED",
            snapshotDenied.message,
            document.revision,
          );
        }
        if (plan.kind === "refused")
          return response({
            apiVersion: request.apiVersion,
            requestId: request.requestId,
            operation: "transact",
            ok: false,
            // The revision the list was checked against, if it was.
            ...(plan.readSnapshot ? { revision: document.revision } : {}),
            error: {
              code: "ACTION_COMPILE_FAILED",
              message: plan.message,
              actionIndex: plan.actionIndex,
              actionKind: plan.actionKind,
              issues: plan.issues,
            },
            diagnostics: [],
          });
        // A list needing several transactions commits them as one Undo
        // step, all or nothing, where the host can group its history. Undo
        // and redo go alone; a call never splits again.
        const atomically = host.atomically?.bind(host);
        if (
          plan.kind === "split" &&
          atomically &&
          !runningCalls &&
          !plan.calls.some((call) =>
            call.actionKinds.some((kind) => kind === "undo" || kind === "redo"),
          )
        ) {
          if (
            plan.calls.some((call) => call.actionKinds.includes("focus")) &&
            !options.permissions.semanticControl
          )
            return fail(
              "transact",
              "PERMISSION_DENIED",
              "Semantic editor-control permission is not granted",
              document.revision,
            );
          runningCalls = true;
          // The parts a refused or dry-run list took back leave no entry.
          const kept = [...history];
          try {
            const answer = runActionCalls({
              request: { ...request, actions: request.actions },
              calls: plan.calls,
              initialRefusals: plan.initialRefusals,
              host,
              atomically,
              handle: (input) => service.handle(input),
              diagnosticsFor,
              before: { project, document, resolver },
            });
            if (!answer.ok || request.dryRun)
              history.splice(0, history.length, ...kept);
            return response(answer);
          } finally {
            runningCalls = false;
          }
        }
        if (plan.kind === "split")
          return response({
            apiVersion: request.apiVersion,
            requestId: request.requestId,
            operation: "transact",
            ok: false,
            revision: document.revision,
            error: {
              code: "ACTION_BATCH_NOT_ATOMIC",
              message: plan.message,
              calls: plan.calls,
              transactions: plan.transactions,
            },
            diagnostics: [],
          });
        // A list's focus steps change only the view, once it has committed
        // (#1517). Without the right to steer the view, nothing is sent.
        const focus = plan.focus ?? [];
        const dryRun = request.dryRun;
        const focusIndices = focus.length
          ? request.actions.flatMap((action, index) =>
              (action as { kind?: string } | null)?.kind === "focus"
                ? [index]
                : [],
            )
          : [];
        if (focus.length && !options.permissions.semanticControl)
          return fail(
            "transact",
            "PERMISSION_DENIED",
            "Semantic editor-control permission is not granted",
            document.revision,
          );
        /** Each focus step in order: the last shown, or the first refused. */
        const showFocus = () => {
          if (
            focus.length &&
            (!host.applySemanticIntent || !host.semanticControlAvailable?.())
          )
            return {
              ok: false as const,
              code: "VIEW_STEP_SKIPPED",
              focusStep: 0,
              message:
                "This Agent host does not provide a live editor control surface",
            };
          if (dryRun) return;
          let shown:
            Extract<AgentHostSemanticIntentResult, { ok: true }> | undefined;
          for (const [focusStep, intent] of focus.entries()) {
            const result = host.applySemanticIntent!({
              documentId,
              intent,
            });
            if (!result.ok) return { ...result, focusStep };
            shown = result;
          }
          return shown;
        };
        const semanticOf = (
          shown: Extract<AgentHostSemanticIntentResult, { ok: true }>,
        ) => ({
          kind: shown.kind,
          documentId: shown.documentId,
          objectIds: [...shown.objectIds],
          ...(shown.netId ? { netId: shown.netId } : {}),
        });
        if (plan.kind === "nothing") {
          const shown = showFocus();
          if (shown && !shown.ok) {
            const refusal = fail(
              "transact",
              shown.code,
              shown.message,
              document.revision,
            );
            if (!refusal.ok) {
              refusal.error.actionIndex = focusIndices[shown.focusStep];
              refusal.error.actionKind = "focus";
            }
            return refusal;
          }
          return response({
            apiVersion: request.apiVersion,
            requestId: request.requestId,
            operation: "transact",
            ok: true,
            applied: false,
            revision: document.revision,
            proposedRevision: document.revision,
            diff: {
              documentId,
              fromRevision: document.revision,
              toRevision: document.revision,
              editKinds: [],
              changedObjectIds: [],
            },
            terminalConnectivityChanged: false,
            diagnostics: runningCalls
              ? []
              : diagnosticsFor(project, document, resolver),
            diagnosticDelta: {
              added: [],
              removed: [],
              ...(request.diagnosticDeltaDetail === "compact"
                ? { removedIds: [] }
                : {}),
            },
            ...(shown ? { semantic: semanticOf(shown) } : {}),
          });
        }
        const { actions: _actions, actionMode: _actionMode, ...rest } = request;
        // A list that needs the Document is planned on the one held now and
        // committed in the same step. A list that goes through as it is
        // keeps its form's revision checks.
        const answer = service.handle({
          ...rest,
          ...(plan.readSnapshot
            ? {
                expectedRevision: document.revision,
                ...(project && rest.expectedStructureRevision !== undefined
                  ? { expectedStructureRevision: project.structureRevision }
                  : {}),
              }
            : {}),
          ...plan.payload,
        });
        if (answer.ok) {
          if (answer.operation === "transact") {
            // Only planning events carry the planner's item index. The compiler
            // maps that index past focus actions and grouped placements.
            for (const note of [
              ...answer.diagnostics,
              ...(answer.diagnosticDelta?.added ?? []),
            ]) {
              if (note.parameters?.eventIndex === undefined) continue;
              const actionIndex = plan.actionIndexOf([note]);
              if (actionIndex !== undefined)
                note.parameters.actionIndex = actionIndex;
            }
          }
          if (
            answer.operation !== "transact" ||
            !focus.length ||
            request.dryRun
          )
            return answer;
          const shown = showFocus();
          if (!shown || shown.ok)
            return response({
              ...answer,
              ...(shown ? { semantic: semanticOf(shown) } : {}),
            });
          // The edit stands; only the view did not follow it.
          const unshown: AgentDiagnostic = {
            code: shown.code,
            severity: "warning",
            parameters: {
              focusStep: shown.focusStep,
              actionIndex: focusIndices[shown.focusStep] ?? null,
            },
            message: `The edit committed; its focus was not shown: ${shown.message}`,
          };
          return response({
            ...answer,
            diagnostics: [...answer.diagnostics, unshown],
            ...(answer.diagnosticDelta
              ? {
                  diagnosticDelta: {
                    ...answer.diagnosticDelta,
                    added: [...answer.diagnosticDelta.added, unshown],
                  },
                }
              : {}),
          });
        }
        const firstNamed = answer.diagnostics.find(
          (diagnostic) =>
            typeof diagnostic.parameters?.actionIndex === "number",
        );
        const naming = actionRefusalNaming(plan, {
          message: answer.error.message,
          actionIndex: firstNamed?.parameters?.actionIndex as
            number | undefined,
          diagnostics: answer.diagnostics,
        });
        if (!naming) return answer;
        // The refusal names the action in the list it concerns.
        return response({
          ...answer,
          error: {
            ...answer.error,
            message: naming.message,
            actionIndex: naming.actionIndex,
            ...(naming.actionKind ? { actionKind: naming.actionKind } : {}),
          },
        });
      }

      if (request.operation === "transact") {
        let commandSourceActions: readonly number[] | undefined;
        // What the plan says beside its edits, reported as information.
        let commandNotes: AgentDiagnostic[] = [];
        const placedInstanceIds =
          request.command?.kind === "place-components"
            ? request.command.instances.map((instance) => instance.id)
            : null;
        if (request.command) {
          if (request.expectedRevision !== document.revision)
            return fail(
              "transact",
              "STALE_REVISION",
              "Refresh the document before planning",
              document.revision,
            );
          if (!host?.planAuthoringCommand)
            return fail(
              "transact",
              "COMMAND_HOST_REQUIRED",
              "This operation needs the live editor planning adapter",
              document.revision,
            );
          try {
            const planned = host.planAuthoringCommand(
              documentId,
              request.command,
            );
            commandSourceActions = planned.sourceActions;
            commandNotes = (
              "notes" in planned ? (planned.notes ?? []) : []
            ).map((note, eventIndex) => ({
              code: note.code,
              severity: "info" as const,
              message: note.message,
              objectIds: [...note.objectIds],
              parameters: { ...note.parameters, eventIndex },
            }));
            const { command: _command, ...base } = request;
            if ("structureEdits" in planned) {
              if (request.expectedStructureRevision === undefined)
                return fail(
                  "transact",
                  "EDIT_PRECONDITION",
                  "Structural commands require expectedStructureRevision",
                  document.revision,
                );
              request = planned.structureEdits.length
                ? { ...base, structureEdits: [...planned.structureEdits] }
                : { ...base, edits: [{ kind: "noop" }] };
            } else {
              // A completed convenience plan may have nothing left to do.
              // Do not synthesize a persisted noop/Undo entry for a repeat,
              // and never answer a bare ok: a caller learns that nothing
              // changed and that the drawing already is as asked (#1525).
              if (planned.edits.length === 0) {
                if (!commandNotes.length) {
                  const kinds =
                    request.command.kind === "batch"
                      ? [
                          ...new Set(
                            request.command.commands.map((item) => item.kind),
                          ),
                        ]
                      : [request.command.kind];
                  commandNotes = [
                    {
                      code: "NOTHING_CHANGED",
                      parameters: { eventIndex: 0 },
                      severity: "info",
                      message: `Nothing changed: the drawing is already as ${kinds.join(", ")} asks, so no edit or Undo step was made.`,
                      objectIds: [],
                    },
                  ];
                }
                return response({
                  apiVersion: request.apiVersion,
                  requestId: request.requestId,
                  operation: "transact",
                  ok: true,
                  applied: false,
                  revision: document.revision,
                  proposedRevision: document.revision,
                  diff: {
                    documentId,
                    fromRevision: document.revision,
                    toRevision: document.revision,
                    editKinds: [],
                    changedObjectIds: [],
                  },
                  terminalConnectivityChanged: false,
                  diagnostics: [
                    ...commandNotes,
                    ...(runningCalls
                      ? []
                      : diagnosticsFor(project, document, resolver)),
                  ],
                  diagnosticDelta: {
                    added: commandNotes,
                    removed: [],
                    ...(request.diagnosticDeltaDetail === "compact"
                      ? { removedIds: [] }
                      : {}),
                  },
                });
              }
              request = {
                ...base,
                edits: [...planned.edits],
              };
            }
          } catch (error) {
            const code = "EDIT_PRECONDITION";
            return fail(
              "transact",
              code,
              error instanceof Error ? error.message : String(error),
              document.revision,
              error instanceof AgentCommandPlanningError
                ? [
                    {
                      code,
                      severity: "error",
                      message: error.message,
                      path: ["actions", error.actionIndex],
                      parameters: { actionIndex: error.actionIndex },
                    },
                  ]
                : [],
            );
          }
        }
        if (
          request.edits?.some(
            (edit) => edit.kind === "undo" || edit.kind === "redo",
          )
        ) {
          if (!host)
            return fail(
              "transact",
              "HISTORY_CONTEXT_REQUIRED",
              "Undo/redo requires the editor's shared history",
              document.revision,
            );
          if (!Object.values(options.permissions.edit).every(Boolean))
            return fail(
              "transact",
              "PERMISSION_DENIED",
              "Shared history requires all edit permissions",
              document.revision,
            );
        }
        if (request.semanticIntent) {
          if (!options.permissions.semanticControl) {
            return fail(
              "transact",
              "PERMISSION_DENIED",
              "Semantic editor-control permission is not granted",
              document.revision,
            );
          }
          if (
            !host?.applySemanticIntent ||
            !host.semanticControlAvailable?.()
          ) {
            return fail(
              "transact",
              "SEMANTIC_CONTROL_UNAVAILABLE",
              "This Agent host does not provide a live editor control surface",
              document.revision,
            );
          }
          if (request.expectedRevision !== document.revision) {
            return fail(
              "transact",
              "STALE_REVISION",
              `Expected revision ${request.expectedRevision}, current revision is ${document.revision}`,
              document.revision,
            );
          }
          const semantic = request.dryRun
            ? undefined
            : host.applySemanticIntent({
                documentId: request.documentId,
                intent: request.semanticIntent,
              });
          if (semantic && !semantic.ok) {
            return fail(
              "transact",
              semantic.code,
              semantic.message,
              document.revision,
            );
          }
          const diagnostics = runningCalls
            ? []
            : diagnosticsFor(project, document, resolver);
          return response({
            apiVersion: request.apiVersion,
            requestId: request.requestId,
            operation: "transact",
            ok: true,
            applied: false,
            revision: document.revision,
            proposedRevision: document.revision,
            diff: {
              documentId: document.id,
              fromRevision: document.revision,
              toRevision: document.revision,
              editKinds: [],
              changedObjectIds: [],
            },
            diagnostics,
            ...(semantic
              ? {
                  semantic: {
                    kind: semantic.kind,
                    documentId: semantic.documentId,
                    objectIds: [...semantic.objectIds],
                    ...(semantic.netId ? { netId: semantic.netId } : {}),
                  },
                }
              : {}),
          });
        }
        if (request.structureEdits) {
          if (!project) {
            return fail(
              "transact",
              "PROJECT_CONTEXT_REQUIRED",
              "Structural edits require a Project-aware Agent host",
              document.revision,
            );
          }
          if (!options.permissions.edit.connectivity) {
            return fail(
              "transact",
              "PERMISSION_DENIED",
              "Structural edits require connectivity edit permission",
              document.revision,
            );
          }
          const nestedEdits = request.structureEdits.flatMap((edit) =>
            edit.kind === "transact_document" ? edit.edits : [],
          );
          for (const edit of nestedEdits) {
            const refusal = checkEditPermissions(
              edit,
              options.permissions.edit,
            );
            if (refusal) {
              return fail(
                "transact",
                refusal.code,
                refusal.message,
                document.revision,
              );
            }
          }
          const transaction = {
            transactionId: request.transactionId,
            projectId: project.id,
            expectedStructureRevision: request.expectedStructureRevision!,
            actor: { kind: "agent" as const, id: options.agentId },
            ...(request.dryRun === undefined ? {} : { dryRun: request.dryRun }),
            edits: request.structureEdits,
          };
          if (host && !host.dispatchProjectTransaction) {
            return fail(
              "transact",
              "PROJECT_COMMIT_UNAVAILABLE",
              "This Agent host cannot dispatch structural Project edits",
              document.revision,
            );
          }
          const result = host
            ? host.dispatchProjectTransaction!(transaction, document.id)
            : executeProjectTransaction(project, transaction);
          if (!result.ok) {
            return fail(
              "transact",
              result.error.code,
              result.error.message,
              document.revision,
              result.diagnostics.map((item) => {
                const projectEditIndex = item.parameters?.projectEditIndex;
                const outer =
                  typeof projectEditIndex === "number"
                    ? transaction.edits?.[projectEditIndex]
                    : undefined;
                const innerIndex =
                  item.path?.[0] === "edits" && typeof item.path[1] === "number"
                    ? item.path[1]
                    : undefined;
                const inner =
                  outer?.kind === "transact_document" &&
                  innerIndex !== undefined
                    ? outer.edits[innerIndex]
                    : undefined;
                const instanceIndex =
                  inner?.kind === "add_instance"
                    ? placedInstanceIds?.indexOf(inner.instance.id)
                    : undefined;
                const actionIndex =
                  typeof projectEditIndex === "number"
                    ? commandSourceActions?.[projectEditIndex]
                    : undefined;
                return {
                  code: item.code,
                  severity: item.severity,
                  message: item.message,
                  ...(item.objectIds ? { objectIds: [...item.objectIds] } : {}),
                  ...(item.path ? { path: [...item.path] } : {}),
                  parameters: {
                    ...item.parameters,
                    ...(instanceIndex !== undefined && instanceIndex >= 0
                      ? { instanceIndex }
                      : {}),
                    ...(actionIndex !== undefined ? { actionIndex } : {}),
                  },
                };
              }),
            );
          }
          if (result.applied && !useHost) {
            if (!storeOptions!.store.commitProject) {
              return fail(
                "transact",
                "PROJECT_COMMIT_UNAVAILABLE",
                "This Agent store cannot commit structural Project edits",
                document.revision,
              );
            }
            storeOptions!.store.commitProject(result.project);
          }
          const proposedDocument =
            result.proposedProject.documents.find(
              (item) => item.id === document.id,
            ) ??
            result.proposedProject.documents.find(
              (item) => item.id === result.proposedProject.topDocumentId,
            )!;
          const documentResults = result.documentResults.filter(
            (item) => item.ok,
          );
          const changedObjectIds = [
            ...new Set([
              ...result.changedDocumentIds,
              ...documentResults.flatMap((item) => item.diff.changedObjectIds),
            ]),
          ].sort();
          // A host's commit is read as every later read gets it, so they
          // reuse this report rather than evaluate the revision again (#2697).
          const liveProject = !request.dryRun && host?.getProject?.();
          const diagnostics = runningCalls
            ? []
            : liveProject && host
              ? diagnosticsFor(
                  liveProject,
                  host.getDocument(proposedDocument.id) ?? proposedDocument,
                  host.getResolver(),
                  true,
                )
              : diagnosticsFor(
                  result.proposedProject,
                  proposedDocument,
                  createProjectSymbolResolver(
                    result.proposedProject,
                    builtInSymbols,
                  ),
                  !request.dryRun,
                );
          const beforeProjectDiagnostics = runningCalls
            ? []
            : diagnosticsFor(
                project,
                document,
                liveProject && host
                  ? resolver
                  : createProjectSymbolResolver(project, builtInSymbols),
              );
          return response({
            apiVersion: request.apiVersion,
            requestId: request.requestId,
            operation: "transact",
            ok: true,
            applied: result.applied,
            revision: result.applied
              ? proposedDocument.revision
              : document.revision,
            proposedRevision: proposedDocument.revision,
            diff: {
              documentId: document.id,
              fromRevision: document.revision,
              toRevision: proposedDocument.revision,
              editKinds: request.structureEdits.map(
                (edit) => `project:${edit.kind}`,
              ),
              changedObjectIds,
            },
            // A planned command's notes, such as the markers a move carried
            // (#1531), reach a Project transaction's receipt too.
            diagnostics: [...commandNotes, ...diagnostics],
            // Both sides read with the same symbols, so only the change
            // shows.
            diagnosticDelta: diagnosticDeltaOf(
              beforeProjectDiagnostics,
              diagnostics,
              commandNotes,
              request.diagnosticDeltaDetail,
            ),
            ...(request.includePlaced && result.applied
              ? placedInstances(document, proposedDocument)
              : {}),
            projectStructure: {
              fromRevision: project.structureRevision,
              toRevision: result.proposedStructureRevision,
              changedDocumentIds: [...result.changedDocumentIds],
              documentIds: result.proposedProject.documents.map(
                (item) => item.id,
              ),
              topDocumentId: result.proposedProject.topDocumentId,
            },
          });
        }
        if (request.wireIntent) {
          if (
            !options.permissions.edit.geometry ||
            !options.permissions.edit.connectivity
          ) {
            return fail(
              "transact",
              "PERMISSION_DENIED",
              "Wire intent requires geometry and connectivity edit permissions",
              document.revision,
            );
          }
        }
        let refusedWire: number | undefined;
        const plannedWire = request.wireIntent
          ? planWireBatch(document, resolver, request.wireIntent, {
              keepClear: true,
              reportRoutes: true,
              onRefusal: (wireIndex) => {
                refusedWire = wireIndex;
              },
            })
          : null;
        if (typeof plannedWire === "string") {
          // The wire a batch refused, so the action list names its action.
          return fail(
            "transact",
            "EDIT_PRECONDITION",
            plannedWire,
            document.revision,
            refusedWire === undefined
              ? []
              : [
                  {
                    code: "EDIT_PRECONDITION",
                    severity: "error",
                    message: plannedWire,
                    path: ["wireIntent", refusedWire],
                    parameters: { wireIndex: refusedWire },
                  },
                ],
          );
        }
        // A tap moved onto the tap grid, a detour and what it went round,
        // and each crossing of another Net's wire are said in the receipt.
        if (plannedWire?.notes)
          commandNotes = plannedWire.notes.map((note, eventIndex) => ({
            code: note.code,
            severity: "info" as const,
            message: note.message,
            objectIds: [...note.objectIds],
            parameters: {
              eventIndex,
              ...(note.wireIndex === undefined
                ? {}
                : { wireIndex: note.wireIndex }),
              ...(note.routeId ? { routeId: note.routeId } : {}),
            },
          }));
        const edits = request.edits ?? plannedWire?.edits ?? [];
        for (const edit of edits) {
          const refusal = checkEditPermissions(edit, options.permissions.edit);
          if (refusal) {
            return fail(
              "transact",
              refusal.code,
              refusal.message,
              document.revision,
            );
          }
        }
        // Ambiguous intersections are rejected, not guessed (#1257). A
        // transaction that would leave a Junction on an unrelated Route,
        // where none sat before, is refused before it reaches the Document;
        // a dry run reports the same refusal.
        if (mayAddAmbiguousJunctions(document, edits)) {
          const preview = executeTransaction(
            document,
            {
              transactionId: `${request.transactionId}-ambiguity`,
              documentId: request.documentId,
              expectedRevision: request.expectedRevision,
              actor: { kind: "agent", id: options.agentId },
              dryRun: true,
              edits,
            },
            { symbolResolver: resolver },
          );
          const added = preview.ok
            ? addedAmbiguousJunctions(document, preview.document, resolver)
            : [];
          if (added.length)
            return fail(
              "transact",
              "EDIT_PRECONDITION",
              `This would put a Junction on a Route of another Net at ${added
                .map((item) =>
                  item.point ? `(${item.point.x},${item.point.y})` : "?",
                )
                .join(
                  ", ",
                )}, so the two Nets would read as joined (VISUAL_AMBIGUOUS_JUNCTION). Route the wire to meet its own Net elsewhere, or move the other wire first.`,
              document.revision,
              added,
            );
        }
        const result = host
          ? host.dispatchTransaction({
              transactionId: request.transactionId,
              documentId: request.documentId,
              expectedRevision: request.expectedRevision,
              actor: { kind: "agent", id: options.agentId },
              ...(request.expectedStructureRevision === undefined
                ? {}
                : {
                    expectedStructureRevision:
                      request.expectedStructureRevision,
                  }),
              ...(request.dryRun === undefined
                ? {}
                : { dryRun: request.dryRun }),
              edits,
            })
          : executeTransaction(
              document,
              {
                transactionId: request.transactionId,
                documentId: request.documentId,
                expectedRevision: request.expectedRevision,
                actor: { kind: "agent", id: options.agentId },
                ...(request.dryRun === undefined
                  ? {}
                  : { dryRun: request.dryRun }),
                edits,
              },
              {
                symbolResolver: resolver,
                ...(project
                  ? {
                      externalSubcircuitDefinitions:
                        project.externalSubcircuitDefinitions,
                    }
                  : {}),
              },
            );
        if (!result.ok) {
          const instanceIndexForPath = (
            path: readonly (string | number)[] | undefined,
          ): number | undefined => {
            const editIndex =
              path?.[0] === "edits" && typeof path[1] === "number"
                ? path[1]
                : undefined;
            const edit = editIndex === undefined ? undefined : edits[editIndex];
            const index =
              edit?.kind === "add_instance"
                ? placedInstanceIds?.indexOf(edit.instance.id)
                : undefined;
            return index !== undefined && index >= 0 ? index : undefined;
          };
          const placementOrigin = result.diagnostics.flatMap((item) => {
            const index = instanceIndexForPath(item.path);
            return index === undefined ? [] : [index];
          })[0];
          return fail(
            "transact",
            result.error.code,
            placementOrigin === undefined
              ? result.error.message
              : `instances[${placementOrigin}]: ${result.error.message}`,
            result.revision,
            result.diagnostics.map((item) => ({
              code: item.code,
              severity: item.severity,
              message: item.message,
              revision: result.revision,
              ...(item.objectIds ? { objectIds: [...item.objectIds] } : {}),
              ...(item.path ? { path: [...item.path] } : {}),
              ...(item.parameters ||
              commandSourceActions ||
              instanceIndexForPath(item.path) !== undefined
                ? {
                    parameters: {
                      ...item.parameters,
                      ...(item.path?.[0] === "edits" &&
                      typeof item.path[1] === "number" &&
                      commandSourceActions?.[item.path[1]] !== undefined
                        ? { actionIndex: commandSourceActions[item.path[1]]! }
                        : {}),
                      ...(instanceIndexForPath(item.path) === undefined
                        ? {}
                        : { instanceIndex: instanceIndexForPath(item.path)! }),
                    },
                  }
                : {}),
            })),
          );
        }
        // Undo/redo answers for the Cell the history step belonged to, which
        // need not be the requested one (#2292).
        const beforeDocument =
          result.document.id === document.id
            ? document
            : (project?.documents.find(
                (candidate) => candidate.id === result.document.id,
              ) ?? document);
        const beforeDiagnostics = runningCalls
          ? []
          : diagnosticsFor(project, beforeDocument, resolver);
        if (result.applied) {
          // The browser host commits through the controller/history dispatch;
          // only the in-process/loopback store commits independently here.
          if (!useHost) {
            storeOptions!.store.commitDocument(result.document);
          }
          history.push({
            ...result.diff,
            editKinds: [...result.diff.editKinds],
            changedObjectIds: [...result.diff.changedObjectIds],
          });
          if (history.length > limits.changeHistoryEntries) history.shift();
        }
        // Surface the actual stored geometry for Routes this transaction
        // touched, so a caller learns the post-normalization polyline (e.g.
        // after set_route_path collapses collinear bends) without a
        // fresh Snapshot. dryRun reports the proposed geometry the same way.
        const committedResolver =
          result.applied && host ? host.getResolver() : resolver;
        const resolvedRoutes = collectResolvedRoutes(
          result.document,
          committedResolver,
          result.diff.changedObjectIds,
        );
        const committedProject = result.applied
          ? host?.getProject?.()
          : undefined;
        const proposedProject =
          committedProject ??
          (project
            ? {
                ...project,
                documents: project.documents.map((candidate) =>
                  candidate.id === result.document.id
                    ? result.document
                    : candidate,
                ),
              }
            : undefined);
        // Read the Document the host committed, the one every later read
        // gets, so they reuse this report: the Edit Engine's equal copy is
        // another object and evaluated the same revision again (#2697).
        const diagnostics = runningCalls
          ? []
          : diagnosticsFor(
              proposedProject,
              (committedProject && host?.getDocument(result.document.id)) ||
                result.document,
              committedResolver,
              !request.dryRun,
            );
        return response({
          apiVersion: request.apiVersion,
          requestId: request.requestId,
          operation: "transact",
          ok: true,
          applied: result.applied,
          revision: result.revision,
          proposedRevision: result.proposedRevision,
          diff: result.diff,
          terminalConnectivityChanged:
            terminalConnectivity(beforeDocument) !==
            terminalConnectivity(result.document),
          ...(request.includePlaced && result.applied
            ? placedInstances(beforeDocument, result.document)
            : {}),
          ...(committedProject &&
          project &&
          committedProject.structureRevision !== project.structureRevision
            ? {
                projectStructure: {
                  fromRevision: project.structureRevision,
                  toRevision: committedProject.structureRevision,
                  documentIds: committedProject.documents.map(
                    (item) => item.id,
                  ),
                  topDocumentId: committedProject.topDocumentId,
                  changedDocumentIds: [
                    ...new Set(
                      [...project.documents, ...committedProject.documents].map(
                        (item) => item.id,
                      ),
                    ),
                  ],
                },
              }
            : {}),
          diagnostics: [...commandNotes, ...diagnostics],
          diagnosticDelta: diagnosticDeltaOf(
            beforeDiagnostics,
            diagnostics,
            commandNotes,
            request.diagnosticDeltaDetail,
          ),
          ...(resolvedRoutes.length === 0 ? {} : { resolvedRoutes }),
        });
      }

      if (!options.permissions.render) {
        return fail(
          "render",
          "PERMISSION_DENIED",
          "Render permission is not granted",
          document.revision,
        );
      }
      try {
        const rendered = renderArtifact(
          request,
          document,
          resolver,
          diagnosticsFor(project, document, resolver),
        );
        const byteLength = utf8ByteLength(rendered.svg);
        if (byteLength > limits.maxRenderBytes) {
          return fail(
            "render",
            "RENDER_TOO_LARGE",
            `Render artifact exceeds ${limits.maxRenderBytes} bytes`,
            document.revision,
          );
        }
        return response({
          apiVersion: request.apiVersion,
          requestId: request.requestId,
          operation: "render",
          ok: true,
          revision: document.revision,
          artifact: {
            mediaType: "image/svg+xml",
            encoding: "base64",
            data: base64EncodeUtf8(rendered.svg),
            sha256: sha256Hex(rendered.svg),
            byteLength,
            mode: request.mode,
          },
          diagnostics: rendered.diagnostics,
        });
      } catch (error) {
        return fail(
          "render",
          "RENDER_FAILED",
          error instanceof Error ? error.message : String(error),
          document.revision,
        );
      }
    },
  };
  return service;
}
