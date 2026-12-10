import {
  SUPPLY_PINS_HIDDEN_VARIANT_ID,
  type CircuitProject,
  type ComponentDefinition,
} from "@icm/model";
import { deviceDescriptor, subcircuitDescriptor } from "@icm/devices";
import {
  projectSymbolSources,
  withoutSupplyPinsHiddenVariant,
} from "./hierarchical-block.js";
import { builtInSymbols } from "./builtins.js";
import {
  createProjectSymbolResolver,
  type InMemorySymbolResolver,
} from "./resolver.js";
import type { SymbolDefinition } from "./schema.js";

export function referencedProjectSymbolIds(
  project: Pick<CircuitProject, "documents"> &
    Partial<Pick<CircuitProject, "externalSubcircuitDefinitions">>,
): string[] {
  return [
    ...new Set([
      ...(project.externalSubcircuitDefinitions ?? []).flatMap((definition) =>
        definition.symbolId ? [definition.symbolId] : [],
      ),
      ...project.documents.flatMap((document) => [
        ...document.instances.map((instance) => instance.symbolId),
        ...(document.drafting?.objects ?? []).flatMap((object) =>
          object.kind === "floating-symbol" ? [object.symbolId] : [],
        ),
      ]),
    ]),
  ].sort();
}

/** Snapshot actual dependencies once, sharing one definition across instances.
 * Unused snapshots are excluded; editor history retains its own definitions
 * so undo can restore a deleted custom component. */
export function withProjectComponentDefinitions(
  project: CircuitProject,
  baseDefinitions:
    readonly SymbolDefinition[] | InMemorySymbolResolver = builtInSymbols,
): CircuitProject {
  const resolver = createProjectSymbolResolver(project, baseDefinitions);
  const existing = new Map(
    (project.componentDefinitions ?? []).map((definition) => [
      definition.symbol.id,
      definition,
    ]),
  );
  const sources = projectSymbolSources(project);
  // A block's variant hiding its Cell's supply Pins is saved only while a
  // caller draws it so (#2855); the file is otherwise as before.
  const hidingSupplies = new Set(
    project.documents.flatMap((document) =>
      document.instances.flatMap((instance) =>
        instance.symbolVariantId === SUPPLY_PINS_HIDDEN_VARIANT_ID
          ? [instance.symbolId]
          : [],
      ),
    ),
  );
  const definitions = referencedProjectSymbolIds(project).map((id) => {
    const resolved = resolver.resolve(id);
    if (!resolved)
      throw new Error(`Cannot save missing component definition: ${id}`);
    const symbol = hidingSupplies.has(id)
      ? resolved.definition
      : withoutSupplyPinsHiddenVariant(resolved.definition);
    const previous = existing.get(id);
    if (
      previous &&
      (!previous.generatedFrom ||
        JSON.stringify(previous.generatedFrom) ===
          JSON.stringify(sources.get(id)))
    ) {
      const hides = previous.symbol.variants.some(
        (variant) => variant.id === SUPPLY_PINS_HIDDEN_VARIANT_ID,
      );
      if (hides === hidingSupplies.has(id)) return previous;
      return { ...previous, symbol };
    }
    if (previous)
      return {
        ...previous,
        symbol,
        ...(sources.has(id) ? { generatedFrom: sources.get(id)! } : {}),
      };
    const electrical = deviceDescriptor(id);
    const subcircuit = subcircuitDescriptor(id);
    return structuredClone({
      symbol,
      ...(sources.has(id) ? { generatedFrom: sources.get(id)! } : {}),
      ...(electrical ? { electrical } : {}),
      ...(subcircuit ? { subcircuit } : {}),
    }) as ComponentDefinition;
  });
  if (
    definitions.length > 0 &&
    definitions.length === (project.componentDefinitions?.length ?? 0) &&
    definitions.every(
      (definition, index) =>
        definition === project.componentDefinitions?.[index],
    )
  )
    return project;
  if (!definitions.length && !Object.hasOwn(project, "componentDefinitions"))
    return project;
  const { componentDefinitions: _previous, ...content } = project;
  return definitions.length
    ? { ...content, componentDefinitions: definitions }
    : content;
}
