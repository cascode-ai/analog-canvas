import {
  reviewedExternalDefinitionBinding,
  reviewedModelledSizeChanges,
  reviewedSize,
  type ReviewedSizeRole,
} from "@icm/devices";
import type {
  ExternalSubcircuitDefinition,
  SchematicDocument,
} from "@icm/model";
import { writableDraftRow } from "./local-transaction-draft.js";

/** Fit new bindings. Reject an edit that would resize an already bound part. */
export function fitReviewedSizes(
  before: SchematicDocument,
  draft: SchematicDocument,
  definitions: readonly ExternalSubcircuitDefinition[] | undefined,
  changedObjectIds: Set<string>,
): string | undefined {
  if (!definitions?.length) return;
  const byId = new Map(definitions.map((item) => [item.id, item]));
  for (let index = 0; index < draft.instances.length; index += 1) {
    const instance = draft.instances[index]!;
    const binding = instance.netlist?.binding;
    if (binding?.kind !== "external-subcircuit") continue;
    const definition = byId.get(binding.definitionId);
    const reviewed = reviewedExternalDefinitionBinding(
      definition,
      instance.symbolId,
    );
    if (!reviewed?.modelledSizes) continue;
    const parameters = instance.netlist!.parameters;
    const now = reviewedSize(reviewed, parameters);
    const original = before.instances.find(
      (item) => item.id === instance.id,
    )?.netlist;
    const prior = reviewedSize(reviewed, original?.parameters ?? {});
    const kept = (["width", "length"] as const).filter(
      (role: ReviewedSizeRole) => now[role]?.text !== prior[role]?.text,
    );
    const changes = reviewedModelledSizeChanges(reviewed, parameters, kept);
    if (Object.keys(changes).length === 0) continue;
    if (
      kept.length &&
      original?.binding?.kind === "external-subcircuit" &&
      original.binding.definitionId === binding.definitionId
    )
      return (
        instance.id +
        " requires a modelled size: " +
        reviewed.modelledSizes.description
      );
    writableDraftRow(
      draft,
      draft.instances,
      instance,
      index,
    ).netlist!.parameters = { ...parameters, ...changes };
    changedObjectIds.add(instance.id);
  }
}
