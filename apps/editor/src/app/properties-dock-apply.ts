import {
  displayableInstanceValue,
  instanceSupportsValueAnnotation,
} from "@icm/derived";
import {
  instanceArrayRange,
  planCreateInstanceArray,
  planRenameCellTerminal,
  type ExpectedElectricalEffect,
  type ProjectStructureEdit,
  type RoutingOperationIntent,
  type SchematicEdit,
} from "@icm/edit-engine";
import type { CircuitProject, Instance, SchematicDocument } from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

import { planMosBulkDefaultUpdate } from "../features/component-insert/mos-bulk-defaults";
import { documentTextFaceForFont } from "../features/editor-shell/document-font";
import {
  mosBulkDefaultNetIdFromCode,
  type CanvasPreferenceCodeValue,
  type DocumentSettingsCodeValue,
} from "../features/editor-shell/document-settings-code";
import { normalizedStyleOverrides } from "../features/editor-shell/style-knobs";
import { instanceDisplayEdits } from "../features/instance-display/instance-display-edits";
import { withStruckLabelsArranged } from "../features/instance-display/struck-label-arrangement";
import type { NetlistExportProfile } from "../features/netlist-export/netlist-process-presets";
import { batchAnnotationEdits } from "../features/properties/batch-property-apply";
import type { ComponentPropertyCodeValue } from "../features/properties/component-property-code";
import type {
  GroupPropertyCodeContext,
  GroupPropertyCodeValue,
  GroupPropertyMixedValue,
} from "../features/properties/group-property-code";
import {
  groupVisibilityTargets,
  planGroupPropertyCodeEdits,
} from "../features/properties/group-property-code-edits";
import {
  groupNamingStatus,
  planGroupNaming,
} from "../features/properties/group-naming";
import {
  groupBatchName,
  groupRenames,
  mergeRenamePlans,
} from "../features/properties/group-renames";
import { planPropertyApply } from "../features/properties/property-apply-plan";
import type { applyLabelSubscriptCase } from "../features/text-editing/label-subscript-case";
import { instanceLabelAnnotationFor } from "./editor-document-helpers";

type DocumentRoute = SchematicDocument["routes"][number];
type DocumentAnnotation = SchematicDocument["annotations"][number];

type DockApplyResult = { ok: true } | { ok: false; message: string };

interface DocumentSettingsApplyDeps {
  project: CircuitProject;
  document: SchematicDocument;
  resolver: SymbolResolver;
  canvas: CanvasPreferenceCodeValue;
  setGridDotsVisible: (showGrid: boolean) => void;
  setAnnotationGrid: (pitch: 1 | 5 | 10) => void;
  setDrawAngleMode: (mode: CanvasPreferenceCodeValue["drawAngle"]) => void;
  setWheelBehavior: (
    behavior: CanvasPreferenceCodeValue["scrollBehavior"],
  ) => void;
  commitProjectStructure: (
    nextProject: CircuitProject,
    activeDocumentId: string,
  ) => void;
  transact: (edits: SchematicEdit[]) => { ok: boolean };
  setStatus: (message: string) => void;
}

/**
 * Applies a validated Document Settings JSON submission to presentation style,
 * MOS bulk defaults, label subscript formatting, and editor canvas preferences.
 */
export function applyDocumentSettingsFromDock(
  deps: DocumentSettingsApplyDeps,
  value: DocumentSettingsCodeValue,
  current: DocumentSettingsCodeValue,
  applyLabels: typeof applyLabelSubscriptCase,
): DockApplyResult {
  const { project, document, resolver, canvas } = deps;
  const edits: SchematicEdit[] = [];
  const appearanceChanged =
    JSON.stringify(value.appearance) !== JSON.stringify(current.appearance);
  if (
    appearanceChanged ||
    value.font !== current.font ||
    value.crossings !== current.crossings
  ) {
    edits.push({
      kind: "set_presentation_style",
      styleProfileId: document.presentation.styleProfileId,
      ...(appearanceChanged
        ? {
            styleOverrides: normalizedStyleOverrides(value.appearance),
          }
        : {}),
      ...(value.font !== current.font
        ? {
            textFace: documentTextFaceForFont(value.font),
          }
        : {}),
      ...(value.crossings !== current.crossings
        ? {
            crossingStyle: value.crossings === "hop" ? "hop" : null,
          }
        : {}),
    });
  }
  if (value.bulkDefaults.nmos !== current.bulkDefaults.nmos) {
    edits.push(
      ...planMosBulkDefaultUpdate(
        project,
        document,
        "nmos",
        mosBulkDefaultNetIdFromCode(document, "nmos", value.bulkDefaults.nmos),
      ),
    );
  }
  if (value.bulkDefaults.pmos !== current.bulkDefaults.pmos) {
    edits.push(
      ...planMosBulkDefaultUpdate(
        project,
        document,
        "pmos",
        mosBulkDefaultNetIdFromCode(document, "pmos", value.bulkDefaults.pmos),
      ),
    );
  }
  if (JSON.stringify(value.labels) !== JSON.stringify(current.labels)) {
    try {
      deps.commitProjectStructure(
        applyLabels(
          project,
          document.id,
          value.labels.subscript_case,
          resolver,
          edits,
          value.labels.subscript_italic,
          {
            underscoreSubscript: value.labels.underscore_subscript,
            subscriptAfterFirst: value.labels.subscript_after_first,
            firstLetterItalic: value.labels.first_letter_italic,
          },
        ),
        document.id,
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Could not rename labels";
      deps.setStatus(message);
      return { ok: false, message };
    }
  } else if (edits.length > 0 && !deps.transact(edits).ok) {
    return {
      ok: false,
      message: "Properties code was rejected",
    };
  }
  if (value.canvas.showGrid !== canvas.showGrid)
    deps.setGridDotsVisible(value.canvas.showGrid);
  if (value.canvas.annotationGrid !== canvas.annotationGrid)
    deps.setAnnotationGrid(value.canvas.annotationGrid);
  if (value.canvas.drawAngle !== canvas.drawAngle)
    deps.setDrawAngleMode(value.canvas.drawAngle);
  if (value.canvas.scrollBehavior !== canvas.scrollBehavior)
    deps.setWheelBehavior(value.canvas.scrollBehavior);
  deps.setStatus("Updated Properties code");
  return { ok: true };
}

interface GroupPropertyApplyDeps {
  project: CircuitProject;
  document: SchematicDocument;
  resolver: SymbolResolver;
  selectedIds: readonly string[];
  selectedGroupInstances: readonly Instance[];
  selectedGroupReferenceVisibility: GroupPropertyMixedValue;
  selectedGroupValueInstances: readonly Instance[];
  selectedGroupValueVisibility: GroupPropertyMixedValue | null;
  selectedGroupContext: GroupPropertyCodeContext;
  referenceLabelVisibilityEdits: (
    instanceIds: readonly string[],
    visible: boolean,
  ) => SchematicEdit[];
  valueVisibilityEdits: (
    source: SchematicDocument,
    instanceIds: readonly string[],
    visible: boolean,
  ) => SchematicEdit[];
  commitStructure: (
    transactionId: string,
    edits: ProjectStructureEdit[],
  ) => boolean;
  transact: (edits: SchematicEdit[]) => { ok: boolean };
  setStatus: (message: string) => void;
}

/**
 * Applies multi-component Properties code edits, reference/value visibility
 * toggles, per-item renames, and batch naming in one undoable transaction.
 */
export function applyGroupPropertiesFromDock(
  deps: GroupPropertyApplyDeps,
  value: GroupPropertyCodeValue,
): DockApplyResult {
  const {
    project,
    document,
    resolver,
    selectedIds,
    selectedGroupInstances,
    selectedGroupReferenceVisibility,
    selectedGroupValueInstances,
    selectedGroupValueVisibility,
    selectedGroupContext,
  } = deps;
  const edits = planGroupPropertyCodeEdits(
    selectedGroupInstances,
    value,
    selectedGroupContext,
  );
  // A shared switch turns every component; a dictionary
  // turns each one by its own entry.
  const labels = groupVisibilityTargets(
    value.display.visualAnnotation,
    selectedGroupReferenceVisibility,
    selectedIds,
    selectedGroupContext.items,
    (item) => item.reference,
  );
  if (labels.show.length > 0)
    edits.push(...deps.referenceLabelVisibilityEdits(labels.show, true));
  if (labels.hide.length > 0)
    edits.push(...deps.referenceLabelVisibilityEdits(labels.hide, false));

  const values = groupVisibilityTargets(
    value.display.value,
    selectedGroupValueVisibility,
    selectedGroupValueInstances.map((instance) => instance.id),
    selectedGroupContext.items,
    (item) => item.value,
  );
  if (values.show.length > 0 || values.hide.length > 0) {
    // Display creation must see parameter changes in this same
    // transaction, including components that had no value yet.
    const patches = new Map(
      edits.flatMap((edit) =>
        edit.kind === "patch_instance_netlist_parameters"
          ? [[edit.instanceId, edit.set ?? {}] as const]
          : [],
      ),
    );
    const candidateDocument = {
      ...document,
      instances: document.instances.map((instance) => {
        const set = patches.get(instance.id);
        return set && instance.netlist
          ? {
              ...instance,
              netlist: {
                ...instance.netlist,
                parameters: {
                  ...instance.netlist.parameters,
                  ...set,
                },
              },
            }
          : instance;
      }),
    };
    if (
      candidateDocument.instances.some(
        (instance) =>
          values.show.includes(instance.id) &&
          instanceSupportsValueAnnotation(instance, resolver) &&
          displayableInstanceValue(instance, resolver).kind !== "displayable",
      )
    ) {
      return {
        ok: false,
        message: "Set valid component values before enabling their display",
      };
    }
    if (values.show.length > 0)
      edits.push(
        ...deps.valueVisibilityEdits(candidateDocument, values.show, true),
      );
    if (values.hide.length > 0)
      edits.push(
        ...deps.valueVisibilityEdits(candidateDocument, values.hide, false),
      );
  }

  // A name entry changed renames that component: a Pin
  // through its Cell interface, any other part through its
  // Reference.
  const renamePlan = groupRenames(value, selectedGroupContext);
  if (!renamePlan.ok) return { ok: false, message: renamePlan.message };
  const pinPlans: ProjectStructureEdit[][] = [];
  for (const rename of renamePlan.renames) {
    const terminal = document.netlist?.terminals.find((candidate) =>
      candidate.interfaceInstanceIds.includes(rename.instanceId),
    );
    if (terminal) {
      pinPlans.push(
        planRenameCellTerminal(project, document.id, terminal.id, rename.name, {
          mergeExistingPort: true,
        }),
      );
    } else {
      edits.push({
        kind: "set_instance_reference",
        instanceId: rename.instanceId,
        reference: rename.name,
      });
    }
  }

  // One name for them all: the part that has it, or the one
  // selected first that can take it, carries it; the others
  // show it as a display alias.
  const batchName = groupBatchName(value);
  let namingStatus: string | null = null;
  if (batchName !== null) {
    const naming = planGroupNaming({
      project,
      document,
      resolver,
      instanceIds: selectedIds,
      name: batchName,
      labelFor: instanceLabelAnnotationFor,
      newLabelFor: (source, instanceId) =>
        instanceDisplayEdits(source, resolver, [instanceId], {
          showReference: true,
        }).flatMap((edit) =>
          edit.kind === "upsert_schematic_annotation" ? [edit.annotation] : [],
        )[0],
    });
    if (!naming.ok) return { ok: false, message: naming.message };
    edits.push(...naming.edits);
    if (naming.structure.length > 0) pinPlans.push(naming.structure);
    if (naming.edits.length > 0 || naming.structure.length > 0)
      namingStatus = groupNamingStatus(batchName, naming);
  }

  const structureEdits = pinPlans.length ? mergeRenamePlans(pinPlans) : [];
  if (!structureEdits) {
    return {
      ok: false,
      message: "Rename these Pins one at a time",
    };
  }
  if (edits.length === 0 && structureEdits.length === 0) return { ok: true };

  const arranged = withStruckLabelsArranged(document, resolver, edits);
  let applied: boolean;
  if (structureEdits.length > 0) {
    // One project transaction and one undo step, as for a single component.
    const documentEdit = structureEdits.find(
      (edit) =>
        edit.kind === "transact_document" && edit.documentId === document.id,
    );
    if (documentEdit?.kind === "transact_document") {
      documentEdit.edits.push(...arranged);
    } else if (arranged.length) {
      structureEdits.push({
        kind: "transact_document",
        documentId: document.id,
        expectedRevision: document.revision,
        edits: arranged,
      });
    }
    applied = deps.commitStructure("apply-group-property-code", structureEdits);
  } else {
    applied = deps.transact(arranged).ok;
  }

  if (applied) {
    deps.setStatus(
      namingStatus ??
        `Updated shared properties on ${selectedIds.length} components`,
    );
    return { ok: true };
  }
  return {
    ok: false,
    message: "Could not update the selected components",
  };
}

interface ComponentPropertyApplyDeps {
  project: CircuitProject;
  document: SchematicDocument;
  resolver: SymbolResolver;
  instance: Instance;
  currentTarget: string;
  modelProfile: NetlistExportProfile;
  commitStructure: (
    transactionId: string,
    edits: ProjectStructureEdit[],
  ) => boolean;
  transactConnectivity: (
    intent: RoutingOperationIntent,
    edits: SchematicEdit[],
    options?: { expectedElectricalEffect?: ExpectedElectricalEffect },
  ) => { ok: boolean } | null | undefined;
  transact: (edits: SchematicEdit[]) => { ok: boolean };
  setStatus: (message: string) => void;
}

/**
 * Plans and dispatches single-component Properties code edits across document,
 * connectivity-gated, or project-structure transactions.
 */
export function applyComponentPropertiesFromDock(
  deps: ComponentPropertyApplyDeps,
  value: ComponentPropertyCodeValue,
  explicitlySetParameters: readonly string[],
) {
  const { instance } = deps;
  try {
    const plan = planPropertyApply(
      {
        project: deps.project,
        document: deps.document,
        resolver: deps.resolver,
        instance,
        currentTarget: deps.currentTarget,
        modelProfile: deps.modelProfile,
        explicitlySetParameters,
      },
      value,
    );
    if (plan.kind === "rejected") {
      return {
        ok: false as const,
        ...plan,
      };
    }
    if (plan.kind === "unchanged") {
      deps.setStatus(
        `Canvas properties for ${instance.reference ?? instance.id} are already up to date`,
      );
      return { ok: true as const };
    }
    const applied =
      plan.kind === "structure"
        ? deps.commitStructure(
            "apply-component-property-code",
            plan.structureEdits,
          )
        : plan.kind === "connectivity"
          ? (deps.transactConnectivity(plan.intent, plan.edits, {
              expectedElectricalEffect: plan.expectedElectricalEffect,
            })?.ok ?? false)
          : deps.transact(plan.edits).ok;
    if (!applied) {
      return {
        ok: false as const,
        message: "Canvas property code was rejected; see the status bar",
      };
    }
    // A rename in the code is the name to report.
    const renamed =
      plan.kind === "structure"
        ? undefined
        : plan.edits.find((edit) => edit.kind === "set_instance_reference");
    deps.setStatus(
      plan.kind === "structure" && plan.modelMessage
        ? plan.modelMessage
        : `Applied Canvas property code to ${
            renamed?.kind === "set_instance_reference"
              ? renamed.reference
              : (instance.reference ?? instance.id)
          }`,
    );
    return { ok: true as const };
  } catch (error) {
    return {
      ok: false as const,
      message:
        error instanceof Error
          ? error.message
          : "Could not apply component properties",
    };
  }
}

interface AnnotationApplyResult {
  ok: boolean;
  message?: string;
}

/** Applies an annotation edit and propagates matching changes to selected labels. */
export function applyAnnotationTextFromDock(
  deps: {
    document: SchematicDocument;
    selectedAnnotation: DocumentAnnotation;
    selectedAnnotationIds: readonly string[];
    transact: (edits: SchematicEdit[]) => AnnotationApplyResult;
    setStatus: (message: string) => void;
  },
  annotation: DocumentAnnotation,
): AnnotationApplyResult {
  const batch = batchAnnotationEdits(
    deps.document,
    deps.selectedAnnotation,
    annotation,
    deps.selectedAnnotationIds,
  );
  const result = deps.transact([
    { kind: "upsert_schematic_annotation", annotation },
    ...batch,
  ]);
  if (result.ok) {
    deps.setStatus(
      batch.length > 0
        ? `Updated ${batch.length + 1} labels`
        : "Updated annotation properties",
    );
  }
  return result;
}

/** Renames an instance reference (or creates an instance array) from its label. */
export function renameInstanceReferenceFromDock(
  deps: {
    document: SchematicDocument;
    selectedAnnotation: DocumentAnnotation;
    transact: (edits: SchematicEdit[]) => AnnotationApplyResult;
  },
  name: string,
  annotation: DocumentAnnotation,
): AnnotationApplyResult {
  const binding = annotation.binding;
  if (binding?.kind !== "instance-reference") return { ok: false };
  try {
    const range = instanceArrayRange(name);
    const edits: SchematicEdit[] = range
      ? planCreateInstanceArray(deps.document, binding.instanceId, range)
      : [
          {
            kind: "set_instance_reference",
            instanceId: binding.instanceId,
            reference: name,
          },
        ];
    if (
      JSON.stringify(annotation) !== JSON.stringify(deps.selectedAnnotation)
    ) {
      edits.unshift({
        kind: "upsert_schematic_annotation",
        annotation,
      });
    }
    return deps.transact(edits);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Renames a Net from its Net Label properties editor. */
export function renameNetLabelFromDock(
  deps: {
    document: SchematicDocument;
    selectedAnnotation: DocumentAnnotation;
    netLabelEditsForRoute: (
      route: DocumentRoute,
      name: string,
    ) => SchematicEdit[] | null | undefined;
    netNameEditsForAnnotation: (
      annotation: DocumentAnnotation,
      name: string,
    ) => SchematicEdit[] | null | undefined;
    transact: (edits: SchematicEdit[]) => AnnotationApplyResult;
    setStatus: (message: string) => void;
  },
  name: string,
): AnnotationApplyResult {
  const anchor = deps.selectedAnnotation.anchor;
  const route =
    anchor.kind === "route"
      ? deps.document.routes.find((item) => item.id === anchor.routeId)
      : undefined;
  const edits = route
    ? deps.netLabelEditsForRoute(route, name)
    : deps.netNameEditsForAnnotation(deps.selectedAnnotation, name);
  if (!edits) {
    return {
      ok: false,
      message: `Could not rename this label to ${name}`,
    };
  }
  if (!edits.length) return { ok: true };
  const result = deps.transact(edits);
  if (result.ok) deps.setStatus(`Renamed the Net to ${name}`);
  return result;
}
