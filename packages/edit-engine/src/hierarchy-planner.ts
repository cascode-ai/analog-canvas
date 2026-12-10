// Cells and their callers: creating, renaming, deleting and placing Cells,
// external subcircuit definitions, and a Cell's block symbol.
import type {
  Annotation,
  CellSymbolPresentation,
  CellSymbolSide,
  CircuitProject,
  ExternalSubcircuitDefinition,
  SchematicDocument,
} from "@icm/model";
import {
  cellSymbolPinFitsBody,
  circuitComponentIssues,
  equalJsonValue,
  foldNetName,
  routeEnd,
} from "@icm/model";
import {
  resolveReviewedExternalBinding,
  resolveExternalTerminalBindings,
  resolveReviewedLibraryInterface,
} from "@icm/devices";
import {
  cellSymbolPinSlots,
  externalSubcircuitSymbolId,
  freeHierarchicalBlockOffsets,
  hierarchicalBlockBodySize,
  hierarchicalBlockPinSlots,
  hierarchicalSymbolId,
  placedCellDocumentIds,
  projectCellSymbolTerminals,
  unplacedCellSymbol,
} from "@icm/symbols";
import type { ProjectStructureEdit } from "./project-transaction.js";
import { requireDocument, transactDocument } from "./cell-document-edits.js";
import {
  proposeBlockSymbolLayout,
  resizeCellSymbolPresentation,
  type CellSymbolBodySize,
  type CellSymbolPinPitch,
} from "./cell-symbol-layout.js";

export interface SubcircuitInterfaceProposal {
  readonly source: {
    readonly structureRevision: number;
    readonly documentRevisions: Readonly<Record<string, number>>;
  };
  readonly target: {
    readonly kind: "internal" | "external";
    readonly id: string;
  };
  readonly callers: readonly {
    documentId: string;
    instanceId: string;
  }[];
  readonly diagnostics: readonly string[];
  readonly edits: readonly ProjectStructureEdit[];
}

function interfaceProposal(
  project: CircuitProject,
  target: SubcircuitInterfaceProposal["target"],
  edits: readonly ProjectStructureEdit[],
  diagnostics: readonly string[] = [],
): SubcircuitInterfaceProposal {
  const callers = project.documents.flatMap((document) =>
    document.instances.flatMap((instance) => {
      const binding = instance.netlist?.binding;
      const matches =
        (target.kind === "internal" &&
          binding?.kind === "subcircuit" &&
          binding.childDocumentId === target.id) ||
        (target.kind === "external" &&
          binding?.kind === "external-subcircuit" &&
          binding.definitionId === target.id);
      return matches
        ? [{ documentId: document.id, instanceId: instance.id }]
        : [];
    }),
  );
  return {
    source: {
      structureRevision: project.structureRevision,
      documentRevisions: Object.fromEntries(
        project.documents.map((document) => [document.id, document.revision]),
      ),
    },
    target,
    callers,
    diagnostics,
    edits,
  };
}

/** Build the one canonical subcircuit Instance projection of a child Cell. */
export function createHierarchyInstance(
  id: string,
  child: Pick<SchematicDocument, "id" | "netlist">,
  placement: NonNullable<SchematicDocument["instances"][number]["placement"]>,
  reference = id,
): SchematicDocument["instances"][number] {
  if (!child.netlist) {
    throw new Error(`Cell has no formal interface: ${child.id}`);
  }
  return {
    id,
    symbolId: hierarchicalSymbolId(child.netlist.name),
    reference: reference,
    placement,
    netlist: {
      parameters: {},
      binding: {
        kind: "subcircuit",
        childDocumentId: child.id,
      },
    },
  };
}

/** Build an `X` call to a project-local external interface, without a fake Cell body. */
export function createExternalSubcircuitInstance(
  id: string,
  definition: ExternalSubcircuitDefinition,
  placement: NonNullable<SchematicDocument["instances"][number]["placement"]>,
  reference = id,
): SchematicDocument["instances"][number] {
  const reviewed =
    definition.presentation || definition.implementation
      ? undefined
      : resolveReviewedExternalBinding(
          definition.name,
          definition.terminals.map((terminal) => terminal.name),
        );
  return {
    id,
    symbolId:
      definition.symbolId ??
      reviewed?.symbolId ??
      externalSubcircuitSymbolId(definition.id),
    reference: reference,
    placement,
    netlist: {
      parameters: {},
      binding: { kind: "external-subcircuit", definitionId: definition.id },
    },
  };
}

/**
 * Names, folded to lower case, that a Cell and an external circuit share. A
 * netlist calls both by that name, so one would shadow the other.
 */
export function externalCellNameClashes(
  project: CircuitProject,
): Map<string, string> {
  const cells = new Set(
    project.documents.map((document) =>
      (document.netlist?.name ?? document.name).toLowerCase(),
    ),
  );
  return new Map(
    project.externalSubcircuitDefinitions.flatMap((definition) =>
      cells.has(definition.name.toLowerCase())
        ? [[definition.name.toLowerCase(), definition.name] as const]
        : [],
    ),
  );
}

export function planCreateCell(
  document: SchematicDocument,
): ProjectStructureEdit[] {
  return [{ kind: "add_document", document }];
}

export function planRenameCell(
  project: CircuitProject,
  documentId: string,
  name: string,
): ProjectStructureEdit[] {
  const document = requireDocument(project, documentId);
  if (document.name === name) return [];
  return [{ kind: "rename_document", documentId, name }];
}

/** Why a Cell cannot be deleted: it is Top, or an instance still uses it. */
export type CellDeletionRefusal =
  | { reason: "top" }
  | { reason: "used"; documentId: string; instanceId: string };

/** The one rule deletion follows, for planners, transactions and the UI. */
export function cellDeletionRefusal(
  project: CircuitProject,
  documentId: string,
): CellDeletionRefusal | undefined {
  if (documentId === project.topDocumentId) return { reason: "top" };
  for (const document of project.documents)
    for (const instance of document.instances) {
      const binding = instance.netlist?.binding;
      if (
        binding?.kind === "subcircuit" &&
        binding.childDocumentId === documentId
      )
        return {
          reason: "used",
          documentId: document.id,
          instanceId: instance.id,
        };
    }
  return undefined;
}

export function planDeleteCell(
  project: CircuitProject,
  documentId: string,
): ProjectStructureEdit[] {
  requireDocument(project, documentId);
  const refusal = cellDeletionRefusal(project, documentId);
  if (refusal?.reason === "used") {
    throw new Error(
      `Cell ${documentId} is still referenced by ${refusal.documentId}.${refusal.instanceId}`,
    );
  }
  return [{ kind: "remove_document", documentId }];
}

export function planPlaceCellInstance(
  project: CircuitProject,
  parentDocumentId: string,
  instance: SchematicDocument["instances"][number],
  annotations: readonly Annotation[] = [],
): ProjectStructureEdit[] {
  const binding = instance.netlist?.binding;
  if (binding?.kind !== "subcircuit") {
    throw new Error(`Instance is not bound to a Cell: ${instance.id}`);
  }
  const child = requireDocument(project, binding.childDocumentId);
  return [
    ...firstPlacementSymbol(project, child),
    transactDocument(project, parentDocumentId, [
      { kind: "add_instance", instance },
      ...annotations.map((annotation) => ({
        kind: "upsert_schematic_annotation" as const,
        annotation,
      })),
    ]),
  ];
}

/**
 * A Cell no parent has placed shows the symbol its first placement keeps:
 * Pins on the side their Ports are drawn on (#1319), and room for top and
 * bottom Pin names (#1327). The first placement stores it, so the block does
 * not change once placed and later Pins never move under wires.
 */
function firstPlacementSymbol(
  project: CircuitProject,
  child: SchematicDocument,
): ProjectStructureEdit[] {
  if (placedCellDocumentIds(project).has(child.id)) return [];
  const next = unplacedCellSymbol(child);
  const current = child.presentation.cellSymbol;
  if (!next || equalJsonValue(next, current)) return [];
  return [
    transactDocument(project, child.id, [
      { kind: "set_cell_symbol_presentation", presentation: next },
    ]),
  ];
}

export function planPlaceExternalSubcircuitInstance(
  project: CircuitProject,
  parentDocumentId: string,
  instance: SchematicDocument["instances"][number],
  annotations: readonly Annotation[] = [],
): ProjectStructureEdit[] {
  const binding = instance.netlist?.binding;
  if (binding?.kind !== "external-subcircuit") {
    throw new Error(
      `Instance is not bound to an external subcircuit: ${instance.id}`,
    );
  }
  if (
    !project.externalSubcircuitDefinitions.some(
      (definition) => definition.id === binding.definitionId,
    )
  ) {
    throw new Error(
      `External subcircuit does not exist: ${binding.definitionId}`,
    );
  }
  return [
    transactDocument(project, parentDocumentId, [
      { kind: "add_instance", instance },
      ...annotations.map((annotation) => ({
        kind: "upsert_schematic_annotation" as const,
        annotation,
      })),
    ]),
  ];
}

/** Reviewed library semantics stay fixed through every Project write entrance. */
export function reviewedExternalDefinitionEditIssue(
  previous: ExternalSubcircuitDefinition | undefined,
  definition: ExternalSubcircuitDefinition,
): string | undefined {
  if (
    previous &&
    !previous.implementation &&
    resolveReviewedLibraryInterface(
      previous.name,
      previous.terminals.map((t) => t.name),
    ) &&
    (definition.implementation ||
      definition.name !== previous.name ||
      !equalJsonValue(definition.terminals, previous.terminals) ||
      !equalJsonValue(definition.formalParameters, previous.formalParameters))
  )
    return "Reviewed PDK interfaces and implementations are fixed. Create a new definition for an explicit model fork.";
  return undefined;
}

export function proposeUpsertExternalSubcircuitDefinition(
  project: CircuitProject,
  definition: ExternalSubcircuitDefinition,
): SubcircuitInterfaceProposal {
  const previous = project.externalSubcircuitDefinitions.find(
    (item) => item.id === definition.id,
  );
  const reviewedIssue = reviewedExternalDefinitionEditIssue(
    previous,
    definition,
  );
  if (reviewedIssue) {
    return interfaceProposal(
      project,
      { kind: "external", id: definition.id },
      [],
      [reviewedIssue],
    );
  }
  const diagnostics = project.documents.flatMap((document) =>
    document.instances.flatMap((instance) => {
      const binding = instance.netlist?.binding;
      if (
        binding?.kind !== "external-subcircuit" ||
        binding.definitionId !== definition.id
      ) {
        return [];
      }
      const component = project.componentDefinitions?.find(
        (item) =>
          item.symbol.id === instance.symbolId &&
          item.circuitBinding?.definitionId === definition.id,
      );
      const mappingIssue =
        component && circuitComponentIssues(component, definition)[0];
      if (mappingIssue)
        return [`${document.id}.${instance.id}: ${mappingIssue.message}`];
      const allowedPins = new Set(
        resolveExternalTerminalBindings(
          definition,
          instance.symbolId,
          component,
        ).pinNames,
      );
      const pins = new Set<string>();
      for (const net of document.nets) {
        for (const terminal of net.terminals) {
          if (terminal.instanceId === instance.id) pins.add(terminal.pinName);
        }
      }
      for (const route of document.routes) {
        for (const endpoint of [route.start, routeEnd(route)]) {
          if (
            endpoint.kind === "terminal" &&
            endpoint.instanceId === instance.id
          ) {
            pins.add(endpoint.pinName);
          }
        }
      }
      return [...pins]
        .filter((pinName) => !allowedPins.has(pinName))
        .map(
          (pinName) =>
            `${document.id}.${instance.id} references removed external terminal ${pinName}`,
        );
    }),
  );
  return interfaceProposal(
    project,
    { kind: "external", id: definition.id },
    [
      {
        kind: "upsert_external_subcircuit_definition",
        definition,
      },
    ],
    diagnostics,
  );
}

/**
 * Plans one definition-level hierarchy block presentation change. The Project
 * wrapper is deliberate: the changed child Symbol is visible to every caller
 * at the same structural revision, while terminal identities stay unchanged.
 */
export function planSetCellSymbolPresentation(
  project: CircuitProject,
  documentId: string,
  presentation: CellSymbolPresentation | null,
): ProjectStructureEdit[] {
  const document = project.documents.find((item) => item.id === documentId);
  if (!document?.netlist) {
    throw new Error(`Cell does not exist: ${documentId}`);
  }
  return [
    {
      kind: "transact_document",
      documentId,
      expectedRevision: document.revision,
      edits: [{ kind: "set_cell_symbol_presentation", presentation }],
    },
  ];
}

/**
 * The automatic block's size and Pin sides do not move custom artwork; they
 * stay as they were, for a reset to automatic.
 */
function refuseCustomArtworkLayout(document: SchematicDocument): void {
  if (document.presentation.cellSymbol?.artwork)
    throw new Error(
      `${document.netlist!.name} is drawn with a custom symbol: edit its artwork, or reset it to automatic before arranging the block. Nothing was changed.`,
    );
}

/** A Pin of a Cell's block, by name, and the side it is to stand on. */
export interface CellSymbolPinRequest {
  readonly name: string;
  readonly side: CellSymbolSide;
  /**
   * Along the side from the Symbol origin, a multiple of 10. Left out, the Pin
   * stays put on its own side, or takes the first free slot of a new one.
   */
  readonly offset?: number | undefined;
}

/**
 * Arrange a Cell's block Pins by name (#1320). A Pin not named keeps where
 * it stands: the whole current layout is stored (a placed Cell's stored and
 * automatic slots; an unplaced Cell's, the one its first placement would
 * store) and only the named Pins change. A named Pin with no offset stays
 * put when its side does not change; otherwise it takes the first free slot
 * on its side, in the order the block gives automatic slots. Planned through
 * planSetCellSymbolPresentation, so callers keep their Nets and the wiring
 * the change stretches is redrawn clear (#1316).
 */
export function planSetCellSymbolPins(
  project: CircuitProject,
  documentId: string,
  pins: readonly CellSymbolPinRequest[] = [],
  options: {
    readonly pack?: boolean | undefined;
    readonly pitch?: CellSymbolPinPitch | undefined;
  } = {},
): ProjectStructureEdit[] {
  const document = requireDocument(project, documentId);
  if (!document.netlist) throw new Error(`Cell does not exist: ${documentId}`);
  refuseCustomArtworkLayout(document);
  const pitch = options.pitch ?? 20;
  if (pitch !== 20 && pitch !== 40) {
    throw new Error(
      `${document.netlist.name}'s pin pitch ${String(options.pitch)} must be 20 or 40. Nothing was changed.`,
    );
  }
  if (!pins.length && !options.pack) {
    throw new Error(
      "Give at least one Pin to arrange, or pack: true. Nothing was changed.",
    );
  }
  const terminals = projectCellSymbolTerminals(document);
  const now = new Map(
    cellSymbolPinSlots(project, document).map((slot) => [
      slot.terminalId,
      slot,
    ]),
  );
  const nameOf = (terminalId: string) =>
    terminals.find((terminal) => terminal.id === terminalId)?.name ??
    terminalId;
  const asked = new Map<string, CellSymbolPinRequest>();
  for (const pin of pins) {
    const terminal = terminals.find(
      (item) => foldNetName(item.name) === foldNetName(pin.name),
    );
    if (!terminal)
      throw new Error(
        `${document.netlist.name} has no Pin "${pin.name}"; its Pins: ${
          terminals.map((item) => item.name).join(", ") || "none"
        }. Nothing was changed.`,
      );
    if (asked.has(terminal.id))
      throw new Error(
        `Pin ${terminal.name} is named twice. Nothing was changed.`,
      );
    if (
      pin.offset !== undefined &&
      (!Number.isInteger(pin.offset) || pin.offset % 10 !== 0)
    )
      throw new Error(
        `${terminal.name}'s offset ${pin.offset} is not a multiple of 10. Nothing was changed.`,
      );
    asked.set(terminal.id, pin);
  }
  // Who stands where, side by side: the Pins not named first.
  const standing = new Map<string, Map<number, string>>();
  const along = (side: CellSymbolSide) => {
    let offsets = standing.get(side);
    if (!offsets) standing.set(side, (offsets = new Map()));
    return offsets;
  };
  for (const terminal of terminals) {
    const slot = now.get(terminal.id);
    if (!slot || asked.has(terminal.id)) continue;
    if (!along(slot.side).has(slot.offset))
      along(slot.side).set(slot.offset, terminal.id);
  }
  const placed = new Map<string, { side: CellSymbolSide; offset: number }>();
  const freeOffsets = (side: CellSymbolSide) =>
    freeHierarchicalBlockOffsets(along(side).keys(), pitch).filter((offset) => {
      if (options.pack) return true;
      const bounds = document.presentation.cellSymbol?.bodyBounds;
      if (!bounds) return true;
      return cellSymbolPinFitsBody({ side, offset }, bounds);
    });
  const stand = (terminalId: string, side: CellSymbolSide, offset: number) => {
    const other = along(side).get(offset);
    if (other !== undefined)
      throw new Error(
        `${nameOf(terminalId)} and ${nameOf(other)} would stand on one slot, ${side} ${offset}. Free on ${side}, in the order a Pin with no offset takes them: ${freeOffsets(
          side,
        )
          .slice(0, 4)
          .join(", ")}. Nothing was changed.`,
      );
    along(side).set(offset, terminalId);
    placed.set(terminalId, { side, offset });
  };
  // An offset given wins its slot; a Pin staying on its side keeps its
  // place; the rest take the first free slot, in the order named.
  for (const [terminalId, pin] of asked)
    if (pin.offset !== undefined) stand(terminalId, pin.side, pin.offset);
  for (const [terminalId, pin] of asked) {
    const slot = now.get(terminalId);
    if (
      pin.offset === undefined &&
      slot?.side === pin.side &&
      !along(pin.side).has(slot.offset)
    )
      stand(terminalId, pin.side, slot.offset);
  }
  for (const [terminalId, pin] of asked) {
    if (placed.has(terminalId)) continue;
    const offset = freeOffsets(pin.side)[0];
    if (offset === undefined)
      throw new Error(
        `No free slot on the ${pin.side} side for ${nameOf(terminalId)}. Nothing was changed.`,
      );
    stand(terminalId, pin.side, offset);
  }
  const basePresentation = placedCellDocumentIds(project).has(document.id)
    ? document.presentation.cellSymbol
    : unplacedCellSymbol(document);
  let nextPresentation: CellSymbolPresentation = {
    ...basePresentation,
    pinPlacements: terminals.flatMap((terminal) => {
      const slot = placed.get(terminal.id) ?? now.get(terminal.id);
      return slot
        ? [{ terminalId: terminal.id, side: slot.side, offset: slot.offset }]
        : [];
    }),
  };
  if (options.pack) {
    const packed = proposeBlockSymbolLayout(
      {
        id: hierarchicalSymbolId(document.netlist.name),
        name: document.name,
        terminals,
        presentation: nextPresentation,
      },
      {
        kind: "pack-pins",
        pitch,
        ...(asked.size ? { terminalIds: [...asked.keys()] } : {}),
      },
    );
    if (!packed.ok) throw new Error(`${packed.reason}. Nothing was changed.`);
    nextPresentation = packed.presentation;
  } else if (
    [...placed].every(([terminalId, slot]) => {
      const before = now.get(terminalId);
      return before?.side === slot.side && before.offset === slot.offset;
    })
  ) {
    return [];
  }
  if (equalJsonValue(nextPresentation, document.presentation.cellSymbol))
    return [];
  return planSetCellSymbolPresentation(project, documentId, nextPresentation);
}

/**
 * Size a Cell's block body (#1879), storing it as the editor's resize does
 * (resizeCellSymbolPresentation), on the layout its callers see: a placed
 * Cell's stored one; an unplaced Cell's, the one its first placement would
 * store, kept whole so that placement keeps the size and its Pins (as
 * planSetCellSymbolPins keeps them). Unlike the editor's resize, it checks
 * the size: a centred body's
 * edges stand on the 10-unit grid at multiples of 20, explicit edges at
 * multiples of 10. A size too small is refused with the smallest that fits:
 * room for the Pins and their names, as a first placement fits them, or,
 * inside explicit edges, for the Pins. A stored minimum does not count, so a
 * block a fitted size keeps large can shrink. Planned through
 * planSetCellSymbolPresentation, so callers keep their Nets and the wiring
 * the change stretches is redrawn clear.
 */
export function planSetCellSymbolSize(
  project: CircuitProject,
  documentId: string,
  size: CellSymbolBodySize,
): ProjectStructureEdit[] {
  const document = requireDocument(project, documentId);
  if (!document.netlist) throw new Error(`Cell does not exist: ${documentId}`);
  refuseCustomArtworkLayout(document);
  const cell = document.netlist.name;
  const layout = placedCellDocumentIds(project).has(document.id)
    ? document.presentation.cellSymbol
    : unplacedCellSymbol(document);
  const bounds = layout?.bodyBounds;
  const terminals = projectCellSymbolTerminals(document);
  let fits: CellSymbolBodySize;
  if (bounds) {
    // Edges keep their top-left corner; each Pin stays 10 from a corner.
    const slots = hierarchicalBlockPinSlots(terminals, layout);
    const farthestPin = (sides: readonly CellSymbolSide[]) =>
      Math.max(
        -Infinity,
        ...slots
          .filter((slot) => sides.includes(slot.side))
          .map((slot) => slot.offset + 10),
      );
    fits = {
      width: Math.max(20, farthestPin(["north", "south"]) - bounds.left),
      height: Math.max(20, farthestPin(["west", "east"]) - bounds.top),
    };
  } else {
    const { minimumBodySize: _stored, ...unsized } = layout ?? {};
    fits = hierarchicalBlockBodySize(terminals, unsized, { fitNames: true });
  }
  for (const axis of ["width", "height"] as const) {
    const value = size[axis];
    if (!Number.isInteger(value) || value <= 0)
      throw new Error(
        `${cell}'s block ${axis} ${value} is not a positive whole number. Nothing was changed.`,
      );
    if (bounds && value % 10 !== 0)
      throw new Error(
        `${cell}'s block keeps its edges on the 10-unit grid: a ${axis} of ${value} is not a multiple of 10. Nothing was changed.`,
      );
    if (!bounds && value % 20 !== 0) {
      const below = Math.floor(value / 20) * 20;
      const fitting = [below, below + 20].filter((item) => item >= fits[axis]);
      throw new Error(
        `${cell}'s block is centred on its origin, so a ${axis} of ${value} puts its edges off the 10-unit grid: use a multiple of 20, such as ${(fitting.length
          ? fitting
          : [fits[axis]]
        ).join(" or ")}. Nothing was changed.`,
      );
    }
  }
  if (size.width < fits.width || size.height < fits.height)
    throw new Error(
      `${cell}'s Pins${bounds ? "" : " and their names"} need a body at least ${fits.width} wide and ${fits.height} high; ${size.width} x ${size.height} is too small. Nothing was changed.`,
    );
  const next = resizeCellSymbolPresentation(layout, size);
  if (equalJsonValue(next, document.presentation.cellSymbol)) return [];
  return planSetCellSymbolPresentation(project, documentId, next);
}
