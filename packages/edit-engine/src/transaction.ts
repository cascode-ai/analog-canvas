import { selectWireSubgraph } from "./wire-subgraph.js";
import {
  createTransactionDraft,
  recordTransactionDraftWork,
} from "./local-transaction-draft.js";
import {
  cellSymbolArtworkIssues,
  equalJsonValue,
  isValidatedCell,
  parseOwnedDocument,
  prepareOwnedDocument,
  projectCellInterface,
  routeEnd,
  routeEndpoints,
  SchematicDocumentSchema,
  parseRoutingDocument,
  prepareWireCell,
  resolveDrawingOrder,
} from "@icm/model";
import type { SchematicDocument } from "@icm/model";
import {
  CAN_WRITE_MOS_PLACEMENT_DEFAULTS,
  needsAuthoredGlobalNetWriter,
  needsAuthoredPinOrderWriter,
  needsNetlistSettingsWriter,
  usesNetlistSettings,
  CAN_WRITE_NETLIST_SETTINGS,
  ProjectWriterNotActiveError,
  needsMosPlacementDefaultsWriter,
} from "@icm/project-protocol";
import { scalarRenameGroup, renameCanAffectRoute } from "./scalar-rename.js";
import { applyLabelSignalMigration } from "./label-signal-migration.js";
import { diffDocumentObjectIds } from "./history.js";
import {
  deriveInternalGroupSelection,
  endpointKey,
  logicalNetContractIssueKey,
  validateLogicalNetContract,
} from "@icm/derived";
import { EditTransactionSchema, type EditTransaction } from "./edit-schema.js";
import {
  rebuildEditedConnectivity,
  reconcileCutPropertyTerminals,
  type CutPropertyGroup,
} from "./transaction-connectivity-rebuild.js";
import { readRouteEdits } from "./transaction-route-edits.js";
import {
  affectedConductorNetIds,
  normalizeSameNetConductorTopology,
} from "./conductor-topology.js";
import {
  prepareRoutePathRead,
  routingEndpointLookup,
} from "./route-path-read.js";
import {
  followNetLabelsOnChangedRoutes,
  followRouteMarkersOnChangedRoutes,
  remapRouteMarkersAfterSplit,
  remapNetLabelsAfterSplit,
} from "./transaction-route-annotation-follow.js";
import {
  captureNetLabelRouteAnchors,
  captureRouteMarkerAnchors,
} from "./transaction-route-annotations.js";
import {
  applyInstancesRouteFollow,
  carryTranslatedRouteComponents,
  splitRoute,
} from "./transaction-route-follow.js";
import {
  reconcileTransformDirectContacts,
  transformMaySeparateDirectContact,
} from "./transaction-direct-contact.js";
import {
  newlyTouchedRouteEndpoints,
  nextPhysicalContactOperation,
} from "./transaction-connectivity-normalizer.js";
import { slideDraftTapsOffRails } from "./rail-tap-slide.js";
import { applyCellResetEdit } from "./transaction-cell-reset.js";
import { retireRedundantNetLabelsForAddedCellTerminals } from "./redundant-port-net-label.js";
import {
  applyCellInterfaceEdit,
  inheritCellPortFormatting,
} from "./transaction-cell-interface.js";
import { applyInstanceLifecycleEdit } from "./transaction-instance-lifecycle.js";
import {
  applyInstanceNetlistEdit,
  createReferenceValidationCache,
} from "./transaction-instance-netlist.js";
import { applyPropertyTerminalEdit } from "./transaction-property-terminal.js";
import { applyInstanceSignalFlowEdit } from "./transaction-instance-signal-flow.js";
import { applyInstanceStyleOverrideEdit } from "./transaction-instance-style.js";
import { applyDrawingPresentationEdit } from "./transaction-drawing-presentation.js";
import { applyInstanceTransformEdit } from "./transaction-instance-transform.js";
import { applyMosBulkEdit } from "./transaction-mos-bulk.js";
import { applyNetPowerEdit } from "./transaction-net-power.js";
import { applyRouteGeometryEdit } from "./transaction-route-geometry.js";
import { applyRouteStyleOverrideEdit } from "./transaction-route-style.js";
import {
  applyJunctionStyleOverrideEdit,
  followStyledContactJunctions,
  reconcileJunctionContactAnchors,
} from "./transaction-junction-style.js";
import { applyObjectDocumentStyleEdit } from "./transaction-object-document-style.js";
import { applyRouteTopologyEdit } from "./transaction-route-topology.js";
import {
  captureKeptRouteEnds,
  displacedRouteEndMessage,
  findDisplacedRouteEnd,
} from "./authored-route-ends.js";
import { moveFreeNetLabelsWithJunctions } from "./junction-label-follow.js";
import { applyPresentationLayoutEdit } from "./transaction-presentation-layout.js";
import { applyInductorCouplingEdit } from "./transaction-inductor-coupling.js";
import { fitReviewedSizes } from "./transaction-reviewed-size.js";
import {
  mergeBaseNets,
  physicalContactPointKey,
  preferredPhysicalMergeTarget,
  pruneUnreachableLocalNet,
  reconcileMosBulkAfterConnectivity,
  removeNoConnectForEndpoint,
  retargetConnectivityEvidenceOwner,
  revokeInvalidatedSupplyBulkDefaults,
  uniquePhysicalContactId,
} from "./transaction-connectivity.js";
import {
  addEndpointToNet,
  endpointOwnerNetId,
  routeRelatedObjectIds,
  routeIsProtected,
  sameResolvedRoutePoints,
  validateRoute,
} from "./transaction-routing.js";
import {
  gridAlignmentDiagnostics,
  isHistoryEdit,
  schemaDiagnostics,
} from "./transaction-preflight.js";
import {
  rejectTransaction,
  type EditDiagnostic,
  type EditDiff,
  type EditErrorCode,
  type EditExecutionContext,
  type EditTransactionResult,
  type RejectedTransaction,
} from "./transaction-result.js";

export * from "./edit-schema.js";
export * from "./transaction-result.js";
import { reusePreparedTransaction } from "./prepared-transaction.js";

export function executeTransaction(
  document: SchematicDocument,
  input: EditTransaction | unknown,
  context: EditExecutionContext = {},
  readMembership?: Parameters<typeof parseRoutingDocument>[1],
): EditTransactionResult {
  return applyTransaction(
    document,
    input,
    context,
    readMembership,
    context.resultOwnership === "owned",
  );
}

/** Owned candidates are consumed only by synchronous Canvas preparation. */
export function applyTransaction(
  document: SchematicDocument,
  input: unknown,
  context: EditExecutionContext,
  readMembership: Parameters<typeof parseRoutingDocument>[1] | undefined,
  keepOwned: boolean,
  changedNetIds?: Set<string>,
): EditTransactionResult {
  const parsed = EditTransactionSchema.safeParse(input);
  if (!parsed.success) {
    return rejectTransaction(
      document,
      "INVALID_TRANSACTION",
      "Transaction schema validation failed",
      schemaDiagnostics(parsed.error, "INVALID_TRANSACTION"),
    );
  }

  const transaction = parsed.data;
  if (transaction.documentId !== document.id) {
    return rejectTransaction(
      document,
      "DOCUMENT_MISMATCH",
      `Transaction targets ${transaction.documentId}, but the open Document is ${document.id}`,
    );
  }
  if (transaction.expectedRevision !== document.revision) {
    return rejectTransaction(
      document,
      "STALE_REVISION",
      `Expected revision ${transaction.expectedRevision}, actual revision ${document.revision}`,
    );
  }
  if (transaction.edits.some(isHistoryEdit)) {
    return rejectTransaction(
      document,
      "HISTORY_CONTEXT_REQUIRED",
      "Undo and redo require a Document History session",
    );
  }
  // Bulk reconciliation also runs when installing a Project for viewing.
  if (
    (needsNetlistSettingsWriter(document) ||
      needsAuthoredGlobalNetWriter(document) ||
      needsAuthoredPinOrderWriter(document)) &&
    transaction.edits.some((edit) => edit.kind !== "reconcile_mos_bulk")
  )
    return rejectTransaction(
      document,
      "EDIT_PRECONDITION",
      new ProjectWriterNotActiveError().message,
    );
  if (
    !CAN_WRITE_NETLIST_SETTINGS &&
    transaction.edits.some((edit) => {
      const netlist =
        edit.kind === "add_instance"
          ? edit.instance.netlist
          : edit.kind === "set_instance_netlist"
            ? edit.netlist
            : undefined;
      return usesNetlistSettings(netlist);
    })
  )
    return rejectTransaction(
      document,
      "EDIT_PRECONDITION",
      new ProjectWriterNotActiveError().message,
    );
  if (
    !CAN_WRITE_MOS_PLACEMENT_DEFAULTS &&
    ((transaction.edits.some((edit) => edit.kind !== "reconcile_mos_bulk") &&
      needsMosPlacementDefaultsWriter(document)) ||
      transaction.edits.some((edit) =>
        edit.kind === "add_instance"
          ? edit.instance.netlist?.placementDefaults !== undefined
          : (edit.kind === "set_instance_netlist" &&
              edit.netlist.placementDefaults !== undefined) ||
            (edit.kind === "patch_instance_netlist_parameters" &&
              edit.placementDefaults !== undefined),
      ))
  ) {
    return rejectTransaction(
      document,
      "EDIT_PRECONDITION",
      new ProjectWriterNotActiveError().message,
    );
  }

  if (
    transaction.edits.every(
      (edit) =>
        edit.kind === "set_cell_symbol_presentation" &&
        equalJsonValue(
          edit.presentation,
          document.presentation.cellSymbol ?? null,
        ),
    )
  ) {
    return {
      ok: true,
      applied: false,
      revision: document.revision,
      proposedRevision: document.revision,
      document,
      diff: {
        documentId: document.id,
        fromRevision: document.revision,
        toRevision: document.revision,
        editKinds: transaction.edits.map((edit) => edit.kind),
        changedObjectIds: [],
      },
      diagnostics: [],
    };
  }

  const prepared = reusePreparedTransaction(document, transaction, context);
  if (prepared) return prepared;

  const proposedRevision = document.revision + 1;
  const { document: draft, fallback } = createTransactionDraft(
    document,
    transaction.edits,
    context,
  );
  const references = createReferenceValidationCache(draft);
  // Removing a Route's geometry states its geometry too: a Junction dragged
  // onto the pin at the far end of a stub collapses that stub.
  const routeEdits = readRouteEdits(transaction);
  const { authoredRouteIds: explicitlyAuthoredRouteIds, movedJunctionIds } =
    routeEdits;
  const changedObjectIds = new Set<string>();
  const deferredNetPruneIds = new Set<string>();
  const protectedEvidenceIds = new Set(
    transaction.edits.flatMap((edit) =>
      edit.kind === "upsert_connectivity_evidence" ? [edit.evidence.id] : [],
    ),
  );
  const deferNetPrune = (netId: string): void =>
    pruneUnreachableLocalNet(draft, netId, changedObjectIds, {
      deferInto: deferredNetPruneIds,
    });
  const resolver = context.symbolResolver;
  const transformedInstanceIds = new Set(
    transaction.edits.flatMap((edit) =>
      edit.kind === "move_instance" ||
      edit.kind === "rotate_instance" ||
      edit.kind === "mirror_instance"
        ? [edit.instanceId]
        : // Alignment rewrites placements exactly like a move; leaving it out
          // of the follow set let aligned instances shear their routes.
          edit.kind === "align_instances"
          ? edit.instanceIds
          : // Signal Flow parameters resize the body, which carries the
            // pins with it, and a symbol swap replaces the pin geometry
            // outright: the incident Routes have to re-derive their leads
            // exactly as they do for a move.
            edit.kind === "set_instance_signal_flow_parameters" ||
              edit.kind === "set_instance_symbol"
            ? [edit.instanceId]
            : [],
    ),
  );
  const nonConductorPresentationEdits = new Set<
    (typeof transaction.edits)[number]["kind"]
  >([
    "noop",
    "upsert_schematic_annotation",
    "remove_schematic_annotation",
    "upsert_drafting_object",
    "remove_drafting_object",
    "reorder_drawing_objects",
    "set_presentation_style",
    "set_body_fill",
    "set_instance_style_override",
    "set_route_style_override",
    "set_object_document_style",
    "set_layout_group",
    "remove_layout_group",
    "set_layout_constraint",
    "remove_layout_constraint",
  ]);
  const routeValidationIds =
    !context.pinsMovedInstanceIds?.size &&
    transaction.edits.every(
      (edit) =>
        nonConductorPresentationEdits.has(edit.kind) ||
        [
          "add_instance",
          "move_instance",
          "rotate_instance",
          "mirror_instance",
          "align_instances",
          "set_instance_signal_flow_parameters",
          "patch_instance_netlist_parameters",
          "set_instance_reference",
          "set_instance_binding",
          "set_instance_netlist",
          "bulk_patch_instance_netlist",
          "set_property_terminal_net",
          "set_mos_bulk_defaults",
          "reconcile_mos_bulk",
          "clear_mos_bulk_default",
          "add_no_connect",
          "remove_no_connect",
          "set_inductor_coupling",
          "remove_inductor_coupling",
        ].includes(edit.kind),
    )
      ? transformedInstanceIds.size === 0
        ? new Set<string>()
        : new Set([
            ...document.routes.flatMap((route) =>
              [route.start, routeEnd(route)].some(
                (endpoint) =>
                  endpoint.kind === "terminal" &&
                  transformedInstanceIds.has(endpoint.instanceId),
              )
                ? [route.id]
                : [],
            ),
            // Wiring that may travel with the moved parts, Junction to Junction
            // included (carryTranslatedRouteComponents).
            ...deriveInternalGroupSelection(
              document,
              [...transformedInstanceIds],
              resolver,
            ).routeIds,
          ])
      : undefined;
  let cachedOriginalEndpointLookup:
    ReturnType<typeof routingEndpointLookup> | undefined;
  const getOriginalEndpointLookup = () =>
    (cachedOriginalEndpointLookup ??= routingEndpointLookup(document));
  const changedRouteIds = new Set<string>();
  let geometryChanged = false;
  let connectivityChanged = false;

  for (let editIndex = 0; editIndex < transaction.edits.length; editIndex++) {
    const edit = transaction.edits[editIndex]!;
    // rejectAt localizes a runtime rejection to this edit's position in the
    // transaction (`["edits", editIndex]`) so a caller can pinpoint which edit
    // failed without parsing the message string. objectIds are forwarded so a
    // rejection can name the offending route/instance.
    const rejectAt = (
      code: EditErrorCode,
      message: string,
      diagnostics: readonly EditDiagnostic[] = [],
      objectIds?: readonly string[],
    ): RejectedTransaction =>
      rejectTransaction(
        document,
        code,
        message,
        diagnostics,
        ["edits", editIndex],
        objectIds,
      );
    const coordinateDiagnostics = gridAlignmentDiagnostics(
      edit,
      draft.presentation.grid,
    );
    if (coordinateDiagnostics.length > 0) {
      return rejectAt(
        "EDIT_PRECONDITION",
        `Edit coordinates must align to Document grid ${draft.presentation.grid}`,
        coordinateDiagnostics,
      );
    }
    if (
      edit.kind === "align_instances" &&
      edit.coordinate !== undefined &&
      edit.coordinate % draft.presentation.grid !== 0
    ) {
      return rejectAt(
        "EDIT_PRECONDITION",
        `Alignment coordinate must align to Document grid ${draft.presentation.grid}`,
        [
          {
            code: "GRID_ALIGNMENT",
            severity: "error",
            message: `Document page coordinates must align to grid ${draft.presentation.grid}`,
            path: ["coordinate"],
          },
        ],
      );
    }
    switch (edit.kind) {
      case "set_body_fill":
      case "reorder_drawing_objects": {
        const outcome = applyDrawingPresentationEdit(edit, {
          before: document,
          draft,
          resolver,
          changedObjectIds,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        continue;
      }
      case "migrate_label_signal": {
        const beforeMigration = structuredClone(draft);
        try {
          applyLabelSignalMigration(draft, edit, resolver);
        } catch (error) {
          return rejectAt(
            "EDIT_PRECONDITION",
            error instanceof Error ? error.message : String(error),
          );
        }
        references.invalidate();
        changedObjectIds.add(edit.routeId);
        changedObjectIds.add(edit.annotationId);
        for (const id of diffDocumentObjectIds(beforeMigration, draft))
          changedObjectIds.add(id);
        connectivityChanged = true;
        break;
      }
      case "noop":
      case "undo":
      case "redo":
        continue;
      case "clear_cell_drawing":
      case "reset_cell_placement":
      case "reset_cell_body": {
        references.invalidate();
        const outcome = applyCellResetEdit(edit, {
          draft,
          changedObjectIds,
          deferNetPrune,
          ...(resolver ? { resolver } : {}),
        });
        connectivityChanged ||= outcome.connectivityChanged ?? false;
        geometryChanged ||= outcome.geometryChanged;
        break;
      }
      case "add_instance":
      case "remove_instance":
      case "add_no_connect":
      case "remove_no_connect":
      case "set_instance_symbol": {
        references.invalidate();
        const outcome = applyInstanceLifecycleEdit(edit, {
          draft,
          resolver,
          changedObjectIds,
          deferNetPrune,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        connectivityChanged ||= outcome.connectivityChanged ?? false;
        break;
      }
      case "place_instance":
      case "unplace_instance":
      case "move_instance":
      case "rotate_instance":
      case "mirror_instance": {
        const outcome = applyInstanceTransformEdit(edit, {
          draft,
          resolver,
          changedObjectIds,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        break;
      }
      case "set_instance_style_override": {
        const outcome = applyInstanceStyleOverrideEdit(edit, {
          draft,
          changedObjectIds,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        break;
      }
      case "set_route_style_override": {
        const outcome = applyRouteStyleOverrideEdit(edit, {
          draft,
          changedObjectIds,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        break;
      }
      case "set_junction_style_override": {
        const outcome = applyJunctionStyleOverrideEdit(edit, {
          draft,
          resolver,
          changedObjectIds,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        break;
      }
      case "set_object_document_style": {
        const outcome = applyObjectDocumentStyleEdit(edit, {
          draft,
          changedObjectIds,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        break;
      }
      case "set_instance_signal_flow_parameters": {
        const outcome = applyInstanceSignalFlowEdit(edit, {
          draft,
          changedObjectIds,
          resolver,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        geometryChanged ||= outcome.geometryChanged ?? false;
        break;
      }
      case "patch_instance_netlist_parameters":
      case "set_instance_reference":
      case "set_instance_binding":
      case "set_instance_netlist":
      case "bulk_patch_instance_netlist": {
        const outcome = applyInstanceNetlistEdit(edit, {
          resolver,
          references,
          draft,
          changedObjectIds,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        connectivityChanged ||= outcome.connectivityChanged ?? false;
        break;
      }
      case "set_property_terminal_net": {
        const outcome = applyPropertyTerminalEdit(edit, {
          draft,
          resolver,
          changedObjectIds,
          deferNetPrune,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        connectivityChanged ||= outcome.connectivityChanged;
        break;
      }
      case "create_cell_interface":
      case "add_cell_terminal":
      case "update_cell_terminal":
      case "remove_cell_terminal":
      case "reorder_cell_terminals":
      case "set_cell_formal_parameters": {
        const outcome = applyCellInterfaceEdit(edit, {
          draft,
          changedObjectIds,
          deferNetPrune,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        if (outcome.connectivityChanged) connectivityChanged = true;
        break;
      }
      case "set_route_path":
      case "route_orthogonal": {
        const outcome = applyRouteGeometryEdit(edit, {
          draft,
          resolver,
          changedObjectIds,
          deferNetPrune,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        connectivityChanged ||= outcome.connectivityChanged ?? false;
        break;
      }
      case "add_junction":
      case "set_junction_signal":
      case "attach_endpoint_to_route":
      case "remove_junction":
      case "move_junction": {
        const outcome = applyRouteTopologyEdit(edit, {
          draft,
          resolver,
          explicitlyAuthoredRouteIds,
          changedObjectIds,
          deferNetPrune,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        connectivityChanged ||= outcome.connectivityChanged ?? false;
        break;
      }
      case "remove_route_geometry": {
        const outcome = applyRouteGeometryEdit(edit, {
          draft,
          resolver,
          changedObjectIds,
          deferNetPrune,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        if (outcome.removedRoute)
          routeEdits.recordUnroute(outcome.removedRoute);
        connectivityChanged ||= outcome.connectivityChanged ?? false;
        break;
      }
      case "cut_connection":
      case "connect_endpoints": {
        const originalCutRoute =
          edit.kind === "cut_connection"
            ? document.routes.find(({ id }) => id === edit.routeId)
            : undefined;
        const outcome = applyRouteTopologyEdit(edit, {
          draft,
          resolver,
          explicitlyAuthoredRouteIds,
          changedObjectIds,
          deferNetPrune,
          reject: rejectAt,
          ...(originalCutRoute ? { originalCutRoute } : {}),
        });
        if (!outcome.ok) return outcome.rejection;
        if (edit.kind === "cut_connection" && outcome.cut)
          routeEdits.recordCut(outcome.cut.route, outcome.cut.conductors);
        connectivityChanged ||= outcome.connectivityChanged ?? false;
        break;
      }
      case "create_base_net":
      case "add_power_rail":
      case "merge_nets":
      case "upsert_connectivity_evidence":
      case "remove_connectivity_evidence": {
        const outcome = applyNetPowerEdit(edit, {
          draft,
          changedObjectIds,
          deferNetPrune,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        connectivityChanged ||= outcome.connectivityChanged ?? false;
        break;
      }
      case "set_mos_bulk_defaults":
      case "reconcile_mos_bulk":
      case "clear_mos_bulk_default": {
        const outcome = applyMosBulkEdit(edit, {
          draft,
          resolver,
          changedObjectIds,
          deferNetPrune,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        connectivityChanged ||= outcome.connectivityChanged ?? false;
        break;
      }
      case "disconnect_endpoint": {
        const outcome = applyRouteTopologyEdit(edit, {
          draft,
          resolver,
          explicitlyAuthoredRouteIds,
          changedObjectIds,
          deferNetPrune,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        connectivityChanged ||= outcome.connectivityChanged ?? false;
        break;
      }
      case "set_inductor_coupling":
      case "remove_inductor_coupling": {
        const outcome = applyInductorCouplingEdit(edit, {
          draft,
          changedObjectIds,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        break;
      }
      case "set_presentation_style":
      case "set_document_grid":
      case "set_cell_symbol_presentation":
      case "upsert_schematic_annotation":
      case "remove_schematic_annotation":
      case "upsert_drafting_object":
      case "remove_drafting_object":
      case "set_layout_group":
      case "set_instance_group":
      case "remove_layout_group":
      case "set_layout_constraint":
      case "remove_layout_constraint":
      case "align_instances": {
        const outcome = applyPresentationLayoutEdit(edit, {
          draft,
          resolver,
          changedObjectIds,
          deferNetPrune,
          reject: rejectAt,
        });
        if (!outcome.ok) return outcome.rejection;
        if (outcome.connectivityChanged) connectivityChanged = true;
        break;
      }
    }
    geometryChanged = true;
  }

  if (
    changedObjectIds.size === 0 &&
    transaction.edits.every(
      (edit) =>
        edit.kind === "set_body_fill" ||
        edit.kind === "reorder_drawing_objects",
    )
  ) {
    return {
      ok: true,
      applied: false,
      revision: document.revision,
      proposedRevision: document.revision,
      document,
      diff: {
        documentId: document.id,
        fromRevision: document.revision,
        toRevision: document.revision,
        editKinds: transaction.edits.map((edit) => edit.kind),
        changedObjectIds: [],
      },
      diagnostics: [],
    };
  }

  const conductorAndPinGeometryUnchanged =
    !connectivityChanged &&
    transformedInstanceIds.size === 0 &&
    movedJunctionIds.size === 0 &&
    changedRouteIds.size === 0 &&
    explicitlyAuthoredRouteIds.size === 0 &&
    !routeEdits.rebuild &&
    routeEdits.paths.length === 0 &&
    deferredNetPruneIds.size === 0 &&
    !context.pinsMovedInstanceIds?.size &&
    transaction.edits.every((edit) =>
      nonConductorPresentationEdits.has(edit.kind),
    );

  if (!conductorAndPinGeometryUnchanged && resolver) {
    followStyledContactJunctions(
      document,
      draft,
      resolver,
      transformedInstanceIds,
      movedJunctionIds,
      changedObjectIds,
    );
  }
  if (resolver && transformedInstanceIds.size > 0) {
    // One user-visible transform may require several persisted orientation
    // edits (for example a top-bottom screen reflection is mirror + rotate).
    // Follow Routes once from the transaction's original geometry to the
    // final placement, never through invalid intermediate orientations.
    // Wiring hanging only from parts that slid by one offset goes with them
    // whole first; the rest stretches.
    const carriedRouteIds = carryTranslatedRouteComponents(
      draft,
      document,
      resolver,
      transformedInstanceIds,
      explicitlyAuthoredRouteIds,
      movedJunctionIds,
      changedObjectIds,
    );
    const followedRouteIds = applyInstancesRouteFollow(
      draft,
      document,
      resolver,
      resolver,
      transformedInstanceIds,
      new Set([...explicitlyAuthoredRouteIds, ...carriedRouteIds]),
    );
    for (const routeId of followedRouteIds) {
      const collapsed = !draft.routes.some((route) => route.id === routeId);
      if (collapsed) {
        const anchoredAnnotation = draft.annotations.find(
          (annotation) =>
            annotation.anchor.kind === "route" &&
            annotation.anchor.routeId === routeId,
        );
        const layoutReference = [
          ...draft.layoutGroups,
          ...draft.constraints,
        ].find((item) => item.objectIds.includes(routeId));
        const evidenceReference = draft.connectivityEvidence.find(
          (evidence) =>
            evidence.kind === "name-claim" &&
            evidence.owner.kind === "power-marker" &&
            evidence.owner.objectId === routeId,
        );
        const referenceId =
          anchoredAnnotation?.id ??
          layoutReference?.id ??
          evidenceReference?.id ??
          null;
        if (referenceId) {
          return rejectTransaction(
            document,
            "EDIT_PRECONDITION",
            `Transform would collapse Route ${routeId} into direct contact while ${referenceId} still references it`,
            [],
            [routeId, referenceId],
          );
        }
      }
      changedObjectIds.add(routeId);
      changedRouteIds.add(routeId);
    }
  }

  if (
    resolver &&
    transaction.edits.some(
      (edit) =>
        edit.kind === "move_instance" ||
        edit.kind === "rotate_instance" ||
        edit.kind === "mirror_instance" ||
        // Any edit that moves a pin can pull a zero-length direct contact
        // apart, leaving invisible connectivity behind: alignment, junction
        // moves, and a Signal Flow resize that carries the pins outward.
        edit.kind === "align_instances" ||
        edit.kind === "move_junction" ||
        edit.kind === "set_instance_signal_flow_parameters" ||
        edit.kind === "set_instance_symbol",
    )
  ) {
    if (
      transformMaySeparateDirectContact(
        document,
        resolver,
        transformedInstanceIds,
        movedJunctionIds,
        getOriginalEndpointLookup(),
      )
    ) {
      const directContact = reconcileTransformDirectContacts(
        document,
        draft,
        resolver,
        changedObjectIds,
        {
          explicitlyAuthoredRouteIds,
          deferNetPrune,
          reject: (code, message, diagnostics, objectIds) =>
            rejectTransaction(
              document,
              code,
              message,
              diagnostics,
              [],
              objectIds,
            ),
        },
        context.beforeContactEvidence,
      );
      if (directContact.rejection) return directContact.rejection;
      geometryChanged ||= directContact.geometryChanged;
      for (const routeId of directContact.changedRouteIds) {
        changedRouteIds.add(routeId);
      }
    }
  }

  let cutPropertyGroups: CutPropertyGroup[] = [];
  if (routeEdits.rebuild) {
    const membershipBeforeRebuild = JSON.stringify(draft.nets);
    const rebuilt = rebuildEditedConnectivity(
      document,
      draft,
      routeEdits,
      resolver,
      changedObjectIds,
      selectWireSubgraph(
        document,
        draft,
        context,
        transaction.edits,
        changedObjectIds,
      ),
    );
    if (!rebuilt.ok)
      return rejectTransaction(
        document,
        rebuilt.code,
        rebuilt.message,
        [],
        rebuilt.netIds,
      );
    cutPropertyGroups = rebuilt.cutPropertyGroups;
    connectivityChanged ||=
      membershipBeforeRebuild !== JSON.stringify(draft.nets);
  }

  // A tap wire never runs along its rail (#2890): its Junction slides first,
  // before contacts split the rail where the wire would lie on it.
  const railSlideEditedRouteIds = new Set([
    ...changedRouteIds,
    ...routeEdits.paths.map(({ routeId }) => routeId),
  ]);
  if (
    !conductorAndPinGeometryUnchanged &&
    slideDraftTapsOffRails(
      draft,
      railSlideEditedRouteIds,
      changedRouteIds,
      changedObjectIds,
      movedJunctionIds,
      resolver,
    )
  ) {
    geometryChanged = true;
    const nextPaths: typeof routeEdits.paths = [];
    for (const stated of routeEdits.paths) {
      const updated = draft.routes.find(({ id }) => id === stated.routeId);
      if (updated) {
        nextPaths.push({
          ...stated,
          ends: [updated.start, routeEnd(updated)],
        });
      }
    }
    routeEdits.paths.splice(0, routeEdits.paths.length, ...nextPaths);
  }

  // A rerouted wire keeps the ends it states (#2288); see authored-route-ends.
  const keptRouteEnds = conductorAndPinGeometryUnchanged
    ? []
    : captureKeptRouteEnds(
        document,
        draft,
        routeEdits.paths,
        new Set([
          ...transformedInstanceIds,
          ...(context.pinsMovedInstanceIds ?? []),
        ]),
        movedJunctionIds,
      );
  const physicalSplitProducts = new Map<string, Set<string>>();
  if (!conductorAndPinGeometryUnchanged && resolver) {
    // Keep geometry incidence separate from the broader transaction diff.
    // Net merges retarget many Routes for bookkeeping, but that must not turn
    // an otherwise local edit into a whole-document geometry repair.
    const physicalContactLicense = routeEdits.contactLicense;
    // A wire that only follows a transformed part gains no contact, whatever
    // it comes to lie on: its path is the stretch's, not one a person drew.
    const drawnRouteIds =
      transformedInstanceIds.size === 0
        ? explicitlyAuthoredRouteIds
        : new Set(
            draft.routes.flatMap((route) =>
              explicitlyAuthoredRouteIds.has(route.id) &&
              !routeEndpoints(route).some((endpoint) =>
                endpoint.kind === "terminal"
                  ? transformedInstanceIds.has(endpoint.instanceId)
                  : movedJunctionIds.has(endpoint.junctionId),
              )
                ? [route.id]
                : [],
            ),
          );
    // Move planners own contacts of the endpoints they move. Exclude those
    // owners before the detector queries their coordinates, not afterwards.
    for (const contact of newlyTouchedRouteEndpoints(
      document,
      draft,
      resolver,
      drawnRouteIds,
      {
        excludeInstanceIds: context.pinsMovedInstanceIds
          ? new Set([
              ...transformedInstanceIds,
              ...context.pinsMovedInstanceIds,
            ])
          : transformedInstanceIds,
        excludeJunctionIds: movedJunctionIds,
      },
    )) {
      const points =
        physicalContactLicense.routeGeometryPoints.get(contact.routeId) ??
        new Set<string>();
      points.add(physicalContactPointKey(contact.point));
      physicalContactLicense.routeGeometryPoints.set(contact.routeId, points);
    }
    const suppressedPhysicalEndpointKeys = new Set(
      routeEdits.disconnected.keys(),
    );
    const operationLimit = Math.max(
      32,
      (draft.instances.length + draft.junctions.length) *
        Math.max(2, draft.routes.length + 1) *
        2,
    );
    for (
      let operationIndex = 0;
      operationIndex < operationLimit;
      operationIndex += 1
    ) {
      const operation = nextPhysicalContactOperation(
        draft,
        resolver,
        physicalContactLicense,
        suppressedPhysicalEndpointKeys,
      );
      if (!operation) break;

      if (operation.kind === "connect-endpoints") {
        let leftOwner = endpointOwnerNetId(draft, operation.left);
        let rightOwner = endpointOwnerNetId(draft, operation.right);
        if (!leftOwner && !rightOwner) {
          const netId = uniquePhysicalContactId(
            draft,
            "net",
            [endpointKey(operation.left), endpointKey(operation.right)]
              .sort((left, right) => left.localeCompare(right, "en"))
              .join("--"),
          );
          draft.nets.push({ id: netId, terminals: [] });
          changedObjectIds.add(netId);
          leftOwner = netId;
          rightOwner = netId;
        } else if (!leftOwner) {
          leftOwner = rightOwner;
        } else if (!rightOwner) {
          rightOwner = leftOwner;
        }
        if (!leftOwner || !rightOwner) {
          return rejectTransaction(
            document,
            "INVALID_RESULT",
            "Physical contact normalization could not assign a Base Net",
          );
        }
        if (leftOwner !== rightOwner) {
          const [targetNetId, sourceNetId] = preferredPhysicalMergeTarget(
            draft,
            leftOwner,
            rightOwner,
          );
          const merge = mergeBaseNets(
            draft,
            targetNetId,
            sourceNetId,
            changedObjectIds,
          );
          if (!merge.ok) {
            return rejectTransaction(
              document,
              merge.code,
              merge.message,
              [],
              merge.netIds,
            );
          }
          leftOwner = targetNetId;
          rightOwner = targetNetId;
        }
        addEndpointToNet(draft, leftOwner, operation.left);
        addEndpointToNet(draft, rightOwner, operation.right);
        removeNoConnectForEndpoint(draft, operation.left, changedObjectIds);
        removeNoConnectForEndpoint(draft, operation.right, changedObjectIds);
        changedObjectIds.add(leftOwner);
        connectivityChanged = true;
        continue;
      }

      let route = draft.routes.find(
        (candidate) => candidate.id === operation.routeId,
      );
      if (!route) {
        return rejectTransaction(
          document,
          "INVALID_RESULT",
          `Physical contact Route disappeared: ${operation.routeId}`,
        );
      }
      if (routeIsProtected(route)) {
        return rejectTransaction(
          document,
          "EDIT_PRECONDITION",
          `Cannot attach a physical contact to locked Route ${route.id}`,
          [],
          [route.id],
        );
      }
      const endpointOwner = endpointOwnerNetId(draft, operation.endpoint);
      if (endpointOwner && endpointOwner !== route.netId) {
        const [targetNetId, sourceNetId] = preferredPhysicalMergeTarget(
          draft,
          endpointOwner,
          route.netId,
        );
        const merge = mergeBaseNets(
          draft,
          targetNetId,
          sourceNetId,
          changedObjectIds,
        );
        if (!merge.ok) {
          return rejectTransaction(
            document,
            merge.code,
            merge.message,
            [],
            merge.netIds,
          );
        }
        route = draft.routes.find(
          (candidate) => candidate.id === operation.routeId,
        );
        if (!route) {
          return rejectTransaction(
            document,
            "INVALID_RESULT",
            `Physical contact Route disappeared after Net merge: ${operation.routeId}`,
          );
        }
      }
      const markerAnchors = captureRouteMarkerAnchors(draft, resolver).filter(
        (anchor) => anchor.routeId === route.id,
      );
      const netLabelAnchors = captureNetLabelRouteAnchors(
        draft,
        resolver,
      ).filter((anchor) => anchor.routeId === route.id);
      const seed = `${route.id}:${endpointKey(operation.endpoint)}:${operation.point.x},${operation.point.y}`;
      // Keep the original ID on the from-side so selection, drag state, and
      // callers holding a revision-local Route address remain valid after an
      // automatic split. Only the newly created far side needs a fresh ID.
      const firstRouteId = route.id;
      const secondRouteId = uniquePhysicalContactId(
        draft,
        "route",
        `${seed}:second`,
      );
      const split = splitRoute(
        draft,
        route,
        operation.endpoint,
        operation.point,
        firstRouteId,
        secondRouteId,
        operation.segmentIndex,
        resolver,
      );
      if (typeof split === "string") {
        return rejectTransaction(
          document,
          "EDIT_PRECONDITION",
          split,
          [],
          [route.id],
        );
      }
      addEndpointToNet(draft, route.netId, operation.endpoint);
      const routeIndex = draft.routes.findIndex(
        (candidate) => candidate.id === route!.id,
      );
      draft.routes.splice(routeIndex, 1, split.first, split.second);
      physicalSplitProducts.set(
        route.id,
        new Set([
          ...(physicalSplitProducts.get(route.id) ?? []),
          split.first.id,
          split.second.id,
        ]),
      );
      retargetConnectivityEvidenceOwner(
        draft,
        route.id,
        split.first.id,
        changedObjectIds,
      );
      for (const candidate of [split.first, split.second]) {
        const routeError = validateRoute(draft, candidate, resolver);
        if (routeError) {
          return rejectTransaction(
            document,
            "EDIT_PRECONDITION",
            routeError,
            [],
            [candidate.id],
          );
        }
      }
      remapRouteMarkersAfterSplit(
        draft,
        resolver,
        markerAnchors,
        [split.first.id, split.second.id],
        changedObjectIds,
      );
      remapNetLabelsAfterSplit(
        draft,
        resolver,
        netLabelAnchors,
        [split.first.id, split.second.id],
        changedObjectIds,
      );
      removeNoConnectForEndpoint(draft, operation.endpoint, changedObjectIds);
      for (const routeId of [route.id, split.first.id, split.second.id]) {
        changedObjectIds.add(routeId);
        changedRouteIds.add(routeId);
      }
      // Split products inherit only the license the split consumed: a
      // conductor this transaction introduced stays licensed end to end,
      // and a typed attach point stays licensed wherever it now lies — but
      // a split forced by a licensed Junction must not open the rest of
      // the conductor to unrelated parked geometry.
      if (physicalContactLicense.objectIds.has(route.id)) {
        physicalContactLicense.objectIds.add(split.first.id);
        physicalContactLicense.objectIds.add(split.second.id);
      }
      for (const routePointLicenses of [
        physicalContactLicense.routePoints,
        physicalContactLicense.routeGeometryPoints,
      ]) {
        const licensedPoints = routePointLicenses.get(route.id);
        if (licensedPoints) {
          for (const productId of [split.first.id, split.second.id]) {
            const points =
              routePointLicenses.get(productId) ?? new Set<string>();
            for (const point of licensedPoints) points.add(point);
            routePointLicenses.set(productId, points);
          }
        }
      }
      changedObjectIds.add(route.netId);
      connectivityChanged = true;
      geometryChanged = true;

      if (operationIndex === operationLimit - 1) {
        return rejectTransaction(
          document,
          "INVALID_RESULT",
          "Physical contact normalization did not converge",
        );
      }
    }
    reconcileCutPropertyTerminals(
      draft,
      cutPropertyGroups,
      resolver,
      changedObjectIds,
    );
  }

  const retiredRedundantLabels = conductorAndPinGeometryUnchanged
    ? false
    : retireRedundantNetLabelsForAddedCellTerminals(
        draft,
        transaction,
        changedObjectIds,
        deferNetPrune,
      );
  connectivityChanged ||= retiredRedundantLabels;

  let coalescedEndpoints: ReadonlyMap<string, string> | undefined;
  if (!conductorAndPinGeometryUnchanged && resolver) {
    const displacedEnd = findDisplacedRouteEnd(
      draft,
      resolver,
      keptRouteEnds,
      physicalSplitProducts,
    );
    if (displacedEnd) {
      return rejectTransaction(
        document,
        "EDIT_PRECONDITION",
        displacedRouteEndMessage(displacedEnd),
        [],
        [
          displacedEnd.routeId,
          displacedEnd.endpoint.kind === "junction"
            ? displacedEnd.endpoint.junctionId
            : displacedEnd.endpoint.instanceId,
        ],
      );
    }
    const affectedNetIds = affectedConductorNetIds(
      document,
      draft,
      changedObjectIds,
      changedRouteIds,
      transformedInstanceIds,
    );
    const normalized = normalizeSameNetConductorTopology(
      draft,
      resolver,
      affectedNetIds,
      {
        preserveJunctionIds: new Set([
          ...transaction.edits.flatMap((edit) =>
            edit.kind === "add_junction" ? [edit.junctionId] : [],
          ),
          ...keptRouteEnds.flatMap(({ endpoint }) =>
            endpoint.kind === "junction" ? [endpoint.junctionId] : [],
          ),
        ]),
      },
    );
    if (normalized.changed) {
      geometryChanged = true;
      for (const objectId of normalized.changedObjectIds) {
        changedObjectIds.add(objectId);
      }
      for (const routeId of normalized.changedRouteIds) {
        changedRouteIds.add(routeId);
      }
      if (normalized.coalescedEndpoints.size > 0) {
        coalescedEndpoints = normalized.coalescedEndpoints;
      }
    }
  }

  const invalidatedBulkDefault = conductorAndPinGeometryUnchanged
    ? false
    : revokeInvalidatedSupplyBulkDefaults(
        document,
        draft,
        changedObjectIds,
        deferNetPrune,
      );
  connectivityChanged ||= invalidatedBulkDefault;
  const reconciledBulkConnectivity = conductorAndPinGeometryUnchanged
    ? false
    : reconcileMosBulkAfterConnectivity(draft, changedObjectIds, deferNetPrune);
  connectivityChanged ||= reconciledBulkConnectivity;
  const netCountBeforeDeferredPrune = draft.nets.length;
  const evidenceCountBeforeDeferredPrune = draft.connectivityEvidence.length;
  for (const netId of deferredNetPruneIds) {
    pruneUnreachableLocalNet(draft, netId, changedObjectIds, {
      protectedEvidenceIds,
    });
  }
  connectivityChanged ||=
    draft.nets.length !== netCountBeforeDeferredPrune ||
    draft.connectivityEvidence.length !== evidenceCountBeforeDeferredPrune;

  if (!conductorAndPinGeometryUnchanged) {
    if (resolver)
      reconcileJunctionContactAnchors(draft, resolver, changedObjectIds);
    moveFreeNetLabelsWithJunctions(document, draft, changedObjectIds);
  }

  // A scalar claim changes edges incident to its old group. Following those
  // Base Nets through the new unions includes both split pieces and joined Nets.
  const affectedNameGroup =
    connectivityChanged &&
    !invalidatedBulkDefault &&
    !reconciledBulkConnectivity &&
    deferredNetPruneIds.size === 0
      ? scalarRenameGroup(document, transaction)
      : undefined;
  const originalNetContractIssueKeys = connectivityChanged
    ? new Set(
        validateLogicalNetContract(document, affectedNameGroup).map(
          logicalNetContractIssueKey,
        ),
      )
    : new Set<string>();
  const introducedNetContractIssue = connectivityChanged
    ? validateLogicalNetContract(draft, affectedNameGroup).find(
        (issue) =>
          !originalNetContractIssueKeys.has(logicalNetContractIssueKey(issue)),
      )
    : undefined;
  if (introducedNetContractIssue) {
    const message =
      introducedNetContractIssue.code === "CONFLICTING_LOGICAL_NET_SCOPE"
        ? "Transaction introduces conflicting Logical Net scopes"
        : introducedNetContractIssue.code === "FORMAL_PORT_GLOBAL_NET_CONFLICT"
          ? "Transaction makes one Logical Net both a formal Cell Pin and a Global Net"
          : introducedNetContractIssue.code ===
              "CONFLICTING_LOGICAL_NET_POWER_DOMAIN"
            ? "Transaction connects incompatible power markers"
            : `Transaction introduces conflicting Logical Net names${conflictingNetNames(draft, introducedNetContractIssue.netIds)}`;
    return rejectTransaction(
      document,
      "INVALID_RESULT",
      message,
      [],
      introducedNetContractIssue.netIds,
    );
  }

  if (
    !conductorAndPinGeometryUnchanged &&
    resolver &&
    !(
      routeValidationIds &&
      routeValidationIds.size === 0 &&
      changedRouteIds.size === 0 &&
      !invalidatedBulkDefault &&
      !reconciledBulkConnectivity
    )
  ) {
    const originalEndpointLookup = getOriginalEndpointLookup();
    const originalPathRead = prepareRoutePathRead(
      document,
      resolver,
      originalEndpointLookup,
    );
    const inWireSubgraph =
      invalidatedBulkDefault || reconciledBulkConnectivity
        ? undefined
        : selectWireSubgraph(
            document,
            draft,
            context,
            transaction.edits,
            new Set([...changedObjectIds, ...changedRouteIds]),
          );
    const originalRoutes = new Map(
      document.routes
        .filter(
          (route) =>
            (!inWireSubgraph || inWireSubgraph(route)) &&
            (!routeValidationIds || routeValidationIds.has(route.id)),
        )
        .map((route) => [route.id, route]),
    );
    const finalEndpointLookup = routingEndpointLookup(draft);
    const finalPathRead = prepareRoutePathRead(
      draft,
      resolver,
      finalEndpointLookup,
    );
    for (const route of draft.routes) {
      if (inWireSubgraph && !inWireSubgraph(route)) continue;
      if (
        routeValidationIds &&
        !routeValidationIds.has(route.id) &&
        !changedRouteIds.has(route.id)
      )
        continue;
      if (
        affectedNameGroup &&
        finalEndpointLookup &&
        !renameCanAffectRoute(
          route,
          affectedNameGroup,
          changedObjectIds,
          finalEndpointLookup,
        )
      )
        continue;
      const original = originalRoutes.get(route.id);
      const originalPath = original ? originalPathRead(original) : null;
      const resolvedPath = finalPathRead(route);
      const routeError = validateRoute(
        draft,
        route,
        resolver,
        resolvedPath,
        "committed",
        finalEndpointLookup,
      );
      const resolvedPoints = resolvedPath?.points ?? null;
      const resolvedGeometryChanged =
        original === undefined ||
        !sameResolvedRoutePoints(originalPath?.points ?? null, resolvedPoints);
      if (routeError) {
        const unchangedPreexistingError =
          original !== undefined &&
          !resolvedGeometryChanged &&
          validateRoute(
            document,
            original,
            resolver,
            originalPath,
            "committed",
            originalEndpointLookup,
          ) === routeError;
        if (!unchangedPreexistingError) {
          return rejectTransaction(
            document,
            "INVALID_RESULT",
            `Transaction leaves invalid Route geometry for ${route.id}: ${routeError}`,
            [],
            ["routes", route.id],
            routeRelatedObjectIds(route),
          );
        }
      }
      if (original !== undefined && resolvedGeometryChanged) {
        changedObjectIds.add(route.id);
        changedRouteIds.add(route.id);
      }
    }
    // Original anchors are read from the untouched source Document. The
    // follow operations consume only Routes whose geometry actually changed.
    const anchorRouteIds = routeValidationIds
      ? new Set([...changedRouteIds].filter((id) => routeValidationIds.has(id)))
      : changedRouteIds;
    if (anchorRouteIds.size) {
      followNetLabelsOnChangedRoutes(
        draft,
        resolver,
        captureNetLabelRouteAnchors(
          document,
          resolver,
          anchorRouteIds,
          originalPathRead,
        ),
        changedRouteIds,
        changedObjectIds,
      );
      followRouteMarkersOnChangedRoutes(
        draft,
        resolver,
        captureRouteMarkerAnchors(
          document,
          resolver,
          anchorRouteIds,
          originalPathRead,
        ),
        changedRouteIds,
        changedObjectIds,
      );
    }
  }

  if (connectivityChanged) {
    draft.sourceStatus = "connectivity-modified";
  } else if (geometryChanged && draft.sourceStatus === "in-sync") {
    draft.sourceStatus = "geometry-only-changed";
  }
  draft.revision = proposedRevision;

  inheritCellPortFormatting(document, draft, changedObjectIds);
  const sizeIssue = fitReviewedSizes(
    document,
    draft,
    context.externalSubcircuitDefinitions,
    changedObjectIds,
  );
  if (sizeIssue)
    return rejectTransaction(document, "EDIT_PRECONDITION", sizeIssue);
  // A Cell drawn with its author's artwork keeps every Cell Pin mapped: a
  // new Pin refuses here, by name, rather than as a schema path.
  const artwork = draft.presentation.cellSymbol?.artwork;
  const artworkIssue =
    artwork &&
    draft.netlist &&
    cellSymbolArtworkIssues(
      artwork,
      projectCellInterface(draft.netlist).ports,
    )[0];
  if (artworkIssue)
    return rejectTransaction(
      document,
      "EDIT_PRECONDITION",
      `${draft.netlist!.name} is drawn with a custom symbol. ${artworkIssue.message}`,
    );
  if (draft.drawingOrder) draft.drawingOrder = resolveDrawingOrder(draft);
  const canRetainValidatedRows = !fallback && isValidatedCell(document);
  const ownedResult = keepOwned && transaction.dryRun !== true;
  const candidate =
    keepOwned && changedNetIds
      ? prepareWireCell(
          draft,
          document,
          readMembership ?? (() => {}),
          changedNetIds,
          context.canvasProject,
        )
      : ownedResult && canRetainValidatedRows && !readMembership
        ? prepareOwnedDocument(draft, document)
        : readMembership
          ? parseRoutingDocument(draft, readMembership)
          : canRetainValidatedRows
            ? (() => {
                const parsed = parseOwnedDocument(draft, document);
                return parsed.success
                  ? {
                      success: true as const,
                      data: structuredClone(parsed.data),
                    }
                  : parsed;
              })()
            : SchematicDocumentSchema.safeParse(draft);
  if (!candidate.success) {
    return rejectTransaction(
      document,
      "INVALID_RESULT",
      "Transaction result failed Document validation",
      schemaDiagnostics(candidate.error, "INVALID_RESULT"),
    );
  }

  recordTransactionDraftWork(draft, candidate.data, fallback);
  const diff: EditDiff = {
    documentId: document.id,
    fromRevision: document.revision,
    toRevision: proposedRevision,
    editKinds: transaction.edits.map((edit) => edit.kind),
    changedObjectIds: [...changedObjectIds].sort(),
  };

  if (transaction.dryRun === true) {
    // Return the validated candidate (draft) so callers can inspect the
    // proposed geometry, not the pre-edit Document. The caller never commits
    // this: the Adapter only commits when `applied` is true.
    return {
      ok: true,
      applied: false,
      revision: document.revision,
      proposedRevision,
      document: candidate.data,
      diff,
      diagnostics: [],
      ...(coalescedEndpoints ? { coalescedEndpoints } : {}),
    };
  }

  return {
    ok: true,
    applied: true,
    revision: candidate.data.revision,
    proposedRevision,
    document: candidate.data,
    diff,
    diagnostics: [],
    ...(coalescedEndpoints ? { coalescedEndpoints } : {}),
  };
}

/**
 * The names one Net would carry, and what claims each, so a refusal names
 * what to rename (#2429).
 */
function conflictingNetNames(
  document: SchematicDocument,
  netIds: readonly string[],
): string {
  const owners = new Map<string, Set<string>>();
  for (const evidence of document.connectivityEvidence) {
    if (evidence.kind !== "name-claim" || !netIds.includes(evidence.netId))
      continue;
    const owner =
      evidence.owner.kind === "net-label" ? "label" : evidence.owner.kind;
    const set = owners.get(evidence.name) ?? new Set<string>();
    set.add(owner);
    owners.set(evidence.name, set);
  }
  if (owners.size < 2) return "";
  return `: one Net would be ${[...owners]
    .map(([name, by]) => `${name} (${[...by].join(", ")})`)
    .join(" and ")}`;
}
