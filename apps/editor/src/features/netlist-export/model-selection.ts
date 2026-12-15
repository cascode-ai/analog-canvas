import {
  bindsExternalAsPassive,
  bindsExternalByPartPins,
  deviceDescriptor,
  hasReviewedParameter,
  instanceParameterContract,
  reviewedExternalBindingForMaster,
  reviewedExternalModelSuggestions,
  reviewedExternalDefinitionBinding,
  reviewedParameterIssues,
} from "@icm/devices";
import {
  executeProjectTransaction,
  planSetDeviceModelTarget,
  type ProjectStructureEdit,
  type SchematicEdit,
} from "@icm/edit-engine";
import { equalJsonValue } from "@icm/model";
import type {
  CircuitProject,
  ExternalSubcircuitDefinition,
  Instance,
  SchematicDocument,
} from "@icm/model";
import type { ModelChoice } from "./model-catalog";
import { gateCellTargetName } from "../properties/gate-cell-target";
import {
  instanceModelTarget,
  netlistBatch,
  planPassiveValue,
  type EvaluatedPlacement,
} from "./netlist-process";
import {
  globalModelTarget,
  supportsGlobalModel,
  netlistDeviceFamily,
  modelPlacementPreset,
  type NetlistExportProfile,
} from "./netlist-process-presets";

export function supportsModelSelection(
  project: CircuitProject,
  symbolId: string,
) {
  const device = deviceDescriptor(symbolId);
  return Boolean(
    device &&
    (device.targetPolicy === "required-model" ||
      bindsExternalByPartPins(project, symbolId) ||
      reviewedExternalModelSuggestions(symbolId).length),
  );
}

function selectedDeviceModel(project: CircuitProject, instance: Instance) {
  return (
    instanceModelTarget(project, instance) ??
    gateCellTargetName(project, instance) ??
    ""
  );
}

export interface ModelParameterInput {
  name: string;
  label: string;
  value: string;
  required: boolean;
  hint: string;
}

export interface ModelSelectionDraft {
  fields: readonly ModelParameterInput[];
  message?: string;
  problem?: string;
}

/** UI selection only. The Project stores the resolved binding and its scope. */
export const FOLLOW_GLOBAL = "@global";

export function includeGlobalChoice(
  choices: ModelChoice[],
  profile: NetlistExportProfile,
  symbolId: string,
) {
  const target = globalModelTarget(profile, symbolId);
  if (!supportsGlobalModel(symbolId) || target === undefined || !choices.length)
    return false;
  choices.unshift({
    value: FOLLOW_GLOBAL,
    label: "Follow global · " + (target || "Ideal"),
    source: "Project",
  });
  return true;
}

type Parameters = Readonly<Record<string, string>>;

const parameterValue = (parameters: Parameters, name: string) =>
  Object.entries(parameters).find(
    ([key]) => key.toLowerCase() === name.toLowerCase(),
  )?.[1];

function authoredModelDefinition(project: CircuitProject, target: string) {
  return project.externalSubcircuitDefinitions.find(
    (definition) =>
      definition.implementation &&
      definition.name.toLowerCase() === target.toLowerCase(),
  );
}

function modelSelectionFields(
  project: CircuitProject,
  symbolId: string,
  target: string,
  preset: Parameters,
  retained: Parameters,
  manualValue = false,
  supplied: Parameters = {},
  bound?: Instance,
): ModelParameterInput[] {
  const authored = authoredModelDefinition(project, target);
  const reviewed = authored
    ? undefined
    : reviewedExternalBindingForMaster(target, symbolId);
  const external =
    authored ??
    (reviewed
      ? undefined
      : project.externalSubcircuitDefinitions.find(
          ({ name }) => name.toLowerCase() === target.toLowerCase(),
        ));
  const contract = instanceParameterContract(
    project,
    bound ?? {
      symbolId,
      netlist: {
        binding: external
          ? { kind: "external-subcircuit", definitionId: external.id }
          : target &&
              deviceDescriptor(symbolId)?.targetPolicy === "required-model"
            ? { kind: "model", name: target }
            : undefined,
      },
    },
  );
  const definitions =
    bound || !reviewed ? (contract?.definitions ?? []) : reviewed.parameters;
  return definitions.flatMap((definition) => {
    const { name, label, required } = definition;
    const nativeParameter = reviewed?.parameters.find(
      (item) => item.name === name,
    );
    const native =
      nativeParameter?.targetDefaultValue ??
      (external ? definition.defaultValue : undefined);
    const nativeText =
      nativeParameter?.targetUnit === "micrometre" ? `${native} µm` : native;
    const explicit =
      parameterValue(supplied, name) ?? parameterValue(retained, name);
    const startingValue =
      (manualValue && name === "value") ||
      (nativeParameter?.profileCall &&
        (hasReviewedParameter(nativeParameter, retained) ||
          hasReviewedParameter(nativeParameter, supplied)))
        ? undefined
        : parameterValue(preset, name);
    if (!required && !startingValue && explicit === undefined) return [];
    const origin =
      explicit !== undefined
        ? "Instance value"
        : startingValue !== undefined
          ? "Design preset"
          : "Required";
    return [
      {
        name,
        label,
        value: explicit ?? startingValue ?? "",
        required,
        hint:
          native === undefined
            ? origin
            : `${origin} · Model omission uses ${nativeText}`,
      },
    ];
  });
}

function invalidReviewedParameters(
  reviewed: ReturnType<typeof reviewedExternalBindingForMaster>,
  parameters: Parameters,
  reference: string,
) {
  return (
    reviewed &&
    reviewedParameterIssues(reviewed, parameters, reference).find(
      ({ code }) => code !== "REVIEWED_PCELL_GUIDANCE",
    )?.message
  );
}

export function placementModelDraft(
  project: CircuitProject,
  symbolId: string,
  choice: string,
  profile: NetlistExportProfile,
  supplied: Parameters = {},
): ModelSelectionDraft {
  const target =
    choice === FOLLOW_GLOBAL ? globalModelTarget(profile, symbolId) : choice;
  if (target === undefined) throw new Error("No compatible global model");
  const fields = modelSelectionFields(
    project,
    symbolId,
    target,
    modelPlacementPreset(profile, symbolId, target),
    {},
    false,
    supplied,
  );
  const reviewed = authoredModelDefinition(project, target)
    ? undefined
    : reviewedExternalBindingForMaster(target, symbolId);
  const problem = invalidReviewedParameters(
    reviewed,
    Object.fromEntries(fields.map(({ name, value }) => [name, value])),
    target,
  );
  return { fields, ...(problem ? { problem } : {}) };
}

function passiveTransfer(
  project: CircuitProject,
  document: SchematicDocument,
  instance: Instance,
  from: string,
  target: string,
  follow: boolean,
) {
  const descriptor = deviceDescriptor(instance.symbolId);
  const netlist = instance.netlist;
  return netlist &&
    !(
      follow &&
      Object.keys(netlist.parameters).length > 0 &&
      Object.keys(netlist.parameters).every((key) =>
        netlist.placementDefaults?.includes(key.toLowerCase()),
      )
    ) &&
    descriptor &&
    from !== target &&
    !authoredModelDefinition(project, target) &&
    (!from || (!target && instanceModelTarget(project, instance) === from)) &&
    (descriptor.deviceClass === "capacitor" ||
      descriptor.deviceClass === "resistor")
    ? planPassiveValue(document.id, instance, netlist, descriptor, from, target)
    : undefined;
}

/** Show the same conversion the selected instance will receive before committing. */
export function propertyModelChoices(
  project: CircuitProject,
  document: SchematicDocument,
  instance: Instance,
  profile: NetlistExportProfile,
  choices: ModelChoice[],
) {
  const kind = deviceDescriptor(instance.symbolId)?.deviceClass;
  if (kind !== "capacitor" && kind !== "resistor") return choices;
  const from = selectedDeviceModel(project, instance);
  return choices.map((choice) => {
    const follow = choice.value === FOLLOW_GLOBAL;
    const target = follow
      ? globalModelTarget(profile, instance.symbolId)
      : choice.value;
    if (target === undefined) return choice;
    const transfer = passiveTransfer(
      project,
      document,
      instance,
      from,
      target,
      follow,
    );
    if (
      transfer?.kind !== "set" ||
      !transfer.note.result ||
      (follow && transfer.note.status !== "converted")
    )
      return choice;
    return { ...choice, label: choice.label + " · ≈ " + transfer.note.result };
  });
}

export function planInstanceModelSelection(
  project: CircuitProject,
  document: SchematicDocument,
  instance: Instance,
  choice: string,
  profile: NetlistExportProfile,
  supplied: Parameters = {},
  operation:
    | { kind: "single" | "placement" | "agent" | "conversion" }
    | {
        kind: "global";
        batch: ReturnType<typeof netlistBatch>;
        previous: NetlistExportProfile;
      } = {
    kind: "single",
  },
): ModelSelectionDraft & {
  edits: ProjectStructureEdit[];
  missingParameters: string[];
} {
  const placing = operation.kind === "placement";
  const batch = operation.kind === "global" ? operation.batch : undefined;
  const symbolId = instance.symbolId;
  const follow = choice === FOLLOW_GLOBAL;
  const target = follow ? globalModelTarget(profile, symbolId) : choice;
  if (target === undefined)
    throw new Error(
      "The selected process has no compatible model for " + symbolId,
    );
  const from = selectedDeviceModel(project, instance);
  const descriptor = deviceDescriptor(symbolId);
  const netlist = batch ? structuredClone(instance.netlist) : instance.netlist;
  if (!netlist) throw new Error("This device has no electrical parameters.");
  const authoredDefinition = authoredModelDefinition(project, target);
  const transfer = placing
    ? undefined
    : passiveTransfer(project, document, instance, from, target, follow);
  if (follow && transfer && transfer.note.status !== "converted")
    throw new Error(transfer.note.message);
  // Pass the project definition's ID when its name can also designate a PDK model.
  const plannerTarget =
    authoredDefinition && bindsExternalAsPassive(symbolId)
      ? { externalDefinitionId: authoredDefinition.id }
      : target;
  const edits =
    !target && netlist.binding?.kind === "primitive"
      ? []
      : planSetDeviceModelTarget(
          project,
          document.id,
          instance.id,
          plannerTarget,
          {
            transferPassiveValue: false,
            substrateDefault: false,
            selectGeneric: operation.kind === "agent",
          },
        );
  const sourceFinger =
    descriptor?.deviceClass === "mos"
      ? instanceParameterContract(project, instance)?.definitions.find(
          (def) => def.displayRole === "finger-count",
        )?.name
      : undefined;
  const projection = batch ?? netlistBatch(project, document);
  projection.stage(edits);
  const bound = projection.project.documents
    .find(({ id }) => id === document.id)!
    .instances.find(({ id }) => id === instance.id)!;
  const result = bound.netlist!;
  const authored = Object.fromEntries(
    Object.entries(result.parameters).filter(
      ([name]) =>
        !netlist.placementDefaults?.some((key) => key === name.toLowerCase()) &&
        (parameterValue(netlist.parameters, name) !== undefined ||
          descriptor?.deviceClass === "mos"),
    ),
  );
  const retained = {
    ...authored,
    ...(transfer?.kind === "set" ? transfer.parameters : {}),
  };
  const contract = instanceParameterContract(projection.project, bound);
  const preset = modelPlacementPreset(profile, bound.symbolId, target);
  // Changing scope on the same master keeps native omissions. Automatic
  // values can still follow the Project and required sizes use its preset.
  const sameMaster = !placing && from.toLowerCase() === target.toLowerCase();
  const pinning = sameMaster && !follow;
  const previous =
    operation.kind === "global" && netlist.followGlobal && from && target
      ? modelPlacementPreset(operation.previous, symbolId, from)
      : undefined;
  const keepOmissions = pinning || (sameMaster && !!from && !previous);
  const next = { ...result.parameters };
  const placementDefaults = new Set(result.placementDefaults ?? []);
  if (keepOmissions || previous) {
    for (const parameter of contract?.definitions ?? []) {
      const { name, required } = parameter;
      const oldKey =
        parameter.displayRole === "finger-count"
          ? (sourceFinger ?? name)
          : name;
      const current = parameterValue(netlist.parameters, oldKey);
      if (pinning && current !== undefined) preset[name] = current;
      else if (
        !required &&
        current === undefined &&
        (keepOmissions ||
          (previous && parameterValue(previous, oldKey) !== undefined))
      ) {
        // The binding planner may already have filled a passive default.
        const folded = name.toLowerCase();
        for (const values of [preset, next])
          for (const key of Object.keys(values))
            if (key.toLowerCase() === folded) delete values[key];
        placementDefaults.delete(folded);
      }
    }
  }
  const fields = modelSelectionFields(
    projection.project,
    bound.symbolId,
    target,
    preset,
    retained,
    // A declared subcircuit has no reviewed conversion. Clearing its
    // binding restores the primitive preset, as ordinary placement does.
    !follow && !target && transfer?.kind === "kept",
    supplied,
    bound,
  );
  const missing = fields.filter(
    ({ required, value }) => required && !value.trim(),
  );
  let unsupported: string | undefined;
  for (const [name, value] of Object.entries(supplied)) {
    if (
      contract?.definitions.some(
        (parameter) => parameter.name.toLowerCase() === name.toLowerCase(),
      )
    )
      continue;
    const key =
      Object.keys(next).find(
        (key) => key.toLowerCase() === name.toLowerCase(),
      ) ?? name;
    if (contract?.open && value.trim()) next[key] = value.trim();
    else if (!value.trim()) delete next[key];
    else unsupported ??= name;
  }
  for (const field of fields) {
    const name =
      Object.keys(next).find(
        (key) => key.toLowerCase() === field.name.toLowerCase(),
      ) ?? field.name;
    const value = (parameterValue(supplied, field.name) ?? field.value).trim();
    if (value) next[name] = value;
    else delete next[name];
    const key = name.toLowerCase();
    placementDefaults.delete(key);
    if (
      value &&
      parameterValue(supplied, name) === undefined &&
      parameterValue(retained, name) === undefined &&
      !authoredDefinition
    )
      placementDefaults.add(key);
  }
  const {
    placementDefaults: _automatic,
    followGlobal: _follow,
    ...facts
  } = result;
  const updated = {
    ...facts,
    parameters: next,
    ...(follow ? { followGlobal: true as const } : {}),
    ...(placementDefaults.size
      ? { placementDefaults: [...placementDefaults] }
      : {}),
  };
  if (!equalJsonValue(updated, result)) {
    const patch: SchematicEdit = {
      kind: "set_instance_netlist",
      instanceId: instance.id,
      netlist: updated,
    };
    projection.transact(document.id, [patch]);
  }
  const binding = result.binding;
  const definition =
    binding?.kind === "external-subcircuit"
      ? projection.project.externalSubcircuitDefinitions.find(
          ({ id }) => id === binding.definitionId,
        )
      : undefined;
  const reviewed = reviewedExternalDefinitionBinding(
    definition,
    bound.symbolId,
  );
  // A Project-wide change must not silently discard a supplied wrapper
  // argument. The binding planner already transfers the finger count.
  const incompatible = reviewed?.unsupportedArguments;
  if (follow && incompatible) {
    unsupported ??= Object.keys(netlist.parameters).find((key) => {
      const name = key.toLowerCase();
      return (
        incompatible.includes(name) &&
        name !== sourceFinger?.toLowerCase() &&
        !netlist.placementDefaults?.includes(name)
      );
    });
  }
  const family = netlistDeviceFamily(symbolId);
  if (family && reviewed && operation.kind !== "conversion")
    projection.bindTerminals(
      document.id,
      bound,
      reviewed,
      profile.devices[family],
    );
  const bounds = invalidReviewedParameters(
    reviewed,
    next,
    bound.reference ?? bound.id,
  );
  const problem = missing.length
    ? `Enter ${missing.map((field) => field.label).join(", ")} for this model.`
    : unsupported
      ? `${target || "Ideal"} does not accept ${unsupported}.`
      : bounds;
  return {
    fields,
    edits: batch ? [] : projection.finish(),
    missingParameters: missing.map((field) => field.name),
    ...(problem ? { problem } : {}),
    ...(transfer
      ? {
          message:
            transfer.kind === "set"
              ? transfer.note.message
              : !target
                ? "Enter a value for the ideal component."
                : "Review the starting parameters for this model.",
        }
      : {}),
  };
}

export interface PlacementModelSelection {
  target: string;
  parameters: Record<string, string>;
  profile: NetlistExportProfile;
  definition?: ExternalSubcircuitDefinition;
  followGlobal?: true;
}

export function capturePlacementModel(
  project: CircuitProject,
  profile: NetlistExportProfile,
  target: string,
  parameters: Record<string, string>,
  followGlobal = false,
): PlacementModelSelection {
  const definition = authoredModelDefinition(project, target);
  return {
    target,
    parameters,
    profile,
    ...(followGlobal ? { followGlobal: true as const } : {}),
    ...(definition ? { definition } : {}),
  };
}

export function planSelectedModelPlacement(
  project: CircuitProject,
  source: SchematicDocument,
  edits: readonly SchematicEdit[],
  selection: PlacementModelSelection,
  evaluated?: EvaluatedPlacement,
): ProjectStructureEdit[] {
  const definition = authoredModelDefinition(project, selection.target);
  if (JSON.stringify(definition) !== JSON.stringify(selection.definition))
    throw new Error(
      "The project model changed. Select it again before placing.",
    );
  const placement = {
    kind: "transact_document" as const,
    documentId: source.id,
    expectedRevision: source.revision,
    edits: [...edits],
  };
  const addition = edits.find((edit) => edit.kind === "add_instance");
  if (!addition) throw new Error("No component to place.");
  let candidate: CircuitProject;
  if (
    evaluated?.project === project &&
    evaluated.source === source &&
    evaluated.edits === edits
  ) {
    candidate = {
      ...project,
      documents: project.documents.map((document) =>
        document === source ? evaluated.finalDocument : document,
      ),
    };
  } else {
    const result = executeProjectTransaction(project, {
      transactionId: "plan-selected-model-placement",
      projectId: project.id,
      expectedStructureRevision: project.structureRevision,
      actor: { kind: "human", id: "model-selection" },
      edits: [placement],
    });
    if (!result.ok) throw new Error(result.error.message);
    candidate = result.project;
  }
  const document = candidate.documents.find(({ id }) => id === source.id)!;
  const instance = document.instances.find(
    ({ id }) => id === addition.instance.id,
  )!;
  const plan = planInstanceModelSelection(
    candidate,
    document,
    instance,
    selection.followGlobal ? FOLLOW_GLOBAL : selection.target,
    selection.profile,
    selection.parameters,
    { kind: "placement" },
  );
  if (plan.problem) throw new Error(plan.problem);
  const structure: ProjectStructureEdit[] = [];
  for (const edit of plan.edits) {
    if (edit.kind === "transact_document" && edit.documentId === source.id)
      placement.edits.push(...edit.edits);
    else structure.push(edit);
  }
  return [...structure, placement];
}
