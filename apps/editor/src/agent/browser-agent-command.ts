import type {
  AgentAuthoringCommand,
  AgentCommandPlan,
  AgentCommandPlanNote,
} from "@icm/agent-adapter";
import {
  AgentCommandPlanningError,
  CELL_STRUCTURE_EDIT_KINDS,
} from "@icm/agent-adapter";
import {
  planSetDeviceModelTarget,
  prepareComponentVariant,
  planComponentDefinitionApply,
  planComponentArtworkApply,
  executeProjectTransaction,
  type ProjectStructureEdit,
  planRoutingTransform,
  translateDraftingObject,
  planInstanceUnplacement,
  planCellReset,
  pinAnchoredPlacement,
  planRouteNet,
  planSetNoConnect,
  planExpandedNetLabels,
  planDisconnectPinMember,
  planCreateCell,
  planSetVddConnectionMode,
  planUpdateCellTerminalDirection,
  planUpdateCellPortDirection,
  createHierarchyInstance,
  planPlaceCellInstance,
  planRenameCell,
  planDeleteCell,
  planBindCellParameter,
  planRenameCellParameter,
  planSetCellParameterDefault,
  planRemoveCellParameter,
  planRenameCellTerminal,
  planAddCellTerminal,
  allocatePlacedCellPinIds,
  planRemoveCellTerminal,
  planSetCellSymbolPins,
  planSetCellPinOrder,
  planSetCellSymbolSize,
  planSetCellSymbolArtwork,
  planMoveRouteClearance,
  gateRoutingOperationPlan,
  createRoutingOperationPlan,
  planEnsureNamedNet,
  planEnsureNamedRoute,
  resolveNetLabelOwnerRoute,
  planElectricalMarkerRename,
  proposedStandalonePowerConnection,
  proposePowerRailSpan,
  proposeWireSegmentMove,
  type SchematicEdit,
  type TransformOperation,
  type RoutingOperationPlan,
  planPowerRailPinContacts,
} from "@icm/edit-engine";
import {
  createCellDocument,
  deriveStableId,
  isSupplyPortSymbol,
  routeEnd,
  flattenRichText,
  renamedLabelFormat,
  richTextPresentsIdentifier,
  roleLabelFormat,
  projectCellInterface,
  foldNetName,
  labelTextDocument,
  type Annotation,
  type CircuitProject,
  type Instance,
  type RichTextDocument,
  type SchematicDocument,
} from "@icm/model";
import {
  createReferenceIndex,
  nextReference,
  referenceIssuesForInstance,
  referencePolicyForInstance,
  reviewedExternalDefinitionBinding,
} from "@icm/devices";
import {
  isMosBulkTerminal,
  resolveDocumentStyleProfile,
  resolveRouteGeometry,
  resolveDocumentLogicalNets,
  resolveAnnotationName,
  derivePowerRailComponent,
  netLabelAttachmentForText,
  netLabelBaselineForName,
} from "@icm/derived";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  drawnReferencePrefix,
  isDrawnReferenceName,
  type SymbolResolver,
} from "@icm/symbols";
import {
  annotationDragPosition,
  draggedAnnotationAtPosition,
} from "../features/text-editing/annotation-drag-model";
import {
  captureProjectCopy,
  planProjectCopyPlacement,
} from "../features/clipboard/project-copy";
import { planDetachedMove } from "../features/selection/detached-move";
import { capacitorPlateNote } from "./capacitor-plate-note";
import { parameterIssue, planSetProperties } from "./property-command";
import { planAddText, planSetText, withDefaultWeight } from "./text-command";
import {
  planSelectionAlignment,
  type EdgeAlignmentMode,
} from "../features/selection/align-selection";
import { createSelectionTransformController } from "../features/selection/selection-transform-controller";
import {
  defaultInstanceDisplayAnnotations,
  instanceLabelAnnotationFor,
  missingDefaultInstanceDisplayAnnotations,
} from "../features/instance-display/default-instance-display";
import {
  agentCellPlacementAnnotations,
  instanceDisplayEdits,
} from "../features/instance-display/instance-display-edits";
import {
  blockShowsSupplyPins,
  blockSupplyPinsEdits,
} from "../features/properties/block-supply-pins";
import {
  componentSupplyPins,
  componentVocmPin,
  supplyPinsEdit,
  vocmPinEdit,
} from "../features/properties/component-visual-variants";
import {
  planDisplayAlias,
  planNetLabelAlias,
} from "../features/properties/group-naming";
import {
  arrangeInstanceLabelsReport,
  type LabelLeftInPlace,
} from "../features/instance-display/arrange-instance-labels";
import {
  withLabelsClearOfPlacedParts,
  withStruckLabelsArranged,
} from "../features/instance-display/struck-label-arrangement";
import { textbookLabelEdits } from "../features/instance-display/label-preset";
import { netLabelAtClearSpot } from "./net-label-clear-spot";
import { planGlobalNetCommand } from "./global-net-command";
import { instanceParameterVisibilityEdits } from "@icm/edit-engine";
import {
  dragNetLabelAttachmentAtPoint,
  netLabelPlacementTargetAtPoint,
} from "../features/wiring/route-interaction-geometry";
import { planPlacedCellPin } from "../features/component-insert/cell-pin-placement";
import { calleeUses } from "../features/hierarchy/hierarchy-callee";
import {
  cellFromSelectionRefusal,
  planCellFromSelection,
  planFlattenInstance,
  planMakeUniqueCell,
  planReplaceCell,
  selectionCellPins,
} from "../features/hierarchy/hierarchy-refactor";
import {
  planVddRailEdits,
  clearPowerRailLabelEnd,
  railSupplyPinEdits,
} from "../features/component-insert/vdd-rail";
import {
  planInitialMosBulkDefault,
  planMarkerMosBodyContactEdits,
  planMosBulkDefaultUpdate,
  supplyMarkerBodyDomain,
} from "../features/component-insert/mos-bulk-defaults";

/** A Cell Pin's own marker: a Port, or a supply port (VDD, Named Ground). */
function isCellInterfaceMarker(symbolId: string): boolean {
  return (
    symbolId === "port" ||
    symbolId === "port-filled" ||
    isSupplyPortSymbol(symbolId)
  );
}
import {
  logicalNetChoiceForNet,
  logicalNetChoices,
} from "../features/logical-net-choices";
import { planInstanceModelSelection } from "../features/netlist-export/model-selection";
import {
  supportsGlobalModel,
  type NetlistExportProfile,
} from "../features/netlist-export/netlist-process-presets";
import { placedInstanceNetlist } from "../features/component-insert/placed-instance-netlist";
import {
  planInstancePassiveConversion,
  processValueConversionCode,
} from "../features/netlist-export/netlist-process";
import {
  planDeleteWires,
  planSelectionDeletion,
} from "./selection-deletion-command";
import { planRelocate } from "./relocate-command";
import { planRenderNetAs } from "./render-net-as-command";

/** What the live editor knows beyond the Project. */
export interface BrowserAgentPlanningContext {
  /** The model a transistor placed now takes, as a GUI placement gets it. */
  processProfile?(): NetlistExportProfile | undefined;
  processModelTarget?(
    project: CircuitProject,
    symbolId: string,
  ): string | undefined;
  /** The full target a short device name of the Process in hand stands for. */
  processTargetForShortName?(
    project: CircuitProject,
    symbolId: string,
    name: string,
  ): string | undefined;
  /**
   * The placement as one Project transaction with what the Process gives its
   * new parts (a BJT's reviewed subcircuit), as a GUI placement gets it.
   */
  processFill?(
    project: CircuitProject,
    documentId: string,
    edits: readonly SchematicEdit[],
  ): ProjectStructureEdit[] | undefined;
}

/**
 * The pins whose contact lies on a new Agent rail it did not join: the rail
 * draws through them, yet they stay on their own Nets.
 */
function railUnjoinedPinsNote(
  document: SchematicDocument,
  resolver: SymbolResolver,
  netId: string,
  start: { x: number; y: number },
  end: { x: number; y: number },
): AgentCommandPlanNote | undefined {
  const { endpointGroups } = planPowerRailPinContacts(document, resolver, [
    { routeId: "agent-rail-probe", netId, start, end, endpoints: [] },
  ]);
  const pins = [
    ...new Set(
      endpointGroups.flat().filter((key) => key.startsWith("terminal:")),
    ),
  ].map((key) => {
    const [, instanceId = "", pinName = ""] = key.split(":");
    const reference =
      document.instances.find((instance) => instance.id === instanceId)
        ?.reference ?? instanceId;
    return { instanceId, label: `${reference}.${pinName}` };
  });
  if (!pins.length) return undefined;
  return {
    code: "RAIL_OVER_UNJOINED_PIN",
    message: `The rail runs over ${pins.map((pin) => pin.label).join(", ")} without joining ${pins.length === 1 ? "it" : "them"}; wire ${pins.length === 1 ? "it" : "them"}, add joinPins: true, or move the rail off ${pins.length === 1 ? "it" : "them"}.`,
    objectIds: [...new Set(pins.map((pin) => pin.instanceId))],
  };
}

/** Check the committed geometry, not just the presence of move edits. */
function checkedJunctionTransform(
  document: SchematicDocument,
  resolver: SymbolResolver,
  plan: RoutingOperationPlan,
  junctionIds: readonly string[],
): readonly SchematicEdit[] {
  const gated = gateRoutingOperationPlan(document, plan, {
    symbolResolver: resolver,
  });
  if (!gated.ok) throw new Error(gated.message);
  for (const edit of plan.edits) {
    if (edit.kind !== "move_junction" || !junctionIds.includes(edit.junctionId))
      continue;
    const moved = gated.evaluated.finalDocument.junctions.find(
      (item) => item.id === edit.junctionId,
    );
    if (
      !moved ||
      moved.position.x !== edit.position.x ||
      moved.position.y !== edit.position.y
    )
      throw new Error(
        `Junction ${edit.junctionId} cannot retain the requested position after conductor normalization`,
      );
  }
  return gated.edits;
}

/**
 * A part the Agent places is named as a GUI placement names it. A missing
 * Reference takes the next free one. One the netlist would refuse, with
 * another prefix or a name already in use, is rejected with a free name
 * instead of leaving the netlist blocked. `placed` holds the earlier parts
 * of the same batch.
 */
function namedPlacement(
  project: CircuitProject,
  document: SchematicDocument,
  placed: readonly Instance[],
  instance: Instance,
  actionIndex: number,
): Instance {
  const policy = referencePolicyForInstance(instance, project);
  if (policy.kind === "none") return instance;
  const cell = { ...document, instances: [...document.instances, ...placed] };
  const free = nextReference(createReferenceIndex(cell, project), policy)!;
  if (!instance.reference) return { ...instance, reference: free };
  const issue = referenceIssuesForInstance(
    createReferenceIndex(
      { ...cell, instances: [...cell.instances, instance] },
      project,
    ),
    instance.id,
  )[0];
  if (!issue) return instance;
  const parts =
    instance.netlist?.binding?.kind === "subcircuit"
      ? "Cell instances"
      : `${instance.symbolId} parts`;
  throw new AgentCommandPlanningError(
    actionIndex,
    issue.code === "DUPLICATE_REFERENCE"
      ? `${instance.reference} already names ${issue.otherInstanceId}; ${free} is free. Nothing was placed.`
      : `${parts} use the ${policy.prefix} prefix, so ${instance.reference} would block the netlist; ${free} is free, and set-display-alias draws it as ${instance.reference}. Nothing was placed.`,
  );
}

/** No second geometry/model/clipboard implementation: plan exactly as the GUI does. */
export function planBrowserAgentCommand(
  project: CircuitProject,
  documentId: string,
  resolver: SymbolResolver,
  command: AgentAuthoringCommand,
  context: BrowserAgentPlanningContext = {},
  /**
   * A batch's command: a rail takes its IDs from the batch's own sequence
   * and its place in the batch, not from the draft the batch has advanced,
   * whose revision the next call's commit reaches (#1517).
   */
  batchItem?: { sequence: number; index: number },
): AgentCommandPlan {
  const document = project.documents.find((item) => item.id === documentId);
  if (!document) throw new Error("Document not found");
  const sequence = document.revision + 1;
  switch (command.kind) {
    case "set-properties":
      return planSetProperties(project, document, resolver, command);
    case "set-text":
      return planSetText(document, command, resolver);
    case "add-text":
      return planAddText(command);
    case "arrange-instances": {
      for (const instanceId of command.instanceIds)
        if (!document.instances.some((item) => item.id === instanceId))
          throw new Error(`Instance not found: ${instanceId}`);
      if (new Set(command.instanceIds).size !== command.instanceIds.length)
        throw new Error("instances must be distinct");
      const edits: SchematicEdit[] = [
        {
          kind: "align_instances",
          instanceIds: [...command.instanceIds],
          axis: command.axis,
          ...(command.coordinate !== undefined
            ? { coordinate: command.coordinate }
            : {}),
        },
      ];
      // Lined up by coordinates, as a typed move is: its stretched wires are
      // drawn clear of what they would cross (#1344), and labels they newly
      // strike move clear (#1366).
      return {
        edits: withStruckLabelsArranged(document, resolver, [
          ...edits,
          ...planMoveRouteClearance(
            document,
            resolver,
            command.instanceIds,
            edits,
          ),
        ]),
      };
    }
    case "expand-net-labels":
      return {
        edits: planExpandedNetLabels(
          document,
          resolver,
          command.expression,
          command.routeIds,
        ),
      };
    case "set-no-connect":
      return {
        edits: planSetNoConnect(
          document,
          resolver,
          command.endpoints,
          command.marked,
        ),
      };
    case "disconnect-pin": {
      if (command.memberId)
        return {
          edits: planDisconnectPinMember(document, resolver, {
            kind: "terminal",
            instanceId: command.instanceId,
            pinName: command.pinName,
            memberId: command.memberId,
          }),
        };
      const instance = document.instances.find(
        (item) => item.id === command.instanceId,
      );
      if (!instance)
        throw new Error(`Instance not found: ${command.instanceId}`);
      if (
        command.pinName === "P" &&
        document.netlist?.terminals.some((terminal) =>
          terminal.interfaceInstanceIds.includes(instance.id),
        )
      )
        throw new Error(
          "A formal Cell Pin's P pin cannot be disconnected; use remove-cell-terminal or delete-selection instead",
        );
      // The pin's own menu: Delete connection where wires end on it (a wire
      // cannot keep an end on a pin that left its Net), Disconnect endpoint
      // where none does.
      const endpoint = {
        kind: "terminal" as const,
        instanceId: instance.id,
        pinName: command.pinName,
      };
      const wires = document.routes.filter((route) =>
        [route.start, routeEnd(route)].some(
          (end) =>
            end.kind === "terminal" &&
            end.instanceId === instance.id &&
            end.pinName === command.pinName,
        ),
      );
      const gate = gateRoutingOperationPlan(
        document,
        createRoutingOperationPlan(document, {
          intent: "cut",
          edits: [
            ...wires.map((route): SchematicEdit => ({
              kind: "remove_route_geometry",
              routeId: route.id,
            })),
            { kind: "disconnect_endpoint", endpoint },
          ],
          diagnostics: [],
        }),
        { symbolResolver: resolver },
      );
      if (!gate.ok) throw new Error(gate.message);
      return { edits: [...gate.edits] };
    }
    case "move-wire-segment": {
      const route = document.routes.find((item) => item.id === command.routeId);
      if (!route) throw new Error(`Route not found: ${command.routeId}`);
      if (route.presentation === "power-rail") {
        throw new Error(
          `Route ${command.routeId} is a Power Rail; use extend-power-rail or transform instead`,
        );
      }
      const plan = proposeWireSegmentMove(
        document,
        resolver,
        command.routeId,
        command.segmentIndex,
        command.to,
      );
      if (plan.unchanged || !plan.edits.length) return { edits: [] };
      const gate = gateRoutingOperationPlan(
        document,
        createRoutingOperationPlan(document, {
          intent: "route-geometry",
          edits: [...plan.edits],
          ...(plan.expectedElectricalEffect
            ? { expectedElectricalEffect: plan.expectedElectricalEffect }
            : {}),
          diagnostics: [],
        }),
        { symbolResolver: resolver },
      );
      if (!gate.ok) throw new Error(gate.message);
      return { edits: [...gate.edits] };
    }
    case "move-junction": {
      const junction = document.junctions.find(
        (item) => item.id === command.junctionId,
      );
      if (!junction)
        throw new Error(`Junction not found: ${command.junctionId}`);
      const delta = {
        x: command.position.x - junction.position.x,
        y: command.position.y - junction.position.y,
      };
      const plan = planRoutingTransform(
        document,
        resolver,
        { instanceIds: [], routeIds: [], junctionIds: [junction.id] },
        { kind: "translate", delta },
      );
      const error = plan.diagnostics.find((item) => item.severity === "error");
      if (error) throw new Error(error.message);
      const isPowerRailJunction = document.routes.some(
        (route) =>
          route.presentation === "power-rail" &&
          [route.start, routeEnd(route)].some(
            (ep) => ep.kind === "junction" && ep.junctionId === junction.id,
          ),
      );
      if (isPowerRailJunction && (delta.x !== 0 || delta.y !== 0)) {
        const movedEdit = plan.edits.find(
          (edit) =>
            edit.kind === "move_junction" && edit.junctionId === junction.id,
        );
        if (
          !movedEdit ||
          movedEdit.kind !== "move_junction" ||
          movedEdit.position.x !== command.position.x ||
          movedEdit.position.y !== command.position.y
        ) {
          throw new Error(
            `Power rail junction ${junction.id} can only slide along its rail without crossing adjacent taps or stationary pins`,
          );
        }
      }
      if (!plan.edits.length) return { edits: [] };
      return {
        edits: [
          ...checkedJunctionTransform(document, resolver, plan, [junction.id]),
        ],
      };
    }
    case "arrange-labels": {
      const { edits, leftInPlace, hiddenValueIds } =
        arrangeInstanceLabelsReport(
          document,
          resolver,
          command.instanceIds,
          command,
        );
      const notes: AgentCommandPlanNote[] = [];
      if (leftInPlace.length)
        notes.push(labelsLeftInPlaceNote(document, leftInPlace));
      if (hiddenValueIds?.length)
        notes.push(labelsValuesHiddenNote(document, hiddenValueIds));
      return {
        edits,
        ...(notes.length ? { notes } : {}),
      };
    }
    case "apply-label-preset": {
      // The parts named, or every placed part of the Cell. Hiding and
      // arranging go as one transaction, so one undo takes back both.
      const ids = command.instanceIds
        ? [...new Set(command.instanceIds)]
        : document.instances.flatMap((item) =>
            item.placement ? [item.id] : [],
          );
      for (const id of ids)
        if (!document.instances.some((item) => item.id === id))
          throw new Error(`Instance not found: ${id}`);
      // textbook is the only preset.
      return { edits: textbookLabelEdits(document, resolver, ids) };
    }
    case "route-net":
      try {
        return planRouteNet(document, resolver, command);
      } catch (error) {
        if (
          command.target.kind === "pins" &&
          command.target.pins.some((pin) =>
            isMosBulkTerminal(document, { kind: "terminal", ...pin }),
          ) &&
          error instanceof Error
        )
          throw new Error(
            `${error.message}. For an explicit body path use connect with via points`,
          );
        throw error;
      }
    case "delete-selection": {
      // GUI selections may contain stale IDs during gestures. An explicit
      // Agent selection is different: silently skipping one would report a
      // successful partial deletion. Validate here, not in the shared planner.
      const collections = {
        instanceIds: document.instances,
        routeIds: document.routes,
        junctionIds: document.junctions,
        annotationIds: document.annotations,
        draftingIds: document.drafting?.objects ?? [],
        noConnectIds: document.noConnects,
      };
      const kinds = new Map<string, string>();
      for (const [field, objects] of Object.entries(collections))
        for (const object of objects) kinds.set(object.id, field);
      for (const field of Object.keys(
        collections,
      ) as (keyof typeof collections)[])
        for (const id of command.selection[field] ?? []) {
          const actual = kinds.get(id);
          if (actual !== field)
            throw new Error(
              `selection.${field}: ${id} ${actual ? `belongs in ${actual}` : "does not exist"}; no objects were deleted`,
            );
        }
      return planSelectionDeletion(
        project,
        documentId,
        document,
        resolver,
        command.selection,
        sequence,
      ).plan;
    }
    case "delete-wires":
      return planDeleteWires(
        project,
        documentId,
        document,
        resolver,
        command,
        sequence,
      );
    case "relocate":
      return planRelocate(project, documentId, resolver, command);
    case "render-net-as":
      return planRenderNetAs(
        project,
        documentId,
        resolver,
        command,
        (draft, item) =>
          planBrowserAgentCommand(
            draft,
            documentId,
            createProjectSymbolResolver(draft, builtInSymbols),
            item,
            context,
          ),
      );
    case "set-port-direction": {
      if (command.target.kind === "terminal")
        return {
          structureEdits: planUpdateCellTerminalDirection(
            project,
            documentId,
            command.target.id,
            command.direction,
          ),
        };
      const target = command.target;
      const ports = projectCellInterface(document.netlist).ports.filter(
        (port) =>
          target.kind === "port"
            ? port.id === target.id
            : foldNetName(port.name) === foldNetName(target.name),
      );
      if (ports.length !== 1)
        throw new Error(
          `Expected one formal Port; matched ${ports.map((port) => port.id).join(", ") || "none"}`,
        );
      return {
        structureEdits: planUpdateCellPortDirection(
          project,
          documentId,
          ports[0]!.id,
          command.direction,
        ),
      };
    }
    case "set-vdd-mode":
      return {
        structureEdits: planSetVddConnectionMode(
          project,
          documentId,
          command.instanceId,
          command.mode,
        ),
      };
    case "set-mos-bulk-default": {
      // As the Cell settings in Properties set it: bodies that followed the
      // old default move to the new one, wired bodies stay (#1520).
      let netId: string | null = null;
      if (command.net !== null) {
        const requested = command.net;
        const matches = [
          ...resolveDocumentLogicalNets(document).byBaseNetId,
        ].filter(
          ([id, net]) =>
            id === requested ||
            net.id === requested ||
            foldNetName(net.name ?? "") === foldNetName(requested),
        );
        if (new Set(matches.map(([, net]) => net.id)).size > 1)
          throw new Error(
            `Several Nets are named ${requested}; give the Net ID instead`,
          );
        const choice = logicalNetChoiceForNet(
          logicalNetChoices(document),
          matches[0]?.[0],
        );
        // An action list runs in order: a Net it makes later is not there
        // yet (#2849).
        if (!choice)
          throw new Error(
            `Net not found: ${requested}. A Net the same action list makes must be made first: put set-mos-bulk-default after the port, rail or wire that makes ${requested}`,
          );
        netId = choice.netId;
      }
      return {
        edits: [
          ...planMosBulkDefaultUpdate(project, document, command.mos, netId),
        ],
      };
    }
    case "declare-global-net":
    case "remove-global-net":
      return planGlobalNetCommand(document, command);
    case "add-power-rail": {
      if (
        (command.start.x === command.end.x) ===
        (command.start.y === command.end.y)
      )
        throw new Error(
          "A Power Rail must be one non-zero horizontal or vertical segment",
        );
      const logical = resolveDocumentLogicalNets(document);
      const named = [...logical.byBaseNetId.entries()].find(
        ([, net]) =>
          foldNetName(net.name ?? "") === foldNetName(command.name ?? "VDD"),
      );
      // A rail of the same supply on the same line, overlapping or touching
      // this one, grows to cover both instead of doubling up with a second
      // label.
      const supplyNetId = command.netId ?? named?.[0];
      const supply = supplyNetId
        ? logical.byBaseNetId.get(supplyNetId)
        : undefined;
      const along = (point: { x: number; y: number }) =>
        command.start.y === command.end.y ? point.x : point.y;
      const across = (point: { x: number; y: number }) =>
        command.start.y === command.end.y ? point.y : point.x;
      for (const route of document.routes) {
        if (
          route.presentation !== "power-rail" ||
          !supply?.baseNetIds.includes(route.netId)
        )
          continue;
        const component = derivePowerRailComponent(document, route.id);
        if (!component || component.endpointJunctionIds.length !== 2) continue;
        const ends = component.endpointJunctionIds.map((id) =>
          document.junctions.find((junction) => junction.id === id)!,
        );
        // Both ends on the new rail's line: the same axis and the same line.
        if (ends.some((end) => across(end.position) !== across(command.start)))
          continue;
        const span = [...ends.map((end) => along(end.position))].sort(
          (left, right) => left - right,
        );
        const asked = [along(command.start), along(command.end)].sort(
          (left, right) => left - right,
        );
        if (asked[1]! < span[0]! || asked[0]! > span[1]!) continue;
        const low = Math.min(span[0]!, asked[0]!);
        const high = Math.max(span[1]!, asked[1]!);
        const point = (value: number) =>
          command.start.y === command.end.y
            ? { x: value, y: command.start.y }
            : { x: command.start.x, y: value };
        return {
          edits: [
            ...proposePowerRailSpan(
              document,
              resolver,
              route.id,
              point(low),
              point(high),
            ).edits,
          ],
        };
      }
      // GUI contact capture is intentional for its gesture. Agent geometry alone
      // is not permission to join other pins: only joinPins asks for it, and
      // pins left lying on the rail are named in a note (#2429).
      const construction = {
        instanceId: batchItem
          ? deriveStableId(
              "agent-rail",
              `${documentId}:${batchItem.sequence}`,
              String(batchItem.index),
            )
          : deriveStableId("agent-rail", `${documentId}:${sequence}`),
        start: command.start,
        end: command.end,
        ...((command.netId ?? named?.[0])
          ? { netId: (command.netId ?? named?.[0])! }
          : {}),
        netName: command.name ?? "VDD",
        labelEnd:
          command.labelEnd ??
          clearPowerRailLabelEnd(
            document,
            resolver,
            command.start,
            command.end,
            command.name ?? "VDD",
          ),
        ...(command.scope ? { scope: command.scope } : {}),
      };
      if (command.joinPins) {
        const plan = planVddRailEdits(document, construction, resolver);
        if (!plan.ok) throw new Error(plan.message);
        const edits = [
          ...plan.edits,
          ...railSupplyPinEdits(project, document, plan),
        ];
        if (!plan.expectedElectricalEffect) return { edits };
        const gate = gateRoutingOperationPlan(
          document,
          createRoutingOperationPlan(document, {
            intent: "connect",
            edits,
            diagnostics: [],
            expectedElectricalEffect: plan.expectedElectricalEffect,
          }),
          { symbolResolver: resolver },
        );
        if (!gate.ok) throw new Error(gate.message);
        return { edits: [...gate.edits] };
      }
      const plan = planVddRailEdits(document, construction);
      if (!plan.ok) throw new Error(plan.message);
      const unjoined = railUnjoinedPinsNote(
        document,
        resolver,
        plan.netId,
        command.start,
        command.end,
      );
      return {
        edits: [...plan.edits, ...railSupplyPinEdits(project, document, plan)],
        ...(unjoined ? { notes: [unjoined] } : {}),
      };
    }
    case "extend-power-rail":
      return {
        edits: [
          ...proposePowerRailSpan(
            document,
            resolver,
            command.routeId,
            command.start,
            command.end,
          ).edits,
        ],
      };
    case "batch": {
      // Plan each command against the preceding private result. Only the final
      // ordinary Project transaction reaches the live controller/history.
      let draft = project;
      const edits: ProjectStructureEdit[] = [];
      let onlyDocument = true;
      const sourceActions: number[] = [];
      // What each item's plan wants its caller told, such as the markers a
      // move carried (#1531), reaches the receipt as one call's would.
      const notes: AgentCommandPlanNote[] = [];
      for (const [index, item] of command.commands.entries()) {
        try {
          const current = draft.documents.find((d) => d.id === documentId)!;
          const plan = planBrowserAgentCommand(
            draft,
            documentId,
            createProjectSymbolResolver(draft, builtInSymbols),
            item,
            context,
            { sequence, index },
          );
          onlyDocument &&= !("structureEdits" in plan);
          if ("notes" in plan) {
            for (const note of plan.notes ?? [])
              notes.push({
                ...note,
                parameters: { ...note.parameters, actionIndex: index },
              });
          }
          const next: ProjectStructureEdit[] =
            "structureEdits" in plan
              ? [...plan.structureEdits]
              : plan.edits.length
                ? [
                    {
                      kind: "transact_document",
                      documentId,
                      expectedRevision: current.revision,
                      edits: [...plan.edits],
                    },
                  ]
                : [];
          if (!next.length) continue;
          const result = executeProjectTransaction(draft, {
            transactionId: `agent-command-plan-${index}`,
            projectId: draft.id,
            expectedStructureRevision: draft.structureRevision,
            actor: { kind: "agent", id: "command-planner" },
            edits: next,
          });
          if (!result.ok)
            throw new Error(`Batch command ${index}: ${result.error.message}`);
          draft = result.project;
          edits.push(...next);
          sourceActions.push(...next.map(() => index));
        } catch (error) {
          throw new AgentCommandPlanningError(
            index,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      return onlyDocument
        ? {
            edits: edits.flatMap((edit) =>
              edit.kind === "transact_document" ? edit.edits : [],
            ),
            sourceActions: edits.flatMap((edit, index) =>
              edit.kind === "transact_document"
                ? edit.edits.map(() => sourceActions[index]!)
                : [],
            ),
            ...(notes.length ? { notes } : {}),
          }
        : {
            structureEdits: edits,
            sourceActions,
            ...(notes.length ? { notes } : {}),
          };
    }
    case "move-annotation": {
      const annotation = document.annotations.find(
        (a) => a.id === command.annotationId,
      );
      if (!annotation) throw new Error("Annotation not found");
      if (annotation.locked) throw new Error("Annotation is locked");
      const routeGeometryRecords = document.routes.flatMap((route) => {
        const geometry = resolveRouteGeometry(document, resolver, route);
        return geometry ? [{ route, geometry }] : [];
      });
      const moved = draggedAnnotationAtPosition(
        { document, resolver, routeGeometryRecords, annotationGrid: 1 },
        annotation,
        command.position,
      );
      return {
        edits: [
          {
            kind: "upsert_schematic_annotation",
            // A label moved to a part's other side reads from its other end.
            annotation: command.alignment
              ? { ...moved, alignment: command.alignment }
              : moved,
          },
        ],
      };
    }
    case "place-components": {
      const edits: SchematicEdit[] = [];
      let changesInterface = false;
      for (const id of Object.keys(command.pinAnchors ?? {})) {
        if (!command.instances.some((item) => item.id === id))
          throw new Error(`Pin anchor targets an unknown new Instance: ${id}`);
      }
      for (const id of Object.keys(command.terminalDirections ?? {})) {
        const index = command.instances.findIndex((item) => item.id === id);
        if (index < 0)
          throw new Error(
            `Terminal direction targets an unknown new Instance: ${id}`,
          );
        if (!isCellInterfaceMarker(command.instances[index]!.symbolId))
          throw new AgentCommandPlanningError(
            index,
            `Terminal direction requires a Cell interface marker: ${id}`,
          );
      }
      for (const id of Object.keys(command.supplyScopes ?? {})) {
        const index = command.instances.findIndex((item) => item.id === id);
        const target = index >= 0 ? command.instances[index] : undefined;
        if (!target)
          throw new Error(
            `Supply scope targets an unknown new Instance: ${id}`,
          );
        if (!isSupplyPortSymbol(target.symbolId))
          throw new AgentCommandPlanningError(
            index,
            `scope requires a supply marker (vdd-port, named-ground): ${id}`,
          );
      }
      for (const id of Object.keys(command.displays ?? {})) {
        const index = command.instances.findIndex((item) => item.id === id);
        if (index < 0)
          throw new Error(`Display targets an unknown new Instance: ${id}`);
        if (
          isCellInterfaceMarker(command.instances[index]!.symbolId) ||
          command.instances[index]!.symbolId === "ground"
        )
          throw new AgentCommandPlanningError(
            index,
            `showReference and showValue are for devices; a Cell Pin or ground marker shows its Pin or Net name: ${id}`,
          );
      }
      const placed: Instance[] = [];
      for (const [index, source] of command.instances.entries()) {
        const pinAnchor = command.pinAnchors?.[source.id];
        let instance = source;
        if (pinAnchor) {
          try {
            instance = {
              ...source,
              placement: pinAnchoredPlacement(
                document,
                resolver,
                source,
                pinAnchor,
              ),
            };
          } catch (error) {
            throw new AgentCommandPlanningError(
              index,
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        if (!instance.placement)
          throw new Error("New component requires placement");
        // A part lands with its name alone, as a GUI insert does, whatever
        // values the call gives: its value, a MOS's W/L or a resistance,
        // shows from the start only when asked, the given one or else the
        // catalog default (#1435). Nothing appears only to be hidden again.
        const display = command.displays?.[source.id];
        // The catalog defaults and the Process's model, exactly as a GUI
        // placement of the same part in this Project gets them; parameters
        // the Agent gives still win.
        const binding = instance.netlist?.binding;
        const externalDefinition =
          binding?.kind === "external-subcircuit"
            ? project.externalSubcircuitDefinitions.find(
                ({ id }) => id === binding.definitionId,
              )
            : undefined;
        const modelTarget =
          binding?.kind === "model"
            ? binding.name
            : binding?.kind === "external-subcircuit"
              ? externalDefinition?.name
              : context.processModelTarget?.(project, instance.symbolId);
        // A bound call carries overrides for its chosen interface. Only a
        // reviewed MOS has a separate placement-geometry contract.
        const boundCall =
          binding?.kind === "subcircuit" ||
          (binding?.kind === "external-subcircuit" &&
            reviewedExternalDefinitionBinding(
              externalDefinition,
              instance.symbolId,
            )?.deviceClass !== "mos");
        const initialNetlist = boundCall
          ? undefined
          : placedInstanceNetlist(
              instance.symbolId,
              instance.netlist?.parameters ?? {},
              modelTarget,
              project,
              context.processProfile?.(),
            );
        if (boundCall && instance.netlist) {
          const issue = parameterIssue(
            project,
            instance,
            instance.netlist.parameters,
          );
          if (issue)
            throw new Error(`${instance.reference ?? instance.id}: ${issue}`);
        }
        if (binding && initialNetlist) delete initialNetlist.followGlobal;
        if (initialNetlist)
          instance = {
            ...instance,
            netlist: {
              ...initialNetlist,
              ...instance.netlist,
              parameters: {
                ...initialNetlist.parameters,
                ...instance.netlist?.parameters,
              },
            },
          };
        if (isCellInterfaceMarker(instance.symbolId)) {
          // The compact action's reference names a Cell terminal, not a
          // device. Use the GUI's interface planner and bound name display.
          const { reference, netlist: _netlist, ...port } = instance;
          const { terminalId, netId } = allocatePlacedCellPinIds(
            document,
            instance.id,
            edits,
          );
          const endpoint = {
            kind: "terminal" as const,
            instanceId: instance.id,
            pinName: "P",
          };
          const plan = planPlacedCellPin(project, documentId, resolver, {
            instance: port,
            terminalId,
            name: reference,
            precedingEdits: edits,
            netId,
            direction:
              command.terminalDirections?.[instance.id] ??
              (isSupplyPortSymbol(instance.symbolId) ? "inout" : "passive"),
            ...(command.supplyScopes?.[instance.id]
              ? { scope: command.supplyScopes[instance.id] }
              : {}),
            connectionEdits: [
              {
                kind: "connect_endpoints",
                from: endpoint,
                to: endpoint,
                newNetId: netId,
              },
            ],
          });
          for (const entry of plan) {
            if (
              entry.kind !== "transact_document" ||
              entry.documentId !== documentId
            )
              throw new Error(
                "Cell interface marker placement must target its owning Document",
              );
            if (
              entry.edits.some((edit) =>
                CELL_STRUCTURE_EDIT_KINDS.includes(edit.kind as never),
              )
            )
              changesInterface = true;
            edits.push(...entry.edits);
          }
          continue;
        }
        // A UJT asked for as Q1 is drawn Q1 and named the next free X: a Q
        // Reference would block its netlist call.
        let drawnName: string | undefined;
        if (
          instance.reference &&
          isDrawnReferenceName(
            instance.reference,
            drawnReferencePrefix(instance.symbolId),
          )
        ) {
          drawnName = instance.reference.trim();
          const { reference: _reference, ...unnamed } = instance;
          instance = unnamed;
        }
        // A part asked for under another prefix, an NMOS as NB, is drawn NB
        // and named MNB, as a Cell instance A1 exports as XA1 (#2429).
        let aliasName: string | undefined;
        if (!drawnName && instance.reference) {
          const policy = referencePolicyForInstance(instance, project);
          const asked = instance;
          const wrongPrefix =
            policy.kind === "required" &&
            referenceIssuesForInstance(
              createReferenceIndex(
                {
                  ...document,
                  instances: [...document.instances, ...placed, asked],
                },
                project,
              ),
              asked.id,
            ).some((issue) => issue.code === "WRONG_REFERENCE_PREFIX");
          if (wrongPrefix && policy.kind === "required") {
            aliasName = asked.reference!.trim();
            instance = { ...asked, reference: `${policy.prefix}${aliasName}` };
          }
        }
        instance = namedPlacement(project, document, placed, instance, index);
        placed.push(instance);
        const power = proposedStandalonePowerConnection(document, instance);
        if (power.rejected) throw new Error(power.rejected);
        const bodyContact = planMarkerMosBodyContactEdits(
          document,
          resolver,
          instance,
          power.powerNetId,
          edits,
        );
        edits.push(
          ...bodyContact.preludeEdits,
          { kind: "add_instance", instance },
          ...power.edits,
        );
        const bodyDomain = supplyMarkerBodyDomain(instance.symbolId);
        if (bodyDomain && power.powerNetId)
          edits.push(
            ...planInitialMosBulkDefault(
              document,
              bodyDomain,
              power.powerNetId,
              edits,
            ),
          );
        edits.push(...bodyContact.postEdits);
        // Its labels keep clear of the other parts and labels placed before
        // it in this batch as well as the drawing's: a stack placed in one
        // call had put each W/L over the part beside it (#1836). A repeated
        // ID is left for the commit to refuse, as before.
        const own = (annotation: Annotation) =>
          annotation.anchor.kind === "object" &&
          annotation.anchor.objectId === instance.id;
        const priorPlacedInstances = edits.flatMap((edit) =>
          edit.kind === "add_instance" && edit.instance.id !== instance.id
            ? [edit.instance]
            : [],
        );
        const priorAnnotations = edits.flatMap((edit) =>
          edit.kind === "upsert_schematic_annotation" && !own(edit.annotation)
            ? [edit.annotation]
            : [],
        );
        const drawn: SchematicDocument =
          priorPlacedInstances.length === 0 && priorAnnotations.length === 0
            ? document
            : {
                ...document,
                instances: [...document.instances, ...priorPlacedInstances],
                annotations: [
                  ...new Map(
                    [...document.annotations, ...priorAnnotations].map(
                      (annotation) => [annotation.id, annotation],
                    ),
                  ).values(),
                ],
              };
        edits.push(
          ...defaultInstanceDisplayAnnotations(
            drawn,
            instance,
            resolver,
            resolveDocumentStyleProfile(document.presentation),
            {
              ...(display?.showReference === undefined
                ? {}
                : { showDesignator: display.showReference }),
              showValue: display?.showValue === true,
              clearOfWiring: true,
              ...(drawnName ? { drawnName } : {}),
            },
          ).map((annotation): SchematicEdit => ({
            kind: "upsert_schematic_annotation",
            annotation,
          })),
        );
        if (aliasName !== undefined) {
          const labelled: SchematicDocument = {
            ...drawn,
            instances: [...drawn.instances, instance],
            annotations: [
              ...drawn.annotations,
              ...edits.flatMap((edit) =>
                edit.kind === "upsert_schematic_annotation" &&
                own(edit.annotation)
                  ? [edit.annotation]
                  : [],
              ),
            ],
          };
          const alias = planDisplayAlias({
            document: labelled,
            instanceId: instance.id,
            alias: aliasName,
            labelFor: instanceLabelAnnotationFor,
            newLabelFor: () => undefined,
          });
          if (!alias.ok)
            throw new AgentCommandPlanningError(index, alias.message);
          edits.push(...alias.edits);
        }
      }
      // Labels of parts already drawn that the new ones cover move clear.
      const settled = withLabelsClearOfPlacedParts(document, resolver, edits);
      // A BJT the Process maps to a reviewed subcircuit arrives bound to it,
      // with its definition, exactly as a GUI placement does.
      const plate = capacitorPlateNote(document, resolver, placed);
      const notes = plate ? { notes: [plate] } : {};
      const filled = context.processFill?.(project, documentId, settled);
      if (filled) return { structureEdits: filled, ...notes };
      // Keep mixed device/Port batches atomic, including the interface facts.
      return changesInterface
        ? {
            structureEdits: [
              {
                kind: "transact_document",
                documentId,
                expectedRevision: document.revision,
                edits: settled,
              },
            ],
            ...notes,
          }
        : { edits: settled, ...notes };
    }
    case "set-display-alias": {
      const { instanceId, annotationId } = command;
      if (annotationId !== undefined && instanceId === undefined) {
        const plan = planNetLabelAlias({
          document,
          annotationId,
          alias: command.text,
        });
        if (!plan.ok) throw new Error(plan.message);
        return {
          edits: plan.label
            ? [{ kind: "upsert_schematic_annotation", annotation: plan.label }]
            : [],
        };
      }
      if (instanceId === undefined || annotationId !== undefined)
        throw new Error(
          "set-display-alias takes exactly one of instanceId or annotationId",
        );
      const existingLabel = instanceLabelAnnotationFor(document, instanceId);
      const showReferenceEdits =
        !existingLabel || existingLabel.visible === false
          ? instanceDisplayEdits(document, resolver, [instanceId], {
              showReference: true,
            })
          : [];
      const shownLabel = showReferenceEdits.flatMap((edit) =>
        edit.kind === "upsert_schematic_annotation" &&
        edit.annotation.kind === "instance-label"
          ? [edit.annotation]
          : [],
      )[0];
      const plan = planDisplayAlias({
        document,
        instanceId,
        alias: command.text,
        labelFor: (current, id) => {
          const currentLabel = instanceLabelAnnotationFor(current, id);
          if (
            id === instanceId &&
            currentLabel &&
            currentLabel.visible === false &&
            shownLabel
          ) {
            return { ...shownLabel, visible: false };
          }
          return currentLabel;
        },
        newLabelFor: () => shownLabel,
      });
      if (!plan.ok) throw new Error(plan.message);
      const plannedIds = new Set(
        plan.edits.flatMap((edit) =>
          edit.kind === "upsert_schematic_annotation"
            ? [edit.annotation.id]
            : [],
        ),
      );
      const regroupEdits = showReferenceEdits.filter(
        (edit) =>
          edit.kind !== "upsert_schematic_annotation" ||
          !plannedIds.has(edit.annotation.id),
      );
      return { edits: [...plan.edits, ...regroupEdits] };
    }
    case "set-instance-display": {
      const found = command.instanceIds.map(
        (name) =>
          (
            document.instances.find((item) => item.id === name) ??
            document.instances.find((item) => item.reference === name)
          )?.id,
      );
      const instanceIds = found.filter((id) => id !== undefined);
      if (instanceIds.length < found.length)
        throw new Error(
          `no instance matches Reference or id ${command.instanceIds
            .filter((_, at) => found[at] === undefined)
            .map((name) => `"${name}"`)
            .join(", ")}`,
        );
      const edits = instanceDisplayEdits(
        document,
        resolver,
        instanceIds,
        command,
      );
      if (command.showParameters) {
        const desired = Object.fromEntries(
          Object.entries(command.showParameters).filter(
            (entry): entry is [string, boolean] => entry[1] !== undefined,
          ),
        );
        for (const id of new Set(instanceIds)) {
          const instance = document.instances.find((item) => item.id === id);
          if (!instance) throw new Error(`Instance not found: ${id}`);
          edits.push(
            ...instanceParameterVisibilityEdits(
              document,
              instance,
              resolver,
              desired,
            ),
          );
        }
      }
      // A block's VDD and VSS drawn as pins, as its Properties Supply pins
      // switch draws them (#1833, #1941), and a Cell's block the Pins its
      // Cell draws as supplies (#2855).
      if (command.showSupplyPins !== undefined) {
        const blocks: Instance[] = [];
        for (const id of new Set(instanceIds)) {
          const instance = document.instances.find((item) => item.id === id);
          if (!instance) throw new Error(`Instance not found: ${id}`);
          if (blockShowsSupplyPins(instance, resolver) !== undefined) {
            blocks.push(instance);
            continue;
          }
          if (componentSupplyPins(instance, resolver) === undefined)
            throw new Error(
              `${instance.reference ?? instance.id} (${instance.symbolId}) has no supply pins to show; showSupplyPins is for a block that takes VDD and VSS, such as an op-amp, a gate or a flip-flop, or a Cell's block whose Cell draws a supply Pin (VDD Power, Named Ground or a Power Rail)`,
            );
          const edit = supplyPinsEdit(instance, command.showSupplyPins);
          if (edit) edits.push(edit);
        }
        edits.push(
          ...blockSupplyPinsEdits(
            document,
            blocks,
            resolver,
            command.showSupplyPins,
          ),
        );
      }
      // A fully differential op-amp's VOCM drawn as a pin (#2443), its
      // supply pins as the call leaves them.
      if (command.showVocmPin !== undefined)
        for (const id of new Set(instanceIds)) {
          const instance = document.instances.find((item) => item.id === id);
          if (!instance) throw new Error(`Instance not found: ${id}`);
          if (componentVocmPin(instance, resolver) === undefined)
            throw new Error(
              `${instance.reference ?? instance.id} (${instance.symbolId}) has no VOCM pin; showVocmPin is for a fully differential op-amp`,
            );
          const supplied = edits.findLast(
            (edit) =>
              edit.kind === "set_instance_symbol" && edit.instanceId === id,
          );
          const edit = vocmPinEdit(
            supplied?.kind === "set_instance_symbol"
              ? {
                  ...instance,
                  symbolVariantId: supplied.symbolVariantId ?? undefined,
                }
              : instance,
            command.showVocmPin,
          );
          if (edit) edits.push(edit);
        }
      return { edits };
    }
    case "place-cell": {
      const child = project.documents.find(
        (item) => item.id === command.childDocumentId,
      );
      if (!child?.netlist)
        throw new Error("Cell needs a formal interface before placement");
      // Named as the GUI names a Cell instance: X and the next free number,
      // never the Instance ID, which would block the netlist.
      const { reference: _id, ...unnamed } = createHierarchyInstance(
        command.instanceId,
        child,
        command.placement,
      );
      const instance = namedPlacement(
        project,
        document,
        [],
        command.reference
          ? { ...unnamed, reference: command.reference }
          : unnamed,
        0,
      );
      if (command.pinAnchor)
        instance.placement = pinAnchoredPlacement(
          document,
          resolver,
          instance,
          command.pinAnchor,
        );
      const annotations = agentCellPlacementAnnotations(
        document,
        resolver,
        instance,
        child.netlist.name,
      );
      // Labels of parts already drawn that the block covers move clear.
      const placing: SchematicEdit[] = [
        { kind: "add_instance", instance },
        ...annotations.map((annotation): SchematicEdit => ({
          kind: "upsert_schematic_annotation",
          annotation,
        })),
      ];
      const moved = withLabelsClearOfPlacedParts(document, resolver, placing)
        .slice(placing.length)
        .flatMap((edit) =>
          edit.kind === "upsert_schematic_annotation" ? [edit.annotation] : [],
        );
      return {
        structureEdits: planPlaceCellInstance(project, documentId, instance, [
          ...annotations,
          ...moved,
        ]),
      };
    }
    case "place-existing": {
      const instance = document.instances.find(
        (item) => item.id === command.instanceId,
      );
      if (!instance || instance.placement)
        throw new Error("place-existing requires an unplaced Instance");
      // A pin anchor needs only the orientation (#1112).
      const placement = command.pinAnchor
        ? pinAnchoredPlacement(
            document,
            resolver,
            {
              ...instance,
              placement: command.placement ?? {
                position: { x: 0, y: 0 },
                rotation: 0,
                mirror: "none",
              },
            },
            command.pinAnchor,
          )
        : command.placement;
      if (!placement)
        throw new Error("place-existing needs a placement or a pinAnchor");
      const annotations = missingDefaultInstanceDisplayAnnotations(
        document,
        { ...instance, placement },
        resolver,
        resolveDocumentStyleProfile(document.presentation),
      );
      return {
        edits: [
          {
            kind: "place_instance",
            instanceId: instance.id,
            placement,
          },
          ...annotations.map((annotation): SchematicEdit => ({
            kind: "upsert_schematic_annotation",
            annotation,
          })),
        ],
      };
    }
    case "set-net-label": {
      const text: RichTextDocument =
        typeof command.text === "string"
          ? { runs: [{ kind: "text", value: command.text }] }
          : command.text;
      const existing = document.annotations.find(
        (item) => item.id === command.annotationId,
      );
      if (
        existing &&
        existing.kind !== "net-label" &&
        existing.kind !== "power-label"
      )
        throw new Error("The annotation is not a Net Label");
      // RichText that spells an existing label's name, by the rule the
      // schema holds a display to, restyles it and keeps the name: V over
      // an `in` subscript keeps V_in, and one text run shows it as written
      // (#1881).
      const currentName = existing
        ? resolveAnnotationName(document, existing)
        : "";
      const restyle =
        typeof command.text !== "string" &&
        currentName !== "" &&
        richTextPresentsIdentifier(text, currentName);
      // Otherwise plain text, a string or one text run, is a name: the label
      // shows it in its look rather than as bare text (#1521).
      const plainText =
        !restyle && text.runs.length === 1 && text.runs[0]?.kind === "text";
      // RichText that says nothing of weight is drawn in the role look's
      // bold, as every other name label is: an Agent's V_in written with a
      // subscript but no bold no longer sits regular beside bold names.
      const look = withDefaultWeight(true, text);
      const name = restyle ? currentName : flattenRichText(text).trim();
      const logical = resolveDocumentLogicalNets(document);
      const net =
        logical.byId.get(command.netId) ??
        logical.byBaseNetId.get(command.netId);
      if (!net) throw new Error("Net not found");
      const netId = existing?.netId ?? net.baseNetIds[0]!;
      if (!net.baseNetIds.includes(netId))
        throw new Error("Label belongs to another Net");
      if (
        existing?.kind === "power-label" &&
        existing.anchor.kind === "object"
      ) {
        // A restyle renames nothing, so it needs no marker, which a drawn
        // rail's label does not have.
        if (restyle)
          return {
            edits: [
              {
                kind: "upsert_schematic_annotation",
                annotation: { ...existing, formatOverride: look },
              },
            ],
          };
        const rename = planElectricalMarkerRename(
          document,
          existing.anchor.objectId,
          name,
        );
        if (rename.status === "rejected") throw new Error(rename.message);
        const edits = rename.status === "ready" ? [...rename.plan.edits] : [];
        const rebound = edits.find(
          (edit) =>
            edit.kind === "upsert_schematic_annotation" &&
            edit.annotation.id === existing.id,
        );
        return {
          edits: [
            ...edits,
            {
              kind: "upsert_schematic_annotation",
              annotation: {
                ...(rebound?.kind === "upsert_schematic_annotation"
                  ? rebound.annotation
                  : existing),
                // Plain text is a semantic rename. The shared marker planner
                // already preserves/customizes its look; only explicit RichText
                // replaces that format rather than erasing it with bare text.
                ...(plainText ? {} : { formatOverride: look }),
              },
            },
          ],
        };
      }
      const existingClaim = document.connectivityEvidence.find(
        (item) =>
          item.kind === "name-claim" &&
          item.owner.kind === "net-label" &&
          item.owner.annotationId === command.annotationId,
      );
      // A relabeled look of its own follows the new name; a label without
      // one takes the role look a new label gets (#1521).
      const labelFormat = plainText
        ? existing?.formatOverride
          ? renamedLabelFormat(
              existing,
              currentName,
              name,
              document.presentation,
            )
          : roleLabelFormat(
              net.powerDomain === "none" ? "voltage-node" : "supply",
              name,
            )
        : look;
      const nameRequest: Parameters<typeof planEnsureNamedNet>[1] = {
        candidateNetId: netId,
        name,
        evidenceId:
          existingClaim?.id ??
          deriveStableId(
            "connectivity-evidence",
            document.id,
            "net-label",
            netId,
            command.annotationId,
          ),
        owner: { kind: "net-label", annotationId: command.annotationId },
        scope:
          existingClaim?.kind === "name-claim"
            ? existingClaim.scope
            : (net.scope ?? "local"),
        ...(net.powerDomain === "vdd" || net.powerDomain === "ground"
          ? { powerDomain: net.powerDomain }
          : {}),
      };
      const labelRoute = existing
        ? resolveNetLabelOwnerRoute(document, existing)
        : document.routes.find((route) => route.netId === netId);
      const plan = labelRoute
        ? planEnsureNamedRoute(
            document,
            labelRoute.id,
            nameRequest,
            {
              ...(command.memberMap ? { memberMap: command.memberMap } : {}),
              ...(command.convertLegacy ? { convertLegacy: true } : {}),
            },
            resolver,
          )
        : planEnsureNamedNet(document, nameRequest);
      if (!plan.ok) throw new Error(plan.message);
      const fixed = command.placement === "fixed";
      if ((!existing || fixed) && !command.position)
        throw new Error("New or fixed Net Label requires position");
      const position =
        command.position ??
        (existing?.anchor.kind === "free"
          ? existing.anchor.position
          : undefined);
      const records = document.routes
        .filter((route) => net.baseNetIds.includes(route.netId))
        .flatMap((route) => {
          const geometry = resolveRouteGeometry(document, resolver, route);
          return geometry ? [{ route, geometry }] : [];
        });
      const attached =
        position && !fixed
          ? records
              .flatMap((record) => {
                const attachment = dragNetLabelAttachmentAtPoint(
                  [record],
                  position,
                  record.route.id,
                );
                return attachment
                  ? [{ ...attachment, routeId: record.route.id }]
                  : [];
              })
              .sort(
                (a, b) =>
                  Math.hypot(
                    a.labelPosition.x - position.x,
                    a.labelPosition.y - position.y,
                  ) -
                  Math.hypot(
                    b.labelPosition.x - position.x,
                    b.labelPosition.y - position.y,
                  ),
              )[0]
          : undefined;
      const createdPlacement =
        !existing && position && !fixed
          ? netLabelPlacementTargetAtPoint(
              records,
              position,
              Number.POSITIVE_INFINITY,
            )
          : null;
      // A new label stands as close over its wire as its text allows, as
      // one placed with the Net Label tool does (#1300).
      const createdGeometry = createdPlacement
        ? records.find(({ route }) => route.id === createdPlacement.routeId)
            ?.geometry
        : undefined;
      const created =
        createdPlacement && createdGeometry
          ? netLabelAttachmentForText(
              createdPlacement.routeAttachment,
              createdPlacement.labelPosition,
              createdPlacement.rotation ?? 0,
              netLabelBaselineForName(name, labelFormat, document.presentation),
              createdGeometry,
            )
          : createdPlacement
            ? {
                attachment: createdPlacement.routeAttachment,
                position: createdPlacement.labelPosition,
              }
            : null;
      const anchor = created
        ? {
            kind: "route" as const,
            ...created.attachment,
            orientation: "horizontal" as const,
            fallbackPosition: created.position,
          }
        : attached
          ? {
              kind: "route" as const,
              routeId: attached.routeId,
              legId: attached.legId,
              t: attached.t,
              normalOffset: attached.normalOffset,
              direction: "forward" as const,
              orientation: "horizontal" as const,
              fallbackPosition: attached.labelPosition,
            }
          : position
            ? { kind: "free" as const, position }
            : existing!.anchor;
      const annotation = {
        ...(existing ?? {
          id: command.annotationId,
          kind:
            net.powerDomain === "none"
              ? ("net-label" as const)
              : ("power-label" as const),
          anchor: { kind: "free" as const, position: command.position! },
          alignment: createdPlacement?.alignment ?? ("middle" as const),
          rotation: 0 as const,
          locked: false,
        }),
        content: undefined,
        netId: plan.netId,
        binding:
          existing?.binding?.kind === "net-name" &&
          (existing.binding.memberEndpoint || existing.binding.memberEndpoints)
            ? existing.binding
            : { kind: "net-name" as const, netId: plan.netId },
        formatOverride: labelFormat,
        anchor,
        ...(command.alignment ? { alignment: command.alignment } : {}),
      };
      const placed =
        created && createdGeometry
          ? netLabelAtClearSpot(
              document,
              resolver,
              annotation,
              labelFormat ?? labelTextDocument(name, document.presentation),
              createdGeometry,
              {
                preferStubEnd: command.placement === "stub-end",
                alignment: command.alignment,
              },
            )
          : annotation;
      const at =
        placed.anchor.kind === "free"
          ? placed.anchor.position
          : placed.anchor.fallbackPosition;
      return {
        edits: [
          ...plan.edits,
          { kind: "upsert_schematic_annotation", annotation: placed },
        ],
        ...(!existing
          ? {
              notes: [
                {
                  code: "NET_LABEL_PLACED",
                  message: `Net label "${name}" (${placed.id}) placed at (${at.x}, ${at.y})`,
                  objectIds: [placed.id],
                  parameters: {
                    annotationId: placed.id,
                    x: at.x,
                    y: at.y,
                    alignment: placed.alignment,
                  },
                },
              ],
            }
          : {}),
      };
    }
    case "set-model": {
      // The Netlist panel lists a Process's devices by their short names
      // (nfet_01v8 for SKY130's sky130_fd_pr__nfet_01v8); an Agent that
      // copies one means that device, not a new model of the same name.
      const device = document.instances.find(
        (instance) => instance.id === command.instanceId,
      );
      const symbolId = device?.symbolId;
      const model =
        (symbolId &&
          context.processTargetForShortName?.(
            project,
            symbolId,
            command.model,
          )) ||
        command.model;
      if (command.preserveValue) {
        const { edits, conversion } = planInstancePassiveConversion(
          project,
          documentId,
          command.instanceId,
          model,
        );
        return {
          structureEdits: edits,
          notes: [
            {
              code: processValueConversionCode(conversion),
              message: conversion.message,
              objectIds: [command.instanceId],
            },
          ],
        };
      }
      const profile = context.processProfile?.();
      if (profile && device && supportsGlobalModel(device.symbolId)) {
        const plan = planInstanceModelSelection(
          project,
          document,
          device,
          model,
          profile,
          {},
          { kind: "agent" },
        );
        if (plan.problem) throw new Error(plan.problem);
        return { structureEdits: plan.edits };
      }
      return {
        structureEdits: planSetDeviceModelTarget(
          project,
          documentId,
          command.instanceId,
          model,
          { selectGeneric: true },
        ),
      };
    }
    case "create-component-variant":
      return {
        structureEdits: prepareComponentVariant(
          project,
          documentId,
          command.instanceId,
          command.identity,
        ).edits,
      };
    case "apply-component-artwork": {
      return {
        structureEdits: planComponentArtworkApply(
          project,
          documentId,
          command.instanceId,
          command.definition,
        ),
      };
    }
    case "apply-component-definition":
      return {
        structureEdits: [planComponentDefinitionApply(project, command.edit)],
      };
    case "create-cell": {
      const child = createCellDocument(
        command.id,
        command.name,
        document.presentation,
      );
      return { structureEdits: planCreateCell(child) };
    }
    case "rename-cell":
      return {
        structureEdits: planRenameCell(project, command.id, command.name),
      };
    case "delete-cell":
      return { structureEdits: planDeleteCell(project, command.id) };
    // The hierarchy tree's own planners: one Project transaction each.
    case "set-top-cell":
      if (!project.documents.some((cell) => cell.id === command.id))
        throw new Error(`Cell not found: ${command.id}`);
      return {
        structureEdits:
          project.topDocumentId === command.id
            ? []
            : [{ kind: "set_top_document", documentId: command.id }],
      };
    case "make-unique-cell":
      return {
        structureEdits: planMakeUniqueCell(
          project,
          { documentId, instanceId: command.instanceId },
          command.id,
          command.name,
        ).edits,
      };
    case "replace-cell": {
      const uses = command.instanceIds.map((instanceId) => ({
        documentId,
        instanceId,
      }));
      return {
        structureEdits: planReplaceCell(
          project,
          command.allUses
            ? [
                ...new Map(
                  uses
                    .flatMap((use) => calleeUses(project, use))
                    .map((use) => [`${use.documentId}/${use.instanceId}`, use]),
                ).values(),
              ]
            : uses,
          command.replacementId,
        ),
      };
    }
    case "flatten-instance":
      return {
        structureEdits: planFlattenInstance(
          project,
          { documentId, instanceId: command.instanceId },
          sequence,
        ).edits,
      };
    case "cell-from-selection": {
      const refusal = cellFromSelectionRefusal(
        project,
        documentId,
        command.instanceIds,
      );
      if (refusal) throw new Error(refusal);
      return {
        structureEdits: planCellFromSelection(
          project,
          documentId,
          command.instanceIds,
          command.id,
          command.name,
          selectionCellPins(project, documentId, command.instanceIds),
          sequence,
        ).edits,
      };
    }
    case "bind-cell-parameter":
      return {
        structureEdits: planBindCellParameter(
          project,
          documentId,
          command.instanceId,
          command.field,
          command.name,
          command.defaultValue,
        ),
      };
    case "rename-cell-parameter":
      return {
        structureEdits: planRenameCellParameter(
          project,
          documentId,
          command.oldName,
          command.newName,
        ),
      };
    case "set-cell-parameter-default":
      return {
        structureEdits: planSetCellParameterDefault(
          project,
          documentId,
          command.name,
          command.defaultValue,
        ),
      };
    case "remove-cell-parameter":
      return {
        structureEdits: planRemoveCellParameter(
          project,
          documentId,
          command.name,
        ),
      };
    case "rename-cell-terminal":
      return {
        structureEdits: planRenameCellTerminal(
          project,
          documentId,
          command.terminalId,
          command.name,
          {
            mergeExistingPort: command.mergeExistingPort ?? false,
            ...(command.memberMap ? { memberMap: command.memberMap } : {}),
            ...(command.convertLegacy ? { convertLegacy: true } : {}),
          },
        ),
      };
    case "add-cell-terminal":
      return {
        structureEdits: planAddCellTerminal(
          project,
          documentId,
          command.net,
          command.direction,
        ),
      };
    case "remove-cell-terminal":
      return {
        structureEdits: planRemoveCellTerminal(
          project,
          documentId,
          command.terminalId,
        ),
      };
    case "set-cell-symbol-pins":
      return {
        structureEdits: planSetCellSymbolPins(
          project,
          documentId,
          command.pins ?? [],
          {
            pack: command.pack,
            pitch: command.pitch,
          },
        ),
      };
    case "set-cell-pin-order":
      return {
        structureEdits: planSetCellPinOrder(project, documentId, command.pins),
      };
    case "set-cell-symbol-size":
      return {
        structureEdits: planSetCellSymbolSize(project, documentId, command),
      };
    case "set-cell-symbol-artwork": {
      const { kind: _kind, ...input } = command;
      return {
        structureEdits: planSetCellSymbolArtwork(project, documentId, input),
      };
    }
    case "unplace":
      return {
        edits: planInstanceUnplacement(
          document,
          resolver,
          command.instanceIds,
          sequence,
        ),
      };
    case "reset-cell": {
      const plan = planCellReset(project, documentId, command.mode);
      const error = plan.diagnostics.find((item) => item.severity === "error");
      if (error) throw new Error(error.message);
      return { edits: plan.edits };
    }
    case "copy": {
      const clipboard = captureProjectCopy(
        project,
        document,
        command.selection,
      );
      if (!clipboard) throw new Error("The copy selection is empty");
      const plan = planProjectCopyPlacement(
        project,
        document,
        clipboard,
        command.offset,
        sequence,
      );
      return { structureEdits: plan.edits };
    }
    case "detach-move": {
      const plan = planDetachedMove(
        document,
        resolver,
        new Set(command.instanceIds),
        sequence,
      );
      const moves: SchematicEdit[] = command.instanceIds.map((instanceId) => {
        const instance = document.instances.find(
          (item) => item.id === instanceId,
        );
        if (!instance?.placement)
          throw new Error("Move requires a placed instance");
        return {
          kind: "move_instance",
          instanceId,
          position: {
            x: instance.placement.position.x + command.delta.x,
            y: instance.placement.position.y + command.delta.y,
          },
        };
      });
      return { edits: [...plan.edits, ...moves] };
    }
    case "align":
    case "transform": {
      const styleProfile = resolveDocumentStyleProfile(document.presentation);
      const routeGeometryRecords = document.routes.flatMap((route) => {
        const geometry = resolveRouteGeometry(document, resolver, route);
        return geometry ? [{ route, geometry }] : [];
      });
      const context = {
        document,
        resolver,
        styleProfile,
        routeGeometryRecords,
        annotationGrid: document.presentation.grid,
        selection: command.selection,
      };
      if (command.kind === "align") {
        const modes = {
          left: "left",
          right: "right",
          top: "top",
          bottom: "bottom",
          "center-x": "h-center",
          "center-y": "v-center",
        } as const satisfies Record<typeof command.mode, EdgeAlignmentMode>;
        const plan = planSelectionAlignment(context, modes[command.mode]);
        if (plan.blockingMessage) throw new Error(plan.blockingMessage);
        return { edits: plan.edits };
      }
      const input = command.transform;
      // A mirror about the selection's own axis carries labels and drawing
      // objects with the rest, exactly as the editor's Mirror command does.
      const selectionMirror = input.kind === "mirror" && !input.center;
      if (
        command.selection.annotationIds.length &&
        input.kind !== "translate" &&
        !selectionMirror
      ) {
        throw new Error(
          "Selected annotations support translation and mirroring about the selection here; use upsert_schematic_annotation for explicit rotation or anchor changes.",
        );
      }
      if (
        command.selection.draftingIds.length &&
        input.kind !== "translate" &&
        !(input.kind === "rotate" && !input.center) &&
        !selectionMirror
      ) {
        throw new Error(
          "Drafting objects support translation, in-place 45-degree rotation, and mirroring about the selection here. For other drafting transforms, submit upsert_drafting_object with the desired geometry.",
        );
      }
      const transform: TransformOperation =
        input.kind === "translate"
          ? input
          : input.kind === "rotate"
            ? {
                kind: input.kind,
                degrees: input.degrees,
                ...(input.center ? { center: input.center } : {}),
              }
            : {
                kind: input.kind,
                axis: input.axis,
                ...(input.center ? { center: input.center } : {}),
              };
      if (transform.kind !== "translate" && !transform.center) {
        let edits: SchematicEdit[] = [];
        let message = "";
        const controller = createSelectionTransformController({
          ...context,
          selectedInstanceIds: command.selection.instanceIds,
          transact: (next) => {
            edits.push(...next);
            return { ok: true };
          },
          setStatus: (next) => {
            message = next;
          },
        });
        if (transform.kind === "mirror")
          controller.mirror(
            transform.axis === "y" ? "left-right" : "top-bottom",
          );
        else
          controller.rotate(
            (transform.degrees > 180
              ? transform.degrees - 360
              : transform.degrees) as 45 | -45 | 90 | -90 | 135 | -135 | 180,
          );
        if (!edits.length && message) throw new Error(message);
        return { edits };
      }
      const plan = planRoutingTransform(
        document,
        resolver,
        command.selection,
        transform,
      );
      const error = plan.diagnostics.find((item) => item.severity === "error");
      if (error) throw new Error(error.message);
      const annotationEdits: SchematicEdit[] = [];
      if (input.kind === "translate") {
        const moving = new Set([
          ...plan.affected.instances,
          ...plan.affected.internalJunctions,
          ...plan.affected.internalRoutes,
          ...command.selection.draftingIds,
        ]);
        for (const id of new Set(command.selection.draftingIds)) {
          const object = document.drafting?.objects.find(
            (item) => item.id === id,
          );
          if (!object) throw new Error(`Drafting object not found: ${id}`);
          if (object.locked)
            throw new Error(`Drafting object is locked: ${id}`);
          const anchors = [
            object.anchor,
            ...(object.kind === "arrow" ? [object.from, object.to] : []),
            ...(object.kind === "leader" || object.kind === "callout"
              ? [object.target]
              : []),
          ];
          for (const anchor of anchors) {
            if (anchor.kind === "free") continue;
            const owner =
              anchor.kind === "object" ? anchor.objectId : anchor.routeId;
            if (!moving.has(owner))
              throw new Error(
                `Drafting object ${id} is attached to ${owner}; move its owner or use upsert_drafting_object for an explicit anchor change`,
              );
          }
          annotationEdits.push({
            kind: "upsert_drafting_object",
            object: translateDraftingObject(
              object,
              input.delta,
              document.presentation.grid,
            ),
          });
        }
        for (const id of new Set(command.selection.annotationIds)) {
          const annotation = document.annotations.find((a) => a.id === id);
          if (!annotation) throw new Error(`Annotation not found: ${id}`);
          if (annotation.locked) throw new Error(`Annotation is locked: ${id}`);
          // Attached displays already follow their selected owner exactly once.
          if (
            annotation.anchor.kind === "object" &&
            (command.selection.instanceIds.includes(
              annotation.anchor.objectId,
            ) ||
              command.selection.junctionIds.includes(
                annotation.anchor.objectId,
              ))
          )
            continue;
          const geometryContext = {
            document,
            resolver,
            routeGeometryRecords,
            annotationGrid: 1,
          };
          const position = annotationDragPosition(geometryContext, annotation);
          annotationEdits.push({
            kind: "upsert_schematic_annotation",
            annotation: draggedAnnotationAtPosition(
              geometryContext,
              annotation,
              { x: position.x + input.delta.x, y: position.y + input.delta.y },
            ),
          });
        }
      }
      const edits = [...plan.edits, ...annotationEdits];
      return {
        edits:
          command.selection.junctionIds.length && edits.length
            ? [
                ...checkedJunctionTransform(
                  document,
                  resolver,
                  { ...plan, edits },
                  command.selection.junctionIds,
                ),
              ]
            : edits,
      };
    }
  }
}

/**
 * What arrange-labels left alone and why, so an arrangement that changed
 * nothing is not a mystery (#1414).
 */
function labelsLeftInPlaceNote(
  document: SchematicDocument,
  left: readonly LabelLeftInPlace[],
): AgentCommandPlanNote {
  const why = {
    locked: "locked",
    rotated: "turned",
    custom: "custom-styled",
    moved: "moved by hand",
    clear: "moved by hand and clear",
    crowded: "no clear place nearby",
    unarranged: "reported, not moved by a repair",
  } as const;
  const listed = left.map((label) => {
    const part =
      label.instanceId === null
        ? null
        : (document.instances.find((item) => item.id === label.instanceId)
            ?.reference ?? label.instanceId);
    return `${part === null ? "" : `${part}'s `}${label.labelId} (${why[label.reason]})`;
  });
  const hint = left.some((label) => label.reason === "moved")
    ? "; includeManual:true repairs hand-moved labels the label findings report"
    : "";
  return {
    code: "LABELS_LEFT_IN_PLACE",
    message: `arrange-labels left ${left.length} label${left.length === 1 ? "" : "s"} in place: ${listed.join(", ")}${hint}`,
    objectIds: left.map((label) => label.labelId),
  };
}

function labelsValuesHiddenNote(
  document: SchematicDocument,
  hiddenValueIds: readonly string[],
): AgentCommandPlanNote {
  const listed = hiddenValueIds.map((id) => {
    const ann = document.annotations.find((item) => item.id === id);
    const ownerId =
      ann?.anchor.kind === "object" ? ann.anchor.objectId : undefined;
    const part = ownerId
      ? (document.instances.find((item) => item.id === ownerId)?.reference ??
        ownerId)
      : null;
    return `${part === null ? "" : `${part}'s `}${id}`;
  });
  return {
    code: "LABELS_VALUES_HIDDEN",
    message: `arrange-labels hid ${hiddenValueIds.length} crowded value label${hiddenValueIds.length === 1 ? "" : "s"} (netlist parameters untouched): ${listed.join(", ")}`,
    objectIds: [...hiddenValueIds],
  };
}
