import {
  planInstanceModelSelection,
  supportsModelSelection,
} from "../netlist-export/model-selection";
import type { NetlistExportProfile } from "../netlist-export/netlist-process-presets";
import {
  gateRoutingOperationPlan,
  executeProjectTransaction,
  instanceArrayRange,
  planCreateInstanceArray,
  instanceValueAnnotation,
  planPinChangeRouteClearance,
  planRenameCellTerminal,
  planSetDeviceModelTarget,
  planSetVddConnectionMode,
  type ExpectedElectricalEffect,
  type ProjectStructureEdit,
  type RoutingOperationIntent,
  type SchematicEdit,
} from "@icm/edit-engine";
import {
  displayableInstanceValue,
  resolveDocumentLogicalNets,
} from "@icm/derived";
import {
  canonicalParameterValues,
  instanceParameterContract,
} from "@icm/devices";
import {
  collapsedArrayReference,
  isSupplyPortSymbol,
  type CircuitProject,
  type Instance,
  type SchematicDocument,
} from "@icm/model";
import {
  drawnReferencePrefix,
  isDrawnReferenceName,
  type SymbolResolver,
} from "@icm/symbols";

import { snapCoordinate } from "../../snap/engine";
import { instanceLabelAnnotationFor } from "../instance-display/default-instance-display";
import { instanceDisplayEdits } from "../instance-display/instance-display-edits";
import { instanceParameterVisibilityEdits } from "@icm/edit-engine";
import { withStruckLabelsArranged } from "../instance-display/struck-label-arrangement";
import {
  blockShowsSupplyPins,
  blockSupplyPinsEdits,
} from "./block-supply-pins";
import type { ComponentPropertyCodeValue } from "./component-property-code";
import { planComponentPropertyCodeEdits } from "./component-property-code-edits";
import { planElectricalMarkerName } from "./electrical-marker-name";
import { planDisplayAlias, shownPartName } from "./group-naming";
import { planPropertyContactMove } from "./property-contact-move";
import { planSwitchControl, switchControlOf } from "./switch-control";

export interface PropertyApplyContext {
  project: CircuitProject;
  document: SchematicDocument;
  resolver: SymbolResolver;
  instance: Instance;
  /**
   * The model or external subcircuit Properties shows for the part. Only a
   * changed `netlistTarget` reads it; left out, it is the model binding.
   */
  currentTarget?: string;
  modelProfile?: NetlistExportProfile;
  /** Parameters supplied directly by an action, even at their placement value. */
  explicitlySetParameters?: readonly string[];
  /**
   * Parts a typed move carries by the same step, as one piece with this one.
   * Properties carries none; an Agent's move carries the markers that stand
   * on the part's pins with no wire (#1531).
   */
  carriedInstanceIds?: readonly string[];
  /**
   * Whether a typed move joins a pin or wire it lands on. Properties joins,
   * as a drag does; an Agent's move joins only when asked (`join: true`).
   */
  connectAtDrop?: boolean;
}

/** How one Properties apply commits, decided before anything is written. */
export type PropertyApplyPlan =
  | { kind: "unchanged" }
  | { kind: "rejected"; message: string; missingParameters?: string[] }
  | {
      kind: "structure";
      structureEdits: ProjectStructureEdit[];
      modelMessage?: string;
    }
  | {
      kind: "connectivity";
      intent: RoutingOperationIntent;
      edits: SchematicEdit[];
      expectedElectricalEffect: ExpectedElectricalEffect;
    }
  | { kind: "edits"; edits: SchematicEdit[] };

/**
 * Everything Apply in Properties does to one part, as a plan: the Agent's
 * property actions call it too, so a part changed either way comes out the
 * same. Throws when the value contradicts itself (the planner's own errors).
 */
export function planPropertyApply(
  context: PropertyApplyContext,
  input: ComponentPropertyCodeValue,
): PropertyApplyPlan {
  const { document, instance } = context;
  const collapsed = collapsedArrayReference(document, instance.id);
  if (
    collapsed &&
    input.displayName === collapsed &&
    instanceLabelAnnotationFor(document, instance.id)?.binding?.kind ===
      "instance-reference"
  )
    input = { ...input, displayName: instance.reference! };
  const boundName =
    input.displayName !== undefined &&
    instanceLabelAnnotationFor(document, instance.id)?.binding?.kind ===
      "instance-reference"
      ? input.displayName
      : undefined;
  const name = [input.netlistName, boundName].find(
    (value) =>
      value !== undefined &&
      value !== instance.reference &&
      instanceArrayRange(value),
  );
  const range = name && instanceArrayRange(name);
  if (!range || !instance.reference)
    return planScalarProperties(context, input);
  if (
    [boundName, input.netlistName].some(
      (value) =>
        value !== undefined && value !== instance.reference && value !== name,
    )
  )
    return {
      kind: "rejected",
      message:
        "name and netlistName must agree while the label follows its netlist name",
    };

  const seedPlan = planScalarProperties(context, {
    ...input,
    ...(input.netlistName === name ? { netlistName: instance.reference } : {}),
    ...(boundName === name ? { displayName: instance.reference } : {}),
  });
  if (seedPlan.kind === "rejected") return seedPlan;
  if (seedPlan.kind === "unchanged")
    return {
      kind: "edits",
      edits: planCreateInstanceArray(document, instance.id, range),
    };

  // Clone the seed as it will be after this same Apply (including model and parameter edits).
  const documentEdit = {
    kind: "transact_document" as const,
    documentId: document.id,
    expectedRevision: document.revision,
    edits: seedPlan.kind === "structure" ? [] : seedPlan.edits,
  };
  const structureEdits =
    seedPlan.kind === "structure" ? seedPlan.structureEdits : [documentEdit];
  const result = executeProjectTransaction(context.project, {
    projectId: context.project.id,
    expectedStructureRevision: context.project.structureRevision,
    transactionId: "preview-array-seed",
    actor: { kind: "human", id: "planner" },
    edits: structureEdits,
  });
  if (!result.ok) return { kind: "rejected", message: result.error.message };
  const candidate = result.project.documents.find(
    (cell) => cell.id === document.id,
  )!;
  const members = planCreateInstanceArray(candidate, instance.id, range);
  if (seedPlan.kind === "structure") {
    const owner = structureEdits.findLast(
      (edit) =>
        edit.kind === "transact_document" && edit.documentId === document.id,
    );
    if (owner?.kind === "transact_document") owner.edits.push(...members);
    else structureEdits.push({ ...documentEdit, edits: members });
    return seedPlan;
  }
  return { ...seedPlan, edits: [...seedPlan.edits, ...members] };
}

function planScalarProperties(
  context: PropertyApplyContext,
  input: ComponentPropertyCodeValue,
): PropertyApplyPlan {
  const { project, document, resolver, instance } = context;
  // A choice typed in another spelling it accepts, such as the Unicode minus
  // for an adder's `-`, is stored as the choice.
  const contract = input.parameters
    ? instanceParameterContract(project, instance)
    : undefined;
  const canonical: ComponentPropertyCodeValue =
    contract && input.parameters
      ? {
          ...input,
          parameters: canonicalParameterValues(
            { parameters: contract.definitions },
            input.parameters,
          ),
        }
      : input;
  // A UJT, PUT or Shockley diode renamed Q2 or D2 is drawn so by a display
  // alias: its Reference stays the X call a Q or D name would block.
  const drawnPrefix = drawnReferencePrefix(instance.symbolId);
  const drawn = (name: string | undefined) =>
    name !== undefined && isDrawnReferenceName(name, drawnPrefix);
  const shownName = instance.reference
    ? shownPartName(
        instanceLabelAnnotationFor(document, instance.id),
        instance.reference,
      )
    : undefined;
  const drawnName = [canonical.netlistName, canonical.displayName]
    .filter(drawn)
    .map((name) => name!.trim())
    .find((name) => name !== shownName);
  const {
    netlistName: _netlistName,
    displayName: _displayName,
    ...unnamed
  } = canonical;
  const value: ComponentPropertyCodeValue = {
    ...unnamed,
    ...(canonical.netlistName !== undefined && !drawn(canonical.netlistName)
      ? { netlistName: canonical.netlistName }
      : {}),
    ...(canonical.displayName !== undefined && !drawn(canonical.displayName)
      ? { displayName: canonical.displayName }
      : {}),
  };
  // Formal Pin names own a Cell interface, never a display alias.
  const formalTerminal = document.netlist?.terminals.find((terminal) =>
    terminal.interfaceInstanceIds.includes(instance.id),
  );
  const { displayName, ...nonNameValues } = value;
  const terminalEdits =
    formalTerminal &&
    displayName !== undefined &&
    displayName !== formalTerminal.name
      ? planRenameCellTerminal(
          project,
          document.id,
          formalTerminal.id,
          displayName,
          { mergeExistingPort: true },
        )
      : [];
  // A Cell's block hides its supply Pins as its own variant, keeping each on
  // its Net (#2855).
  const blockSupplyPins =
    blockShowsSupplyPins(instance, resolver) !== undefined
      ? value.appearance?.supplyPins
      : undefined;
  const planned = formalTerminal ? nonNameValues : value;
  const edits: SchematicEdit[] = planComponentPropertyCodeEdits(
    document,
    instance,
    blockSupplyPins === undefined || !planned.appearance
      ? planned
      : {
          ...planned,
          appearance: (({ supplyPins: _supplyPins, ...rest }) => rest)(
            planned.appearance,
          ),
        },
    context.explicitlySetParameters,
  );
  if (blockSupplyPins !== undefined)
    edits.push(
      ...blockSupplyPinsEdits(document, [instance], resolver, blockSupplyPins),
    );
  if (drawnName !== undefined) {
    const alias = planDisplayAlias({
      document,
      instanceId: instance.id,
      alias: drawnName,
      labelFor: instanceLabelAnnotationFor,
      newLabelFor: (current, instanceId) =>
        instanceDisplayEdits(current, resolver, [instanceId], {
          showReference: true,
        }).flatMap((edit) =>
          edit.kind === "upsert_schematic_annotation" &&
          edit.annotation.kind === "instance-label"
            ? [edit.annotation]
            : [],
        )[0],
    });
    if (!alias.ok) return { kind: "rejected", message: alias.message };
    edits.push(...alias.edits);
  }
  // Swapped inputs and other pin changes draw the wires they stretch clear
  // of other Nets (#1309).
  edits.push(...planPinChangeRouteClearance(document, resolver, edits));
  if (!instance.placement && value.placement) {
    edits.push({
      kind: "place_instance",
      instanceId: instance.id,
      placement: {
        position: {
          x: snapCoordinate(
            value.placement.coordinate[0],
            document.presentation.grid,
          ),
          y: snapCoordinate(
            value.placement.coordinate[1],
            document.presentation.grid,
          ),
        },
        rotation: value.placement.rotation,
        mirror: value.placement.mirror,
      },
    });
  }
  const candidateInstance = {
    ...instance,
    ...(value.parameters && instance.netlist
      ? {
          netlist: {
            ...instance.netlist,
            parameters: Object.fromEntries(
              Object.entries(value.parameters).filter(
                ([, raw]) => raw.trim() !== "",
              ),
            ),
          },
        }
      : {}),
  };
  const candidateDocument = {
    ...document,
    instances: document.instances.map((item) =>
      item.id === instance.id ? candidateInstance : item,
    ),
  };
  if (value.display?.parameters) {
    // Apply visibility before movement so the transaction transforms new and
    // retained parameter anchors exactly once.
    edits.unshift(
      ...instanceParameterVisibilityEdits(
        candidateDocument,
        candidateInstance,
        resolver,
        value.display.parameters,
      ),
    );
  }
  const desiredReference = value.display?.visualAnnotation;
  const label = instanceLabelAnnotationFor(document, instance.id);
  const currentReference = label !== undefined && label.visible !== false;
  // A switch's control is its label's phase: one label edit writes the phase
  // and shows or hides it as asked.
  const switchControl = value.switchControl;
  if (
    switchControl !== undefined &&
    switchControl !== switchControlOf(project, document, instance)
  ) {
    const plan = planSwitchControl({
      document,
      instanceId: instance.id,
      control: switchControl,
      visible: desiredReference ?? currentReference,
      labelFor: instanceLabelAnnotationFor,
      newLabelFor: (current, instanceId) =>
        instanceDisplayEdits(current, resolver, [instanceId], {
          showReference: true,
        }).flatMap((edit) =>
          edit.kind === "upsert_schematic_annotation" &&
          edit.annotation.kind === "instance-label"
            ? [edit.annotation]
            : [],
        )[0],
    });
    if (!plan.ok) return { kind: "rejected", message: plan.message };
    edits.push(...plan.edits);
  } else if (
    typeof desiredReference === "boolean" &&
    desiredReference !== currentReference
  ) {
    edits.push(
      ...instanceDisplayEdits(document, resolver, [instance.id], {
        showReference: desiredReference,
      }),
    );
  }
  const desiredValue = value.display?.value;
  const valueLabel = instanceValueAnnotation(document, instance.id);
  const currentValue = valueLabel !== null && valueLabel.visible !== false;
  if (typeof desiredValue === "boolean" && desiredValue !== currentValue) {
    if (
      desiredValue &&
      displayableInstanceValue(candidateInstance, resolver).kind !==
        "displayable"
    ) {
      return {
        kind: "rejected",
        message: "Set a valid component value before enabling its display",
      };
    }
    edits.push(
      ...instanceDisplayEdits(candidateDocument, resolver, [instance.id], {
        showValue: desiredValue,
      }),
    );
  }
  const supplyMarker = isSupplyPortSymbol(instance.symbolId)
    ? instance
    : undefined;
  if (value.netName !== undefined) {
    const portNet = supplyMarker
      ? document.nets.find((net) =>
          net.terminals.some((terminal) => terminal.instanceId === instance.id),
        )
      : undefined;
    const portLogicalName = portNet
      ? resolveDocumentLogicalNets(document).byBaseNetId.get(portNet.id)?.name
      : undefined;
    if (value.netName !== portLogicalName) {
      const markerPlan = planElectricalMarkerName(
        document,
        instance.id,
        value.netName,
      );
      if (markerPlan.status === "rejected") {
        return { kind: "rejected", message: markerPlan.message };
      }
      if (markerPlan.status === "ready") {
        const gate = gateRoutingOperationPlan(
          document,
          markerPlan.operationPlan,
          { symbolResolver: resolver },
        );
        if (!gate.ok) return { kind: "rejected", message: gate.message };
        edits.push(...gate.edits);
      }
    }
  }
  const currentTarget =
    context.currentTarget ??
    (instance.netlist?.binding?.kind === "model"
      ? instance.netlist.binding.name
      : "");
  let modelMessage: string | undefined;
  let targetEdits: ProjectStructureEdit[] = [];
  if (
    value.netlistTarget !== undefined &&
    value.netlistTarget !== currentTarget
  ) {
    if (
      context.modelProfile &&
      supportsModelSelection(project, instance.symbolId)
    ) {
      const index = edits.findIndex(
        (edit) =>
          edit.kind === "patch_instance_netlist_parameters" &&
          edit.instanceId === instance.id,
      );
      const patch = index < 0 ? undefined : edits[index];
      const supplied =
        patch?.kind === "patch_instance_netlist_parameters"
          ? {
              ...Object.fromEntries(
                (patch.unset ?? []).map((key) => [key, ""]),
              ),
              ...patch.set,
            }
          : {};
      const plan = planInstanceModelSelection(
        project,
        document,
        instance,
        value.netlistTarget,
        context.modelProfile,
        supplied,
      );
      if (plan.problem)
        return {
          kind: "rejected",
          message: plan.problem,
          missingParameters: plan.missingParameters,
        };
      if (index >= 0) edits.splice(index, 1);
      modelMessage = plan.message;
      targetEdits = plan.edits;
    } else {
      targetEdits = planSetDeviceModelTarget(
        project,
        document.id,
        instance.id,
        value.netlistTarget,
      );
    }
  }
  const currentConnection = supplyMarker
    ? formalTerminal
      ? "cell-pin"
      : "global"
    : undefined;
  const connectionEdits: ProjectStructureEdit[] =
    supplyMarker &&
    value.connection !== undefined &&
    value.connection !== currentConnection
      ? planSetVddConnectionMode(
          project,
          document.id,
          supplyMarker.id,
          value.connection,
        )
      : [];
  const structureEdits = [...terminalEdits, ...targetEdits, ...connectionEdits];
  if (edits.length === 0 && structureEdits.length === 0)
    return { kind: "unchanged" };
  if (structureEdits.length > 0) {
    // Merge structural document edits with the draft into one project
    // transaction and one undo boundary. Labels the draft's redrawn wires
    // newly run through move clear here too (#1366).
    const arranged = withStruckLabelsArranged(document, resolver, edits);
    const documentEdit = structureEdits.find(
      (edit) =>
        edit.kind === "transact_document" && edit.documentId === document.id,
    );
    if (documentEdit?.kind === "transact_document")
      documentEdit.edits.push(...arranged);
    else if (arranged.length)
      structureEdits.push({
        kind: "transact_document",
        documentId: document.id,
        expectedRevision: document.revision,
        edits: arranged,
      });
    return {
      kind: "structure",
      structureEdits,
      ...(modelMessage ? { modelMessage } : {}),
    };
  }
  // A typed coordinate lands the part as a drag would, joining a pin it now
  // lies on.
  const contactMove = planPropertyContactMove(
    document,
    resolver,
    instance,
    edits,
    context.carriedInstanceIds,
    context.connectAtDrop ?? true,
  );
  if (contactMove && !contactMove.ok)
    return { kind: "rejected", message: contactMove.message };
  // Labels the moved or changed part's wires newly strike move clear (#1366).
  return contactMove
    ? {
        kind: "connectivity",
        intent: contactMove.intent,
        edits: withStruckLabelsArranged(document, resolver, contactMove.edits),
        expectedElectricalEffect: contactMove.expectedElectricalEffect,
      }
    : {
        kind: "edits",
        edits: withStruckLabelsArranged(document, resolver, edits),
      };
}
