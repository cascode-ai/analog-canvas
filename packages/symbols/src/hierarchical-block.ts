import {
  cellDrawnSupplyPins,
  deriveStableId,
  hierarchicalSymbolId,
  isFrozenSnapshot,
  projectCellInterface,
  projectCellSymbolArtwork,
  semanticTextDocument,
  SUPPLY_PINS_HIDDEN_VARIANT_ID,
} from "@icm/model";
import type {
  CellSymbolPinPlacement,
  CellSymbolPresentation,
  CircuitProject,
  ComponentDefinitionSource,
  SchematicDocument,
} from "@icm/model";

import {
  createHierarchicalBlockGeometry,
  hierarchicalBlockBodySize,
  hierarchicalBlockPinSlots,
  type HierarchicalBlockLayoutOptions,
  type HierarchicalBlockPinSlot,
  type HierarchicalBlockTerminal,
} from "./hierarchical-block-geometry.js";
import { resolvePdkSymbolMappingForTerminalOrder } from "./pdk-registry.js";
import { SymbolDefinitionSchema } from "./schema.js";
import type { SymbolDefinition } from "./schema.js";
import type { SymbolResolver } from "./resolver.js";

export {
  freeHierarchicalBlockOffsets,
  hierarchicalBlockBodySize,
  hierarchicalBlockPinSlots,
  hierarchicalBlockLabelWarnings,
  type HierarchicalBlockPinSlot,
} from "./hierarchical-block-geometry.js";

export { hierarchicalSymbolId };

/** External symbols are keyed by immutable definition identity, never master spelling. */
export function externalSubcircuitSymbolId(definitionId: string): string {
  return deriveStableId("external-subcircuit-symbol", definitionId);
}

/** Shared generic block artwork contract, independent of its definition owner. */
export interface BlockSymbolLayout {
  id: string;
  name: string;
  terminals: readonly HierarchicalBlockTerminal[];
  presentation?: CellSymbolPresentation | undefined;
}

export function createBlockSymbol(
  layout: BlockSymbolLayout,
  options: HierarchicalBlockLayoutOptions = {},
): SymbolDefinition {
  const positional = createHierarchicalBlockGeometry(
    layout.terminals,
    layout.presentation,
    options,
  );
  return SymbolDefinitionSchema.parse({
    ...positional,
    pins: positional.pins.map((pin) => ({
      ...pin,
      ...(layout.terminals.find((terminal) => terminal.name === pin.name)
        ?.signalMembers
        ? {
            signalMembers: layout.terminals.find(
              (terminal) => terminal.name === pin.name,
            )!.signalMembers,
          }
        : {}),
      presentation: {
        ...pin.presentation,
        nameContent:
          layout.terminals.find((terminal) => terminal.name === pin.name)
            ?.nameContent ?? semanticTextDocument(pin.name, "formal-port"),
      },
    })),
    id: layout.id,
    name: layout.name,
    hierarchicalBlock: true,
    variants: [],
  });
}

type CellSymbolSource = Pick<SchematicDocument, "netlist"> &
  Partial<Pick<SchematicDocument, "annotations">>;

type CellTerminal = NonNullable<
  CellSymbolSource["netlist"]
>["terminals"][number];
type Annotations = SchematicDocument["annotations"];
const terminalArtwork = new WeakMap<
  Annotations,
  WeakMap<CellTerminal, Annotations[number] | undefined>
>();

function terminalNameAnnotation(
  annotations: Annotations | undefined,
  terminal: CellTerminal,
) {
  const cached = annotations && terminalArtwork.get(annotations);
  if (cached?.has(terminal)) return cached.get(terminal);
  const annotation = annotations?.find(
    (item) =>
      (item.binding?.kind === "cell-terminal-name" &&
        item.binding.terminalId === terminal.id) ||
      (!item.binding &&
        (item.id === terminal.interfaceAnnotationId ||
          (item.kind === "instance-label" &&
            item.anchor.kind === "object" &&
            terminal.interfaceInstanceIds.includes(item.anchor.objectId)))),
  );
  if (
    annotations &&
    isFrozenSnapshot(annotations) &&
    isFrozenSnapshot(terminal)
  ) {
    const entries = cached ?? new WeakMap();
    entries.set(terminal, annotation);
    if (!cached) terminalArtwork.set(annotations, entries);
  }
  return annotation;
}

/** Same representative declaration as the effective interface, including its authored format. */
export function projectCellSymbolTerminals(
  document: CellSymbolSource,
): HierarchicalBlockTerminal[] {
  return projectCellInterface(document.netlist).ports.map((port) => {
    const terminal = document.netlist!.terminals.find(
      (item) => item.id === port.id,
    )!;
    const annotation = terminalNameAnnotation(document.annotations, terminal);
    return {
      ...port,
      ...(terminal.signal && terminal.signal.members.length > 1
        ? {
            signalMembers: terminal.signal.members.map(({ id, name }) => ({
              id,
              name,
            })),
          }
        : {}),
      nameContent:
        annotation?.formatOverride ??
        (!annotation?.binding ? annotation?.content : undefined) ??
        semanticTextDocument(port.name, "formal-port"),
    };
  });
}

export function createHierarchicalBlockSymbol(
  document: Pick<SchematicDocument, "name" | "sourceBinding" | "netlist"> & {
    readonly presentation?: SchematicDocument["presentation"];
    readonly annotations?: SchematicDocument["annotations"];
  },
  options: HierarchicalBlockLayoutOptions = {},
): SymbolDefinition | null {
  // The current netlist name is the local Cell identity. sourceBinding keeps
  // import provenance and intentionally does not change when the local Cell is
  // renamed, so it must not select the runtime symbol identity.
  const cellName = document.netlist?.name;
  const terminals = projectCellSymbolTerminals(document);
  if (!cellName) return null;
  // The author's own artwork, its graphical pins projected onto the Cell
  // Pins' formal names; a map the Document validation would refuse never
  // reaches here, and the generated block stands in for one that does.
  const artwork = document.presentation?.cellSymbol?.artwork;
  const custom =
    artwork &&
    projectCellSymbolArtwork(artwork, terminals, {
      id: hierarchicalSymbolId(cellName),
      name: document.name,
    });
  if (custom) return SymbolDefinitionSchema.parse(custom);
  return createBlockSymbol(
    {
      id: hierarchicalSymbolId(cellName),
      name: document.name,
      terminals,
      presentation: document.presentation?.cellSymbol,
    },
    options,
  );
}

/** A supply pin's lead, which the variant hiding the pin hides with it. */
const SUPPLY_LEAD_PART = "supply-pin-lead:";

/**
 * A Cell's automatic block, with the variant that hides the Pins its Cell
 * draws as supplies and their leads (#2855): the block as generated, or as a
 * Project captured it, whose leads run from each pin into the body.
 */
export function withSupplyPinsHiddenVariant(
  definition: SymbolDefinition,
  pinNames: readonly string[],
): SymbolDefinition {
  const base = withoutSupplyPinsHiddenVariant(definition);
  const pins = base.pins.filter((pin) => pinNames.includes(pin.name));
  const parts: string[] = [];
  const primitives = base.primitives.map((primitive) => {
    const pin =
      primitive.kind === "line" && primitive.part === undefined
        ? pins.find(
            (candidate) =>
              candidate.at.x === primitive.from.x &&
              candidate.at.y === primitive.from.y,
          )
        : undefined;
    if (!pin) return primitive;
    const part = `${SUPPLY_LEAD_PART}${pin.name}`;
    parts.push(part);
    return { ...primitive, part };
  });
  return {
    ...base,
    primitives,
    variants: [
      ...base.variants,
      {
        id: SUPPLY_PINS_HIDDEN_VARIANT_ID,
        hiddenPinNames: pins.map((pin) => pin.name),
        hiddenPrimitiveParts: parts,
      },
    ],
  };
}

/** The block without that variant, as a Project saves it while unused. */
export function withoutSupplyPinsHiddenVariant(
  definition: SymbolDefinition,
): SymbolDefinition {
  if (
    !definition.variants.some(
      (variant) => variant.id === SUPPLY_PINS_HIDDEN_VARIANT_ID,
    )
  )
    return definition;
  return {
    ...definition,
    primitives: definition.primitives.map((primitive) => {
      if (!primitive.part?.startsWith(SUPPLY_LEAD_PART)) return primitive;
      const { part: _part, ...untagged } = primitive;
      return untagged;
    }),
    variants: definition.variants.filter(
      (variant) => variant.id !== SUPPLY_PINS_HIDDEN_VARIANT_ID,
    ),
  };
}

/**
 * The supply Pins each Cell's automatic block can hide, by its symbol ID:
 * every Cell drawing a supply Pin, and one whose callers hide them still,
 * though it draws none now, so their variant resolves. A Cell drawn with its
 * own artwork maps its supplies there instead (#2842).
 */
export function projectCellSupplyPinNames(
  project: Pick<CircuitProject, "documents">,
): Map<string, string[]> {
  const hiding = new Set(
    project.documents.flatMap((document) =>
      document.instances.flatMap((instance) =>
        instance.symbolVariantId === SUPPLY_PINS_HIDDEN_VARIANT_ID
          ? [instance.symbolId]
          : [],
      ),
    ),
  );
  const names = new Map<string, string[]>();
  for (const document of project.documents) {
    if (!document.netlist || document.presentation.cellSymbol?.artwork)
      continue;
    const id = hierarchicalSymbolId(document.netlist.name);
    const supplies = cellDrawnSupplyPins(document).map((pin) => pin.pinName);
    if (supplies.length || hiding.has(id)) names.set(id, supplies);
  }
  return names;
}

/** The Cells some Cell of the Project has placed. */
export function placedCellDocumentIds(
  project: Pick<CircuitProject, "documents">,
): Set<string> {
  return new Set(
    project.documents.flatMap((parent) =>
      parent.instances.flatMap((instance) =>
        instance.netlist?.binding?.kind === "subcircuit"
          ? [instance.netlist.binding.childDocumentId]
          : [],
      ),
    ),
  );
}

/** The block's Pin rows, in the order an automatic slot is taken. */
const ROW_PITCH = 20;

/**
 * Sides for the Pins with no stored placement, from where their Ports are
 * drawn in the Cell (#1319): left of the drawing's middle on the block's
 * west side, right of it on the east, in their drawn order from top to
 * bottom. sram6t drew bl left and blb right, and its block had them the
 * other way round, mirrored against its own schematic. A Port on the
 * middle, or not drawn, keeps the automatic rule.
 */
function drawnPinPlacements(
  document: SchematicDocument,
): CellSymbolPinPlacement[] {
  const stored = document.presentation.cellSymbol?.pinPlacements ?? [];
  const positions = document.instances.flatMap((instance) =>
    instance.placement ? [instance.placement.position] : [],
  );
  if (!positions.length) return [];
  const xs = positions.map((position) => position.x);
  const middle = (Math.min(...xs) + Math.max(...xs)) / 2;
  const ys = positions.map((position) => position.y);
  const level = (Math.min(...ys) + Math.max(...ys)) / 2;
  const drawnAt = (terminalId: string) => {
    const terminal = document.netlist?.terminals.find(
      (item) => item.id === terminalId,
    );
    return document.instances.find(
      (instance) => instance.id === terminal?.interfaceInstanceIds[0],
    )?.placement?.position;
  };
  const sides = { west: [], east: [], north: [], south: [] } as Record<
    "west" | "east" | "north" | "south",
    { terminalId: string; x: number; y: number }[]
  >;
  for (const terminal of projectCellSymbolTerminals(document)) {
    if (stored.some((placement) => placement.terminalId === terminal.id))
      continue;
    const at = drawnAt(terminal.id);
    if (!at) continue;
    // A Port drawn on the middle line takes the end it is drawn at. A
    // differential pair's tail, drawn below the pair, had no side, and the
    // automatic layout put it between outp and inp, three names in 20 units.
    sides[
      at.x < middle
        ? "west"
        : at.x > middle
          ? "east"
          : at.y > level
            ? "south"
            : at.y < level
              ? "north"
              : "west"
    ].push({ terminalId: terminal.id, ...at });
  }
  // The rows sit a little below the middle under a top Pin, a little above
  // it over a bottom one: the body grows evenly from its middle, and a top
  // name needs room above the first row only. A DAC unit with VDD on top
  // and four Pins down its left took 160 high with its rows from the
  // middle up, and 120 with them centred 10 below it.
  const ends = new Set([
    ...stored.map((placement) => placement.side),
    ...(["north", "south"] as const).filter((side) => sides[side].length),
  ]);
  const centre =
    ends.has("north") === ends.has("south") ? 0 : ends.has("north") ? 10 : -10;
  return (["west", "east", "north", "south"] as const).flatMap((side) => {
    const across = side === "north" || side === "south";
    const taken = new Set(
      stored
        .filter((placement) => placement.side === side)
        .map((placement) => placement.offset),
    );
    const count = sides[side].length;
    // A top or bottom Pin is centred along its end; the side rows follow the
    // top and bottom ones.
    let offsets = Array.from(
      { length: count },
      (_, index) =>
        (across ? 0 : centre) +
        ROW_PITCH * index -
        (ROW_PITCH / 2) * (count - 1),
    );
    if (offsets.some((offset) => taken.has(offset))) {
      offsets = [];
      for (let step = 0; offsets.length < count; step += 1) {
        const offset = (step % 2 ? -1 : 1) * Math.ceil(step / 2) * ROW_PITCH;
        if (!taken.has(offset)) offsets.push(offset);
      }
      offsets.sort((a, b) => a - b);
    }
    return sides[side]
      .sort((a, b) => (across ? a.x - b.x : a.y - b.y || a.x - b.x))
      .map((entry, index) => ({
        terminalId: entry.terminalId,
        side,
        offset: offsets[index]!,
      }));
  });
}

/**
 * The symbol a Cell no parent has placed yet shows, and the one its first
 * placement keeps (planPlaceCellInstance): Pins on the side their Ports are
 * drawn on (#1319), and a body with room for top and bottom Pin names
 * (#1327). A placed block's Pins never move, so this applies only before.
 */
export function unplacedCellSymbol(
  document: SchematicDocument,
): CellSymbolPresentation | undefined {
  const current = document.presentation.cellSymbol;
  const drawn = drawnPinPlacements(document);
  const base: CellSymbolPresentation | undefined = drawn.length
    ? {
        ...current,
        pinPlacements: [...(current?.pinPlacements ?? []), ...drawn],
      }
    : current;
  const terminals = projectCellSymbolTerminals(document);
  const fitted = hierarchicalBlockBodySize(terminals, base, {
    fitNames: true,
  });
  const plain = hierarchicalBlockBodySize(terminals, base);
  return fitted.width === plain.width && fitted.height === plain.height
    ? base
    : { ...base, minimumBodySize: fitted };
}

/**
 * Where every Pin of a Cell's block stands as its callers see it, in
 * interface order (#1320): a placed Cell's stored placements and automatic
 * slots; for a Cell no parent has placed yet, the layout its first placement
 * would store (unplacedCellSymbol).
 */
export function cellSymbolPinSlots(
  project: Pick<CircuitProject, "documents">,
  document: SchematicDocument,
): HierarchicalBlockPinSlot[] {
  return hierarchicalBlockPinSlots(
    projectCellSymbolTerminals(document),
    placedCellDocumentIds(project).has(document.id)
      ? document.presentation.cellSymbol
      : unplacedCellSymbol(document),
  );
}

export function createProjectHierarchicalSymbols(
  project: Pick<CircuitProject, "documents" | "topDocumentId"> &
    Partial<Pick<CircuitProject, "externalSubcircuitDefinitions">>,
  baseDefinitions: readonly SymbolDefinition[] | SymbolResolver = [],
): SymbolDefinition[] {
  // A Cell no parent has placed yet shows the symbol its first placement
  // keeps (unplacedCellSymbol); a placed block's Pins never move.
  const placed = placedCellDocumentIds(project);
  const internal = project.documents.flatMap((document) => {
    // Top is an entry point, not a restriction on Cell reuse. First placement
    // and definition preview must resolve before a caller exists.
    const definition = createHierarchicalBlockSymbol(
      placed.has(document.id)
        ? document
        : {
            ...document,
            presentation: {
              ...document.presentation,
              cellSymbol: unplacedCellSymbol(document),
            },
          },
    );
    return definition ? [definition] : [];
  });
  const external = (project.externalSubcircuitDefinitions ?? []).flatMap(
    (definition) => {
      const mapping =
        definition.presentation || definition.implementation
          ? undefined
          : resolvePdkSymbolMappingForTerminalOrder(
              definition.name,
              definition.terminals.map((terminal) => terminal.name),
            );
      const mappedDefinition = mapping
        ? "resolve" in baseDefinitions
          ? baseDefinitions.resolve(mapping.symbolId)?.definition
          : baseDefinitions.find(
              (candidate) => candidate.id === mapping.symbolId,
            )
        : undefined;
      if (mappedDefinition) {
        const { id: _baseId, name: _baseName, ...artwork } = mappedDefinition;
        return [
          SymbolDefinitionSchema.parse({
            ...artwork,
            id: externalSubcircuitSymbolId(definition.id),
            name: definition.name,
            hierarchicalBlock: true,
          }),
        ];
      }
      return [
        createBlockSymbol({
          id: externalSubcircuitSymbolId(definition.id),
          name:
            definition.implementation?.kind === "placeholder"
              ? `${definition.name} [unimplemented]`
              : definition.name,
          // A bus terminal is one aggregate pin, as a bus Cell Pin is (#2728).
          terminals: definition.terminals.map(
            ({ id, name, direction, signal }) => ({
              id,
              name,
              direction,
              ...(signal
                ? {
                    signalMembers: signal.members.map(({ id, name }) => ({
                      id,
                      name,
                    })),
                  }
                : {}),
            }),
          ),
          presentation: definition.presentation,
        }),
      ];
    },
  );
  return [...internal, ...external];
}

/** Authored inputs of generated blocks; used to invalidate only changed
 * interfaces/presentations while retaining captured artwork across releases. */
export function projectSymbolSources(
  project: Pick<CircuitProject, "documents" | "topDocumentId"> &
    Partial<Pick<CircuitProject, "externalSubcircuitDefinitions">>,
) {
  const sources = new Map<string, ComponentDefinitionSource>();
  for (const document of project.documents) {
    if (!document.netlist) continue;
    sources.set(hierarchicalSymbolId(document.netlist.name), {
      name: document.name,
      terminals: projectCellSymbolTerminals(document).map(
        ({ id, name, direction, nameContent }) => ({
          id,
          name,
          direction,
          ...(nameContent ? { nameContent } : {}),
        }),
      ),
      ...(document.presentation.cellSymbol
        ? { presentation: document.presentation.cellSymbol }
        : {}),
    });
  }
  for (const definition of project.externalSubcircuitDefinitions ?? [])
    sources.set(externalSubcircuitSymbolId(definition.id), {
      name: definition.name,
      // As for a Cell, a bus terminal's members follow from its name.
      terminals: definition.terminals.map(({ id, name, direction }) => ({
        id,
        name,
        direction,
      })),
      ...(definition.presentation
        ? { presentation: definition.presentation }
        : {}),
    });
  return sources;
}
