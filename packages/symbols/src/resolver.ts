import { SymbolDefinitionSchema } from "./schema.js";
import type { SymbolDefinition, SymbolPin, SymbolVariant } from "./schema.js";
import {
  freezeSnapshot,
  isFrozenSnapshot,
  isOptionalSupplyPin,
  projectCircuitSymbol,
  projectContentSource,
  type CircuitProject,
} from "@icm/model";
import { builtInSymbols } from "./builtins.js";
import {
  instanceParameterContract,
  type InstanceParameterResolver,
  type ParameterOwner,
} from "@icm/devices";
import {
  createProjectHierarchicalSymbols,
  projectCellSupplyPinNames,
  projectSymbolSources,
  withSupplyPinsHiddenVariant,
} from "./hierarchical-block.js";

export interface ResolvedSymbol {
  definition: SymbolDefinition;
  variant?: SymbolVariant;
}

export interface SymbolResolver extends InstanceParameterResolver {
  resolve(symbolId: string, variantId?: string): ResolvedSymbol | undefined;
}

/**
 * The pins a part's symbol draws in its variant, where wires end: each pin
 * but an implicit one and those the variant hides, with any it offers
 * elsewhere on its art, as a 3-terminal MOS body. The rest take their Net in
 * Properties, as an op-amp's hidden supplies do (#1833).
 */
export function drawnPinNames(resolved: ResolvedSymbol): string[] {
  const hidden = new Set(resolved.variant?.hiddenPinNames);
  for (const pin of resolved.variant?.auxiliaryPins ?? [])
    hidden.delete(pin.name);
  return resolved.definition.pins
    .filter(
      (pin) =>
        pin.presentation.visibility !== "implicit" && !hidden.has(pin.name),
    )
    .map((pin) => pin.name);
}

/**
 * `box` grown to hold the supply pins a part draws on request and their
 * leads (#1941), which may stand past its viewBox: a box a body path without
 * declared bounds falls back to. The default variant draws none, so a part
 * as placed keeps the box it had.
 */
export function withShownSupplies<
  Box extends { x: number; y: number; width: number; height: number },
>(box: Box, resolved: ResolvedSymbol): Box {
  const hiddenPins = new Set(resolved.variant?.hiddenPinNames);
  const hiddenParts = new Set(resolved.variant?.hiddenPrimitiveParts);
  const supplies = resolved.definition.pins.filter(
    (pin) =>
      isOptionalSupplyPin(resolved.definition, pin) &&
      !hiddenPins.has(pin.name),
  );
  const leads = new Set(
    supplies.map((pin) => `${pin.name.toLowerCase()}-lead`),
  );
  const points = [
    ...supplies.map((pin) => pin.at),
    ...resolved.definition.primitives.flatMap((primitive) =>
      primitive.kind === "line" &&
      primitive.part &&
      leads.has(primitive.part) &&
      !hiddenParts.has(primitive.part)
        ? [primitive.from, primitive.to]
        : [],
    ),
  ];
  if (!points.length) return box;
  const x = Math.min(box.x, ...points.map((point) => point.x));
  const y = Math.min(box.y, ...points.map((point) => point.y));
  const right = Math.max(box.x + box.width, ...points.map((point) => point.x));
  const bottom = Math.max(
    box.y + box.height,
    ...points.map((point) => point.y),
  );
  return { ...box, x, y, width: right - x, height: bottom - y };
}

type AuxiliaryPin = NonNullable<SymbolVariant["auxiliaryPins"]>[number];

/**
 * A pin its variant moves rather than hides: hidden where the base symbol
 * has it and offered back at another spot, as the wide chopper's corners
 * (#2170). It is drawn there whatever it connects to. A 3-terminal MOS body
 * offered back is shown only while its bulk asks to be (mosBulkShouldBeVisible),
 * so a "B" is never a move.
 */
export function relocatedPin(
  variant: SymbolVariant | undefined,
  pinName: string,
): AuxiliaryPin | undefined {
  if (pinName === "B" || !variant?.hiddenPinNames.includes(pinName))
    return undefined;
  return variant.auxiliaryPins?.find((pin) => pin.name === pinName);
}

/** Whether a variant leaves a pin undrawn: hidden, and not moved elsewhere. */
export function variantHidesPin(
  variant: SymbolVariant | undefined,
  pinName: string,
): boolean {
  return (
    Boolean(variant?.hiddenPinNames.includes(pinName)) &&
    !relocatedPin(variant, pinName)
  );
}

/** The pins a variant leaves undrawn: those it hides and does not move. */
export function variantHiddenPinNames(
  variant: SymbolVariant | undefined,
): Set<string> {
  return new Set(
    (variant?.hiddenPinNames ?? []).filter(
      (name) => !relocatedPin(variant, name),
    ),
  );
}

/** Where a variant draws a pin, in the symbol's own frame. */
export function variantPinAt(
  variant: SymbolVariant | undefined,
  pin: SymbolPin,
): SymbolPin["at"] {
  return relocatedPin(variant, pin.name)?.at ?? pin.at;
}

const validatedSymbols = new WeakMap<SymbolDefinition, SymbolDefinition>();

export class InMemorySymbolResolver implements SymbolResolver {
  readonly resolveParameters?: InstanceParameterResolver["resolveParameters"];
  readonly #symbols = new Map<string, SymbolDefinition>();
  readonly #variants = new Map<string, ReadonlyMap<string, SymbolVariant>>();
  readonly #base: InMemorySymbolResolver | undefined;

  constructor(
    definitions: readonly SymbolDefinition[],
    base?: InMemorySymbolResolver,
    resolveParameters?: InstanceParameterResolver["resolveParameters"],
  ) {
    this.#base = base;
    this.resolveParameters = resolveParameters ?? base?.resolveParameters;
    for (const input of definitions) {
      const reusable = isFrozenSnapshot(input)
        ? validatedSymbols.get(input)
        : undefined;
      const definition =
        reusable ?? freezeSnapshot(SymbolDefinitionSchema.parse(input));
      if (isFrozenSnapshot(input)) validatedSymbols.set(input, definition);
      validatedSymbols.set(definition, definition);
      if (this.#symbols.has(definition.id)) {
        throw new Error(`Duplicate symbol: ${definition.id}`);
      }
      this.#symbols.set(definition.id, definition);
      this.#variants.set(
        definition.id,
        new Map(definition.variants.map((variant) => [variant.id, variant])),
      );
    }
  }

  resolve(symbolId: string, variantId?: string): ResolvedSymbol | undefined {
    const definition = this.#symbols.get(symbolId);
    if (!definition) {
      return this.#base?.resolve(symbolId, variantId);
    }
    const effectiveVariantId = variantId ?? definition.defaultVariantId;
    if (effectiveVariantId === undefined) return { definition };
    const variant = this.#variants.get(symbolId)?.get(effectiveVariantId);
    return variant ? { definition, variant } : undefined;
  }

  /** Whether every delegated catalog still reads its owned frozen definitions. */
  static hasStableDefinitions(resolver: SymbolResolver): boolean {
    let catalog: SymbolResolver | undefined = resolver;
    while (catalog) {
      if (
        !(catalog instanceof InMemorySymbolResolver) ||
        !(#base in catalog) ||
        catalog.resolve !== ownedResolve
      )
        return false;
      catalog = catalog.#base;
    }
    return true;
  }
}

const ownedResolve = InMemorySymbolResolver.prototype.resolve;

let builtInCatalog: InMemorySymbolResolver | undefined;

/** Validate a library at ingestion; the resulting catalog owns its records. */
export function createSymbolCatalog(
  definitions: readonly SymbolDefinition[] | InMemorySymbolResolver,
): InMemorySymbolResolver {
  if (definitions instanceof InMemorySymbolResolver) return definitions;
  // This library is owned and frozen by builtins.ts. Caller-owned arrays still
  // take a fresh validated snapshot, so editing an input cannot poison a cache.
  if (definitions === builtInSymbols)
    return (builtInCatalog ??= new InMemorySymbolResolver(definitions));
  return new InMemorySymbolResolver(definitions);
}

// A Project overlay's parameter callback closes over its Project. Only the
// factory can prove that a replacement overlay reads exactly the same facts.
const overlayInputs = new WeakMap<
  SymbolResolver,
  { key: object; parameters: SymbolResolver["resolveParameters"] }
>();
const overlayKeys = new WeakMap<
  object,
  WeakMap<InMemorySymbolResolver, object>
>();

/** An identity for all symbol and parameter reads, when both are immutable. */
export function stableResolverSource(
  resolver: SymbolResolver,
): object | undefined {
  if (!InMemorySymbolResolver.hasStableDefinitions(resolver)) return undefined;
  if (!resolver.resolveParameters) return resolver;
  const input = overlayInputs.get(resolver);
  return input?.parameters === resolver.resolveParameters
    ? input.key
    : undefined;
}

export function createProjectSymbolResolver(
  project: Pick<CircuitProject, "documents" | "topDocumentId"> &
    Partial<
      Pick<
        CircuitProject,
        "externalSubcircuitDefinitions" | "componentDefinitions"
      >
    >,
  baseDefinitions: readonly SymbolDefinition[] | InMemorySymbolResolver,
): InMemorySymbolResolver {
  // Legacy callers merge available and captured definitions in one list.
  // Preserve their last-definition precedence before loading the catalog.
  const base = createSymbolCatalog(
    baseDefinitions === builtInSymbols ||
      baseDefinitions instanceof InMemorySymbolResolver
      ? baseDefinitions
      : [
          ...new Map(
            baseDefinitions.map((definition) => [definition.id, definition]),
          ).values(),
        ],
  );
  const definitions = new Map<string, SymbolDefinition>();
  for (const definition of project.componentDefinitions ?? []) {
    const owner = definition.circuitBinding
      ? project.externalSubcircuitDefinitions?.find(
          (d) => d.id === definition.circuitBinding!.definitionId,
        )
      : undefined;
    definitions.set(
      definition.symbol.id,
      owner ? projectCircuitSymbol(definition, owner) : definition.symbol,
    );
  }
  const sources = projectSymbolSources(project);
  const captured = new Map(
    (project.componentDefinitions ?? []).map((definition) => [
      definition.symbol.id,
      definition,
    ]),
  );
  const overlay = new InMemorySymbolResolver([...definitions.values()], base);
  const hierarchical = createProjectHierarchicalSymbols(project, overlay);
  const supplyPins = projectCellSupplyPinNames(project);
  const generatedOverrides: SymbolDefinition[] = [];
  for (const definition of hierarchical) {
    const existing = overlay.resolve(definition.id)?.definition;
    // A changed Cell interface owns its pins. A stable interface keeps its
    // captured/customized artwork instead of following website releases.
    let chosen =
      !existing?.hierarchicalBlock ||
      (captured.get(definition.id)?.generatedFrom &&
        JSON.stringify(captured.get(definition.id)!.generatedFrom) !==
          JSON.stringify(sources.get(definition.id))) ||
      JSON.stringify(existing.pins.map((pin) => pin.name)) !==
        JSON.stringify(definition.pins.map((pin) => pin.name))
        ? definition
        : existing;
    // Either can hide the supply Pins its Cell draws now (#2855).
    const supplies = supplyPins.get(definition.id);
    if (supplies) chosen = withSupplyPinsHiddenVariant(chosen, supplies);
    if (chosen !== existing) generatedOverrides.push(chosen);
  }
  const resolver = new InMemorySymbolResolver(
    generatedOverrides,
    overlay,
    (instance: ParameterOwner) => {
      const binding = instance.netlist?.binding;
      if (
        binding?.kind === "external-subcircuit" &&
        !project.externalSubcircuitDefinitions?.some(
          (d) => d.id === binding.definitionId,
        )
      )
        return undefined;
      if (
        binding?.kind === "subcircuit" &&
        !project.documents.some((d) => d.id === binding.childDocumentId)
      )
        return undefined;
      return instanceParameterContract(project, instance);
    },
  );
  if (isFrozenSnapshot(project) && stableResolverSource(base)) {
    const source = projectContentSource(project);
    const keys =
      overlayKeys.get(source) ?? new WeakMap<InMemorySymbolResolver, object>();
    overlayKeys.set(source, keys);
    const key = keys.get(base) ?? {};
    keys.set(base, key);
    overlayInputs.set(resolver, {
      key,
      parameters: resolver.resolveParameters,
    });
  }
  return resolver;
}

export function findUnsupportedProjectSymbolIds(
  project: Pick<CircuitProject, "documents" | "topDocumentId"> &
    Partial<
      Pick<
        CircuitProject,
        "externalSubcircuitDefinitions" | "componentDefinitions"
      >
    >,
  baseDefinitions: readonly SymbolDefinition[],
): string[] {
  const resolver = createProjectSymbolResolver(project, baseDefinitions);
  const unsupported = new Set<string>();
  for (const document of project.documents) {
    for (const instance of document.instances) {
      if (!resolver.resolve(instance.symbolId, instance.symbolVariantId)) {
        unsupported.add(instance.symbolId);
      }
    }
    for (const object of document.drafting?.objects ?? []) {
      if (
        object.kind === "floating-symbol" &&
        !resolver.resolve(object.symbolId)
      ) {
        unsupported.add(object.symbolId);
      }
    }
  }
  return [...unsupported].sort();
}
