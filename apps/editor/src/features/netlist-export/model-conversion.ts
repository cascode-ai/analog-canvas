import { reviewedExternalDefinitionBinding } from "@icm/devices";
import type { CircuitProject, Instance, SchematicDocument } from "@icm/model";
import {
  executeProjectTransaction,
  type SchematicEdit,
} from "@icm/edit-engine";
import { discoverModels } from "./model-catalog";
import { planInstanceModelSelection } from "./model-selection";
import type { NetlistExportProfile } from "./netlist-process-presets";

interface Context {
  project: CircuitProject;
  document: SchematicDocument;
  instance: Instance;
  profile: NetlistExportProfile;
}

const replacements = new Map([
  ["nmos", "ndmos"],
  ["pmos", "pdmos"],
  ["inductor", "center-tap-inductor"],
  ["inductor-compact", "center-tap-inductor"],
]);
export function conversionModels({ project, instance, profile }: Context) {
  const symbol = replacements.get(instance.symbolId);
  return symbol
    ? discoverModels(project, profile, "").filter(
        (m) => m.binding.symbolId === symbol,
      )
    : [];
}

export function planModelConversion(context: Context, target: string) {
  const { project, document, instance, profile } = context;
  const match = conversionModels(context).find(
    (m) => m.binding.masterName === target,
  );
  if (!match || match.problem)
    throw Error(match?.problem ?? "No compatible symbol change.");
  const { binding } = match;
  const original = instance.netlist;
  if (!original) throw Error("No electrical parameters to convert.");
  const source = original.binding;
  if (source?.kind === "external-subcircuit") {
    const definition = project.externalSubcircuitDefinitions.find(
      (d) => d.id === source.definitionId,
    );
    const current = reviewedExternalDefinitionBinding(
      definition,
      instance.symbolId,
    );
    if (current?.legacy)
      throw Error(
        "This legacy CT and SUB interface cannot be remapped safely. Keep the existing drawing.",
      );
    if (!current)
      throw Error(
        "Cannot map custom subcircuit terminals safely. Keep the current target.",
      );
  } else if (source && source.kind !== "model" && source.kind !== "primitive")
    throw Error("Cannot map this binding's terminals safely.");
  const supplied: Record<string, string> = {};
  for (const [key, value] of Object.entries(original.parameters)) {
    const name = key.toLowerCase();
    if (original.placementDefaults?.includes(name)) continue;
    if (!binding.parameters.some((p) => p.name.toLowerCase() === name))
      throw Error(
        target + " does not accept explicit " + key + "=" + value + ".",
      );
    supplied[name] = value;
  }
  for (const p of binding.parameters) {
    if (
      !p.required &&
      !Object.keys(original.parameters).some(
        (key) => key.toLowerCase() === p.name.toLowerCase(),
      )
    )
      supplied[p.name] = "";
  }
  const symbolId = binding.symbolId;
  const reference =
    symbolId === "center-tap-inductor" &&
    instance.reference &&
    !/^x/i.test(instance.reference)
      ? "X" + instance.reference
      : instance.reference;
  const replacement = {
    ...instance,
    ...(reference ? { reference } : {}),
    symbolId,
    netlist: { ...original, parameters: {} },
  };
  delete replacement.netlist.binding;
  delete replacement.netlist.placementDefaults;
  delete replacement.netlist.followGlobal;
  const cell = {
    ...document,
    instances: document.instances.map((i) =>
      i.id === instance.id ? replacement : i,
    ),
  };
  const projected = {
    ...project,
    documents: project.documents.map((d) => (d.id === cell.id ? cell : d)),
  };
  const plan = planInstanceModelSelection(
    projected,
    cell,
    replacement,
    target,
    profile,
    supplied,
    { kind: "conversion" },
  );
  if (plan.problem) throw Error(plan.problem);
  const swap: SchematicEdit = {
    kind: "set_instance_symbol",
    instanceId: instance.id,
    symbolId,
    symbolVariantId:
      instance.symbolVariantId === "textbook-3terminal"
        ? "standard-3terminal"
        : (instance.symbolVariantId ?? null),
  };
  const change = plan.edits.find(
    (e) => e.kind === "transact_document" && e.documentId === cell.id,
  );
  if (change?.kind !== "transact_document") throw Error("No model change.");
  change.edits.unshift(swap);
  if (reference && reference !== instance.reference)
    change.edits.unshift({
      kind: "set_instance_reference",
      instanceId: instance.id,
      reference,
    });
  const result = executeProjectTransaction(project, {
    transactionId: "preview-model-conversion",
    projectId: project.id,
    expectedStructureRevision: project.structureRevision,
    actor: { kind: "human", id: "preview" },
    edits: plan.edits,
  });
  if (!result.ok)
    throw Error(result.diagnostics[0]?.message ?? result.error.message);
  const after = result.project.documents.find((d) => d.id === document.id)!;
  for (const net of document.nets) {
    for (const pin of net.terminals) {
      if (
        pin.instanceId === instance.id &&
        !after.nets
          .find((n) => n.id === net.id)
          ?.terminals.some(
            (t) => t.instanceId === instance.id && t.pinName === pin.pinName,
          )
      )
        throw Error("Cannot preserve connection to " + pin.pinName + ".");
    }
  }
  return { edits: plan.edits, fields: plan.fields, reference };
}
