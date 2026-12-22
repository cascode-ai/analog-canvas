// Reshaping the hierarchy: copy a Cell for one instance, switch the Cell an
// instance uses, turn selected parts into a new Cell, and flatten an instance
// back into its parent. Each plan is one Project transaction, so one Undo
// reverts it, and the edit engine validates it like any other edit.
import {
  createHierarchyInstance,
  executeProjectTransaction,
  planCellSelectionDeletion,
  type ProjectStructureEdit,
  type SchematicEdit,
} from "@icm/edit-engine";
import {
  deriveProjectNetNameProjection,
  resolveDocumentLogicalNets,
  resolveEndpointConnection,
  resolveMosBulkConnection,
  resolveVisualAnchor,
  supplyMarkerForSymbol,
  visibleInstanceBounds,
} from "@icm/derived";
import {
  bindsProjectCell,
  parameterExpressionBody,
  parameterReferences,
} from "@icm/devices";
import {
  createCellDocument,
  flattenRichText,
  plainNameDocument,
  routeEnd,
  type CircuitProject,
  type Instance,
  type Point,
  type Rect,
  type RouteEndpoint,
  type SchematicDocument,
} from "@icm/model";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  hierarchicalSymbolId,
  unplacedCellSymbol,
  type SymbolResolver,
} from "@icm/symbols";

import {
  captureDocumentComposition,
  copySelection,
  type SchematicClipboard,
} from "../clipboard/clipboard";
import {
  clipboardPlacementAnchor,
  orientClipboard,
} from "../clipboard/copy-placement";
import { proposePaste } from "../clipboard/paste-proposal";
import { planPlacedCellPin } from "../component-insert/cell-pin-placement";
import type { PlacementOrientationOperation } from "../../interaction/shortcut-orientation";
import {
  CELL_NAME,
  cellNameIssue,
  inferPinDirection,
  type ChildPortDraft,
} from "./new-cell";
import { cellPlacementIssue } from "./project-structure-commands";
import {
  cellCallee,
  requireCell,
  resolveCall,
  resolveCellUse,
  type CallPort,
  type CellUse,
  type Callee,
} from "./hierarchy-callee";

type Terminal = { instanceId: string; pinName: string };

/** A Pin of a Cell made from a selection: one per Net leaving the parts. */
export interface SelectionCellPin extends ChildPortDraft {
  netId: string;
}

function transactOn(
  document: SchematicDocument,
  edits: readonly SchematicEdit[],
): ProjectStructureEdit {
  return {
    kind: "transact_document",
    documentId: document.id,
    expectedRevision: document.revision,
    edits: [...edits],
  };
}

function applyDraft(
  project: CircuitProject,
  edits: readonly ProjectStructureEdit[],
): CircuitProject {
  const result = executeProjectTransaction(project, {
    projectId: project.id,
    expectedStructureRevision: project.structureRevision,
    transactionId: "hierarchy-refactor-draft",
    actor: { kind: "human", id: "human-local" },
    edits: [...edits],
  });
  if (!result.ok)
    throw new Error(
      result.diagnostics.map((item) => item.message).join("; ") ||
        "The new Cell could not be built",
    );
  return result.project;
}

function snap(value: number, grid: number): number {
  return Math.round(value / grid) * grid;
}

/** The first free one of `base`, `base_2`, `base_3`…; `from` skips ahead. */
function freeName(
  base: string,
  taken: (name: string) => boolean,
  from = 1,
): string {
  for (let index = from; ; index += 1) {
    const name = index === 1 ? base : `${base}_${index}`;
    if (!taken(name)) return name;
  }
}

function freeInstanceId(document: SchematicDocument, base: string): string {
  const taken = new Set(document.instances.map((item) => item.id));
  return freeName(base, (id) => taken.has(id));
}

function nextCellReference(document: SchematicDocument): string {
  const taken = new Set(
    document.instances.flatMap((item) =>
      [item.id, item.reference ?? ""].map((text) => text.toLowerCase()),
    ),
  );
  for (let index = 1; ; index += 1)
    if (!taken.has(`x${index}`)) return `X${index}`;
}

/**
 * A free name for a variant of the Cell named `base`: its numbered next,
 * `amp_2` for `amp` and `amp_3` for `amp_2`, never the bare stem.
 */
function variantCellName(project: CircuitProject, base: string): string {
  const cleaned = base.replace(/[^A-Za-z0-9_]/gu, "_");
  const valid = CELL_NAME.test(cleaned) ? cleaned : `cell_${cleaned}`;
  const [, stem, number] = /^(.*?)(?:_(\d+))?$/u.exec(valid)!;
  return freeName(
    stem || valid,
    (name) => cellNameIssue(project, name) !== undefined,
    number ? Number(number) + 1 : 2,
  );
}

function assertNewCellName(project: CircuitProject, name: string): void {
  const issue = cellNameIssue(project, name);
  if (issue) throw new Error(issue);
}

/** Overrides an instance has of parameters `to` does not declare. */
function undeclaredOverrides(
  instance: Instance,
  to: SchematicDocument,
): string[] {
  const declared = new Set(
    (to.netlist?.formalParameters ?? []).map((parameter) =>
      parameter.name.toLowerCase(),
    ),
  );
  return Object.keys(instance.netlist?.parameters ?? {}).filter(
    (name) => !declared.has(name.toLowerCase()),
  );
}

/**
 * Bind an instance to another Cell with the same Pins, as a rename does: a
 * block's symbol and Cell change together while a Library gate keeps its
 * own, the Cell name shown beside it follows, Pin spellings follow the new
 * Cell, each bus member keeps its Net by member name, and overrides of
 * parameters the new Cell does not declare are dropped.
 */
function rebindEdits(
  parent: SchematicDocument,
  instance: Instance,
  from: Callee,
  to: SchematicDocument,
): SchematicEdit[] {
  const target = new Map(
    cellCallee(to).ports.map((port) => [port.name.toLowerCase(), port]),
  );
  // Only a pin something is drawn to has a spelling or members to follow.
  const used = new Set(
    [
      ...parent.nets.flatMap((net) => net.terminals),
      ...parent.routes.flatMap((route) => [route.start, routeEnd(route)]),
      ...parent.noConnects.map((mark) => mark.endpoint),
    ].flatMap((end) =>
      "instanceId" in end && end.instanceId === instance.id
        ? [end.pinName]
        : [],
    ),
  );
  const ports = from.ports.filter((port) => used.has(port.name));
  const pinMap = Object.fromEntries(
    ports.flatMap(({ name }) => {
      const next = target.get(name.toLowerCase())?.name;
      return next && next !== name ? [[name, next]] : [];
    }),
  );
  const memberMap = Object.fromEntries(
    ports.flatMap(({ name, members }) => {
      const next = target.get(name.toLowerCase())?.members;
      const moved = Object.fromEntries(
        (members ?? []).flatMap((member, index) =>
          next?.[index] && next[index].id !== member.id
            ? [[member.id, next[index].id]]
            : [],
        ),
      );
      return Object.keys(moved).length ? [[name, moved]] : [];
    }),
  );
  const stale = undeclaredOverrides(instance, to);
  const master = parent.annotations.find(
    (annotation) =>
      annotation.id === `instance-master-${instance.id}` &&
      annotation.kind === "instance-value" &&
      annotation.content &&
      flattenRichText(annotation.content) === from.name,
  );
  return [
    {
      kind: "set_instance_binding",
      instanceId: instance.id,
      binding: { kind: "subcircuit", childDocumentId: to.id },
    },
    // A gate or flip-flop meets the Cell through its own Pins (#1450).
    ...(bindsProjectCell(instance.symbolId)
      ? []
      : [
          {
            kind: "set_instance_symbol" as const,
            instanceId: instance.id,
            symbolId: hierarchicalSymbolId(to.netlist?.name ?? to.name),
            ...(Object.keys(pinMap).length ? { pinMap } : {}),
            ...(Object.keys(memberMap).length ? { memberMap } : {}),
          },
        ]),
    ...(master
      ? [
          {
            kind: "upsert_schematic_annotation" as const,
            annotation: { ...master, content: plainNameDocument(to.name) },
          },
        ]
      : []),
    ...(stale.length
      ? [
          {
            kind: "patch_instance_netlist_parameters" as const,
            instanceId: instance.id,
            unset: stale,
          },
        ]
      : []),
  ];
}

/**
 * Give one instance its own copy of its Cell, so that it can change without
 * changing the Cell's other uses. The copy calls the same children.
 */
export function planMakeUniqueCell(
  project: CircuitProject,
  use: CellUse,
  copyId: string,
  copyName?: string,
): { name: string; sourceName: string; edits: ProjectStructureEdit[] } {
  const { parent, instance, cell: source } = resolveCellUse(project, use);
  const name = copyName ?? variantCellName(project, source.netlist!.name);
  assertNewCellName(project, name);
  const copy = structuredClone(source);
  copy.id = copyId;
  copy.name = name;
  copy.netlist!.name = name;
  // The copy is the author's own Cell, not a second import of the source.
  delete copy.sourceBinding;
  delete copy.importReference;
  return {
    name,
    sourceName: source.name,
    edits: [
      { kind: "add_document", document: copy },
      transactOn(
        parent,
        rebindEdits(parent, instance, cellCallee(source), copy),
      ),
    ],
  };
}

/**
 * Why the uses of `source` cannot switch to `cell`: it would contain itself,
 * or its Pin names (ignoring case) or bus widths differ.
 * Undefined when they can.
 */
function replacementIssue(
  project: CircuitProject,
  uses: readonly CellUse[],
  source: Callee,
  cell: SchematicDocument,
): string | undefined {
  const cycle = [...new Set(uses.map((use) => use.documentId))]
    .map((id) => cellPlacementIssue(project, id, cell.id))
    .find(Boolean);
  if (cycle) return cycle;
  const wanted = new Map(
    source.ports.map((port) => [port.name.toLowerCase(), port]),
  );
  const offered = new Map(
    cellCallee(cell).ports.map((port) => [port.name.toLowerCase(), port]),
  );
  const width = (port: CallPort) => port.members?.length ?? 1;
  const differences = [
    ...[...wanted].flatMap(([key, port]) => {
      const other = offered.get(key);
      if (!other) return [`no ${port.name}`];
      // Equal names are equal expressions, so equal widths list equal members.
      return width(port) === width(other)
        ? []
        : [`${port.name} is ${width(port)} wide, not ${width(other)}`];
    }),
    ...[...offered].flatMap(([key, port]) =>
      wanted.has(key) ? [] : [`extra ${port.name}`],
    ),
  ];
  return differences.length
    ? `Pins differ: ${differences.join(", ")}`
    : undefined;
}

/** Each Cell an instance could switch to, with the reason it cannot, if any. */
export function replacementCandidates(
  project: CircuitProject,
  uses: readonly CellUse[],
  sourceId: string,
): { cell: SchematicDocument; issue?: string; drops?: string[] }[] {
  const source = cellCallee(requireCell(project, sourceId));
  return project.documents
    .filter((cell) => cell.id !== sourceId && cell.netlist)
    .map((cell) => {
      const issue = replacementIssue(project, uses, source, cell);
      if (issue) return { cell, issue };
      const drops = [
        ...new Set(
          uses.flatMap((use) =>
            undeclaredOverrides(resolveCellUse(project, use).instance, cell),
          ),
        ),
      ];
      return drops.length ? { cell, drops } : { cell };
    });
}

/**
 * Switch instances of a Cell or an external circuit to a Cell with the same
 * Pins, in one step.
 */
export function planReplaceCell(
  project: CircuitProject,
  uses: readonly CellUse[],
  replacementId: string,
): ProjectStructureEdit[] {
  const to = requireCell(project, replacementId);
  const byDocument = new Map<string, SchematicEdit[]>();
  for (const use of uses) {
    const { parent, instance, callee } = resolveCall(project, use);
    if (callee.cell?.id === replacementId) continue;
    const issue = replacementIssue(project, [use], callee, to);
    if (issue)
      throw new Error(`${to.name} cannot replace ${callee.name}: ${issue}`);
    const edits = byDocument.get(parent.id) ?? [];
    edits.push(...rebindEdits(parent, instance, callee, to));
    byDocument.set(parent.id, edits);
  }
  return [...byDocument].map(([id, edits]) =>
    transactOn(requireCell(project, id), edits),
  );
}

function selectableParts(
  parent: SchematicDocument,
  instanceIds: readonly string[],
): Set<string> {
  // A Cell's own Pins stay with it; they are its interface, not its parts.
  const pins = new Set(
    parent.netlist?.terminals.flatMap(
      (terminal) => terminal.interfaceInstanceIds,
    ) ?? [],
  );
  const parts = new Set(
    instanceIds.filter(
      (id) => !pins.has(id) && parent.instances.some((item) => item.id === id),
    ),
  );
  // A supply marker stays where its wire also reaches a part left behind, or
  // where its Net is a Cell Pin: a Pin then brings that Net to the parts.
  const markers = new Set(
    parent.instances.flatMap((item) =>
      parts.has(item.id) && supplyMarkerForSymbol(item.symbolId)
        ? [item.id]
        : [],
    ),
  );
  if (!markers.size) return parts;
  const logical = resolveDocumentLogicalNets(parent);
  for (const net of parent.nets) {
    if (
      net.terminals.every((item) => parts.has(item.instanceId)) &&
      !logical.byBaseNetId.get(net.id)?.formalTerminalIds.length
    )
      continue;
    for (const { instanceId } of net.terminals)
      if (markers.has(instanceId)) parts.delete(instanceId);
  }
  return parts;
}

/** One Logical Net the selected parts are on. */
interface SelectionNet {
  readonly logicalId: string;
  /** Its Base Nets that hold a selected part's pin or body. */
  readonly insideNetIds: readonly string[];
  /** Whether it takes a Pin: anything else in the parent is on it or knows it
   * by name, and no global name of it moves along. */
  readonly leaves: boolean;
}

/** The Logical Nets of the selected parts, in the parent's Net order. */
function selectionNets(
  parent: SchematicDocument,
  parts: ReadonlySet<string>,
  moving: SchematicClipboard,
): SelectionNet[] {
  const logical = resolveDocumentLogicalNets(parent);
  const inside = new Set(
    parent.nets.flatMap((net) =>
      net.terminals.some((item) => parts.has(item.instanceId)) ? [net.id] : [],
    ),
  );
  // A body following the Cell's default is on that Net without a pin of it.
  for (const instance of parent.instances) {
    const body =
      parts.has(instance.id) &&
      resolveMosBulkConnection(parent, instance, logical);
    if (body && body.net) inside.add(body.net.id);
  }
  // A global name that moves with the parts still means the same Net there.
  const globals = new Set(
    moving.connectivityEvidence.flatMap((item) =>
      item.kind === "name-claim" && item.scope === "global" ? [item.netId] : [],
    ),
  );
  return logical.groups.flatMap((group) => {
    const insideNetIds = parent.nets.flatMap((net) =>
      inside.has(net.id) && group.baseNetIds.includes(net.id) ? [net.id] : [],
    );
    if (!insideNetIds.length) return [];
    const outside = parent.nets.some(
      (net) =>
        group.baseNetIds.includes(net.id) &&
        net.terminals.some((item) => !parts.has(item.instanceId)),
    );
    return [
      {
        logicalId: group.id,
        insideNetIds,
        leaves:
          group.formalTerminalIds.length > 0 ||
          (!insideNetIds.some((id) => globals.has(id)) &&
            (group.scope === "global" || outside)),
      },
    ];
  });
}

/** The Pins a Cell made from these parts needs, named after their Nets. */
export function selectionCellPins(
  project: CircuitProject,
  parentId: string,
  instanceIds: readonly string[],
): SelectionCellPin[] {
  const parent = requireCell(project, parentId);
  const parts = selectableParts(parent, instanceIds);
  const names =
    deriveProjectNetNameProjection(project).byDocumentId.get(parentId);
  const logical = resolveDocumentLogicalNets(parent);
  const order = new Map(parent.nets.map((net, index) => [net.id, index]));
  const used = new Set<string>();
  const moving = partsClipboard(project, parent, parts);
  if (!moving) return [];
  return selectionNets(parent, parts, moving)
    .filter((net) => net.leaves)
    .map((net) => ({ netId: net.insideNetIds[0]!, ...net }))
    .sort((a, b) => order.get(a.netId)! - order.get(b.netId)!)
    .map(({ netId }) => {
      // A second supply marker's Net has its name from the first one's.
      const spelled = (
        names?.get(netId)?.preferredSpelling ??
        logical.byBaseNetId.get(netId)?.name ??
        ""
      ).replace(/[^A-Za-z0-9_]/gu, "_");
      const base = /^[A-Za-z_]/u.test(spelled)
        ? spelled
        : `n${order.get(netId)! + 1}`;
      const name = freeName(base, (text) => used.has(text.toLowerCase()));
      used.add(name.toLowerCase());
      return { name, direction: inferPinDirection(name), netId };
    });
}

function boundsOf(points: readonly { x: number; y: number }[]) {
  if (!points.length) return null;
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: Math.min(...ys),
    maxY: Math.max(...ys),
  };
}

function partPositions(parent: SchematicDocument, parts: ReadonlySet<string>) {
  return parent.instances.flatMap((item) =>
    parts.has(item.id) && item.placement ? [item.placement.position] : [],
  );
}

/** Each placed part's box as the canvas draws it, but those in `skip`. */
function partBoxes(
  document: SchematicDocument,
  resolver: SymbolResolver,
  skip: ReadonlySet<string> = new Set(),
): Rect[] {
  return visibleInstanceBounds(document, resolver).flatMap((item) =>
    skip.has(item.id) ? [] : [item.bounds],
  );
}

/** Where pins and Junctions stand, the points a new pin would join. */
function endPoints(document: SchematicDocument, resolver: SymbolResolver) {
  return [
    ...document.junctions.map((item) => item.position),
    ...document.instances.flatMap((instance) =>
      instance.placement
        ? (
            resolver.resolve(instance.symbolId, instance.symbolVariantId)
              ?.definition.pins ?? []
          ).flatMap(
            (pin) =>
              resolveEndpointConnection(document, resolver, {
                kind: "terminal",
                instanceId: instance.id,
                pinName: pin.name,
              })?.contactPoint ?? [],
          )
        : [],
    ),
  ];
}

/** Whether moving `pins` by an offset puts one of them on a taken point. */
function landsOn(pins: readonly Point[], taken: readonly Point[]) {
  const spots = new Set(taken.map((point) => `${point.x},${point.y}`));
  return (offset: Point) =>
    pins.some((pin) => spots.has(`${pin.x + offset.x},${pin.y + offset.y}`));
}

/**
 * The first candidate offset, snapped, at which `boxes` keep two grid steps
 * from every obstacle; else one that puts them beside all of them, right. A
 * pin of `pins` never lands on one of `taken`, which would join the two.
 */
function clearOffset(
  boxes: readonly Rect[],
  obstacles: readonly Rect[],
  candidates: readonly [Point, ...Point[]],
  grid: number,
  pins: readonly Point[] = [],
  taken: readonly Point[] = [],
): Point {
  const gap = 2 * grid;
  const lands = landsOn(pins, taken);
  const clear = (offset: Point) =>
    !lands(offset) &&
    boxes.every((box) =>
      obstacles.every(
        (other) =>
          box.x + offset.x >= other.x + other.width + gap ||
          other.x >= box.x + offset.x + box.width + gap ||
          box.y + offset.y >= other.y + other.height + gap ||
          other.y >= box.y + offset.y + box.height + gap,
      ),
    );
  const snapped = candidates.map((point) => ({
    x: snap(point.x, grid),
    y: snap(point.y, grid),
  }));
  const free = snapped.find(clear);
  if (free) return free;
  const beside = (at: Point): Point => {
    while (lands(at)) at = { x: at.x + grid, y: at.y };
    return at;
  };
  if (!boxes.length || !obstacles.length) return beside(snapped[0]!);
  const right = Math.max(...obstacles.map((other) => other.x + other.width));
  const left = Math.min(...boxes.map((box) => box.x));
  return beside({
    x: Math.ceil((right + 2 * gap - left) / grid) * grid,
    y: snapped[0]!.y,
  });
}

/** Parameter names a value's expression refers to, as `{2*gain}` does. */
function referencedNames(values: readonly unknown[]): Set<string> {
  const names = new Set<string>();
  for (const value of values) {
    const body =
      typeof value === "string" ? parameterExpressionBody(value) : undefined;
    for (const reference of body === undefined ? [] : parameterReferences(body))
      names.add(reference.name.toLowerCase());
  }
  return names;
}

/** Why these parts cannot move into a Cell of their own, if they cannot. */
export function cellFromSelectionRefusal(
  project: CircuitProject,
  parentId: string,
  instanceIds: readonly string[],
): string | undefined {
  const parent = project.documents.find((cell) => cell.id === parentId);
  const parts = parent ? selectableParts(parent, instanceIds) : new Set();
  if (!parts.size) return "Select the parts to move into the new Cell";
  // A coupling is a K in one Cell; it cannot reach across the new boundary.
  const split = parent?.inductorCouplings?.find(
    (coupling) =>
      coupling.members.filter((member) => parts.has(member.instanceId))
        .length === 1,
  );
  return split
    ? `Select both inductors of ${split.name}, or neither, to keep the coupling`
    : undefined;
}

/**
 * A copy keeps only the connections its own wires draw, but parts moving into
 * a Cell keep every one they had: each Net they are on goes with them, wired
 * or not, as do the bodies following a default, the names imported inner
 * Nets carry and the pins marked unused (#2203).
 */
function carryConnections(
  parent: SchematicDocument,
  parts: ReadonlySet<string>,
  clipboard: SchematicClipboard,
): void {
  const copied = new Map(clipboard.nets.map((net) => [net.id, net]));
  const carried = new Set<string>();
  const inner = new Set<string>();
  for (const net of parent.nets) {
    const inside = net.terminals.filter((item) => parts.has(item.instanceId));
    if (!inside.length) continue;
    carried.add(net.id);
    if (inside.length === net.terminals.length) inner.add(net.id);
    const target = copied.get(net.id);
    if (!target) {
      clipboard.nets.push({ id: net.id, terminals: structuredClone(inside) });
      continue;
    }
    const held = new Set(
      target.terminals.map((item) => `${item.instanceId}\0${item.pinName}`),
    );
    target.terminals.push(
      ...inside.filter(
        (item) => !held.has(`${item.instanceId}\0${item.pinName}`),
      ),
    );
  }
  // A body that followed the parent's default joins that Net explicitly, as
  // a copy's body does, so the child's own default cannot move it.
  const byId = new Map(clipboard.nets.map((net) => [net.id, net]));
  for (const instance of parent.instances) {
    if (!parts.has(instance.id)) continue;
    const body = resolveMosBulkConnection(parent, instance);
    if (!body?.net || body.materialized) continue;
    let net = byId.get(body.net.id);
    if (!net) {
      // The parts reach the default Net by their bodies alone.
      net = { id: body.net.id, terminals: [] };
      clipboard.nets.push(net);
      byId.set(net.id, net);
      carried.add(net.id);
    }
    if (
      !net.terminals.some(
        (item) => item.instanceId === instance.id && item.pinName === "B",
      )
    )
      net.terminals.push({ instanceId: instance.id, pinName: "B" });
  }
  // A global name an import declared, such as its ground 0, comes with the
  // source record that owns it; a Pin names its own Net.
  const declared = new Set(
    parent.connectivityEvidence.flatMap((item) =>
      item.kind === "name-claim" &&
      item.owner.kind === "global-declaration" &&
      carried.has(item.netId)
        ? [`${item.netId}\0${item.owner.sourceNetId}`]
        : [],
    ),
  );
  const evidence = new Set(
    clipboard.connectivityEvidence.map((item) => item.id),
  );
  clipboard.connectivityEvidence.push(
    ...structuredClone(
      parent.connectivityEvidence.filter((item) => {
        if (evidence.has(item.id)) return false;
        switch (item.kind) {
          case "net-name-hint":
            return inner.has(item.netId);
          case "name-claim":
            return (
              item.owner.kind === "global-declaration" &&
              carried.has(item.netId)
            );
          case "spice-source":
            return declared.has(`${item.netId}\0${item.sourceNetId}`);
          default:
            return false;
        }
      }),
    ),
  );
  const marks = new Set(clipboard.noConnects.map((item) => item.id));
  clipboard.noConnects.push(
    ...structuredClone(
      parent.noConnects.filter(
        (item) => parts.has(item.endpoint.instanceId) && !marks.has(item.id),
      ),
    ),
  );
}

/** The parts as they move, with every connection they had. */
function partsClipboard(
  project: CircuitProject,
  parent: SchematicDocument,
  parts: ReadonlySet<string>,
): SchematicClipboard | null {
  const clipboard = copySelection(
    parent,
    [...parts],
    [],
    undefined,
    createProjectSymbolResolver(project, builtInSymbols),
  );
  if (clipboard) carryConnections(parent, parts, clipboard);
  return clipboard;
}

/**
 * Move the selected parts into a new Cell and put an instance of it in their
 * place. Every Net they are on moves with them, unrouted; each Net that also
 * leaves them becomes a Pin, joined in the parent to the Net it came from.
 * Parent parameters the parts use become the Cell's parameters, passed
 * through.
 */
export function planCellFromSelection(
  project: CircuitProject,
  parentId: string,
  instanceIds: readonly string[],
  childId: string,
  name: string,
  pins: readonly SelectionCellPin[],
  sequence: number,
): {
  instanceId: string;
  /** How many parts moved; the Cell's own Pins stay where they are. */
  moved: number;
  edits: ProjectStructureEdit[];
} {
  assertNewCellName(project, name);
  const refusal = cellFromSelectionRefusal(project, parentId, instanceIds);
  if (refusal) throw new Error(refusal);
  const parent = requireCell(project, parentId);
  const parts = selectableParts(parent, instanceIds);
  const resolver = createProjectSymbolResolver(project, builtInSymbols);
  const clipboard = partsClipboard(project, parent, parts);
  if (!clipboard) throw new Error("Nothing to move into the new Cell");

  // The parts keep their coordinates inside the new Cell.
  let draft: CircuitProject = {
    ...project,
    documents: [
      ...project.documents,
      createCellDocument(childId, name, parent.presentation),
    ],
  };
  const paste = proposePaste(
    requireCell(draft, childId),
    clipboard,
    { x: 0, y: 0 },
    sequence,
    draft,
    createProjectSymbolResolver(draft, builtInSymbols),
  );
  if (paste.errors.length) throw new Error(paste.errors.join("; "));
  const passed = (parent.netlist?.formalParameters ?? []).filter((parameter) =>
    referencedNames(
      clipboard.instances.flatMap((item) =>
        Object.values(item.netlist?.parameters ?? {}),
      ),
    ).has(parameter.name.toLowerCase()),
  );
  draft = applyDraft(draft, [
    transactOn(requireCell(draft, childId), [
      ...paste.edits,
      ...(passed.length
        ? [
            {
              kind: "set_cell_formal_parameters" as const,
              formalParameters: passed.map((parameter) => ({ ...parameter })),
            },
          ]
        : []),
    ]),
  ]);

  // Pieces of one Net that only a name outside the parts held together are
  // one Net in the Cell too.
  const nets = selectionNets(parent, parts, clipboard);
  const moved = new Map(
    clipboard.nets.flatMap((net) =>
      net.terminals.map((item) => [
        `${paste.idRemap.instances[item.instanceId] ?? item.instanceId}\0${item.pinName}`,
        net.id,
      ]),
    ),
  );
  /** The new Cell's Nets one Net of the parts became. */
  const childNets = ({ insideNetIds }: SelectionNet) =>
    requireCell(draft, childId).nets.filter((net) =>
      net.terminals.some((item) => {
        const from = moved.get(`${item.instanceId}\0${item.pinName}`);
        return from !== undefined && insideNetIds.includes(from);
      }),
    );
  const inCell = resolveDocumentLogicalNets(requireCell(draft, childId));
  const pieces = nets.flatMap((net): SchematicEdit[] => {
    const [first, ...rest] = [
      ...new Map(
        childNets(net).map(({ id }) => [
          inCell.byBaseNetId.get(id)?.id ?? id,
          id,
        ]),
      ).values(),
    ];
    return rest.map((sourceNetId) => ({
      kind: "merge_nets",
      targetNetId: first!,
      sourceNetId,
    }));
  });
  if (pieces.length)
    draft = applyDraft(draft, [
      transactOn(requireCell(draft, childId), pieces),
    ]);

  // One Pin per leaving Net, beside the parts: outputs right, others left.
  const spots = partPositions(parent, parts);
  const box = boundsOf(spots) ?? { minX: 0, maxX: 0, minY: 0, maxY: 0 };
  const grid = parent.presentation.grid;
  const rows = { left: 0, right: 0 };
  for (const pin of pins) {
    // The parts brought the Net along; the Pin joins it.
    const inside = nets.find((net) => net.insideNetIds.includes(pin.netId));
    const net = inside && childNets(inside)[0];
    if (!net) continue;
    const output = pin.direction === "output";
    const row = output ? rows.right++ : rows.left++;
    const portId = freeInstanceId(requireCell(draft, childId), "pin");
    const port = {
      kind: "terminal" as const,
      instanceId: portId,
      pinName: "P",
    };
    const joins = pinJoins(requireCell(draft, childId), resolver, port, [
      net.id,
    ]);
    const portPlacement = {
      position: {
        x: snap(output ? box.maxX + 80 : box.minX - 80, grid),
        y: snap(box.minY + row * 40, grid),
      },
      rotation: output ? (180 as const) : (0 as const),
      mirror: "none" as const,
    };
    const portInstance = {
      id: portId,
      symbolId: "port",
      placement: portPlacement,
    };
    // A Pin put down on a part's pin would join it, so it stands further out.
    const lands = landsOn(
      endPoints(
        {
          ...requireCell(draft, childId),
          junctions: [],
          instances: [portInstance],
        },
        resolver,
      ),
      endPoints(requireCell(draft, childId), resolver),
    );
    const away = output ? grid : -grid;
    let out = 0;
    while (lands({ x: out, y: 0 })) out += away;
    portPlacement.position.x += out;
    draft = applyDraft(
      draft,
      planPlacedCellPin(
        draft,
        childId,
        createProjectSymbolResolver(draft, builtInSymbols),
        {
          instance: portInstance,
          terminalId: `terminal-${portId}`,
          name: pin.name,
          netId: joins.later.length ? joins.ownNetId : net.id,
          direction: pin.direction,
          connectionEdits: joins.connect,
        },
      ),
    );
    if (joins.later.length)
      draft = applyDraft(draft, [
        transactOn(
          requireCell(draft, childId),
          mergeInto(requireCell(draft, childId), port, joins.later),
        ),
      ]);
  }
  const child = structuredClone(requireCell(draft, childId));
  const symbol = unplacedCellSymbol(child);
  if (symbol) child.presentation.cellSymbol = symbol;

  // In the parent the parts and their inner wires go; wires that left them
  // stay, still on their Nets, which the new block's Pins join.
  const deletion = planCellSelectionDeletion(
    parent,
    resolver,
    {
      instanceIds: [...parts],
      routeIds: clipboard.routes.map((route) => route.id),
      junctionIds: clipboard.junctions.map((junction) => junction.id),
    },
    sequence + 1,
  );
  // Taking the parts out can leave a Net in pieces, some of them without the
  // name that joins the rest: each Pin brings all of its Net together again.
  const edits: ProjectStructureEdit[] = [
    { kind: "add_document", document: child },
  ];
  let work = applyDraft(project, edits);
  const step = (change: readonly SchematicEdit[]) => {
    const edit = transactOn(requireCell(work, parentId), change);
    work = applyDraft(work, [edit]);
    edits.push(edit);
    return requireCell(work, parentId);
  };
  const after = step(deletion.routing.edits);
  const reference = nextCellReference(parent);
  const instance = createHierarchyInstance(
    freeInstanceId(parent, reference),
    child,
    { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    reference,
  );
  // The block takes the parts' place: their centre, else a spot one of them
  // leaves, whichever is clear of the parts that stay.
  const block = { ...parent, junctions: [], instances: [instance] };
  const blockResolver = createProjectSymbolResolver(
    {
      ...draft,
      documents: draft.documents.map((cell) =>
        cell.id === childId ? child : cell,
      ),
    },
    builtInSymbols,
  );
  instance.placement!.position = clearOffset(
    partBoxes(block, blockResolver),
    partBoxes(parent, resolver, parts),
    [{ x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 }, ...spots],
    grid,
    endPoints(block, blockResolver),
    endPoints(after, resolver),
  );
  instance.netlist!.parameters = Object.fromEntries(
    passed.map((parameter) => [parameter.name, `{${parameter.name}}`]),
  );
  const connect: SchematicEdit[] = [];
  const merges: { pin?: PinEnd; netIds: readonly string[] }[] = [];
  for (const net of nets) {
    const netIds = outsidePieces(parent, after, parts, net.logicalId);
    if (!netIds.length) continue;
    const cellPin = pins.find((item) => net.insideNetIds.includes(item.netId));
    if (!cellPin) {
      merges.push({ netIds });
      continue;
    }
    const pin: PinEnd = {
      kind: "terminal",
      instanceId: instance.id,
      pinName: cellPin.name,
    };
    const joins = pinJoins(after, resolver, pin, netIds);
    connect.push(...joins.connect);
    merges.push({ pin, netIds: joins.later });
  }
  const placed = step([{ kind: "add_instance", instance }, ...connect]);
  const later = merges.flatMap(({ pin, netIds }) =>
    pin
      ? mergeInto(placed, pin, netIds)
      : netIds.slice(1).map((sourceNetId): SchematicEdit => ({
          kind: "merge_nets",
          targetNetId: netIds[0]!,
          sourceNetId,
        })),
  );
  if (later.length) step(later);
  return { instanceId: instance.id, moved: parts.size, edits };
}

type PinEnd = Extract<RouteEndpoint, { kind: "terminal" }>;

/**
 * How a new pin joins every one of these Nets: connected to a drawn end of
 * each, and `later`, once it is placed, merged with those that have none,
 * such as one only a bipolar's substrate is on.
 */
function pinJoins(
  document: SchematicDocument,
  resolver: SymbolResolver,
  pin: PinEnd,
  netIds: readonly string[],
): { connect: SchematicEdit[]; later: string[]; ownNetId: string } {
  const instances = new Map(document.instances.map((item) => [item.id, item]));
  const drawnEnd = (netId: string): RouteEndpoint | undefined => {
    const terminal = document.nets
      .find((net) => net.id === netId)
      ?.terminals.find((item) => {
        const { symbolId, symbolVariantId } = instances.get(item.instanceId)!;
        return resolver
          .resolve(symbolId, symbolVariantId)
          ?.definition.pins.some((drawn) => drawn.name === item.pinName);
      });
    const junction = document.junctions.find((item) => item.netId === netId);
    return terminal
      ? { kind: "terminal", ...terminal }
      : junction && { kind: "junction", junctionId: junction.id };
  };
  const ends = netIds.map((netId) => ({ netId, end: drawnEnd(netId) }));
  const connect = ends.flatMap(({ end }): SchematicEdit[] =>
    end ? [{ kind: "connect_endpoints", from: pin, to: end }] : [],
  );
  const ownNetId = `net-${pin.instanceId}-${pin.pinName}`;
  return {
    connect: connect.length
      ? connect
      : [
          {
            kind: "connect_endpoints",
            from: pin,
            to: pin,
            newNetId: ownNetId,
          },
        ],
    later: ends.flatMap(({ netId, end }) => (end ? [] : [netId])),
    ownNetId,
  };
}

/** Bring these Nets into the one the placed pin is on. */
function mergeInto(
  document: SchematicDocument,
  pin: PinEnd,
  netIds: readonly string[],
): SchematicEdit[] {
  const target = document.nets.find((net) =>
    net.terminals.some(
      (item) =>
        item.instanceId === pin.instanceId && item.pinName === pin.pinName,
    ),
  );
  return target
    ? netIds.map((sourceNetId) => ({
        kind: "merge_nets",
        targetNetId: target.id,
        sourceNetId,
      }))
    : [];
}

/**
 * The Nets a Logical Net of `parent` is in `after`, once `parts` are gone, one
 * for each piece that no name joins to another.
 */
function outsidePieces(
  parent: SchematicDocument,
  after: SchematicDocument,
  parts: ReadonlySet<string>,
  logicalId: string,
): string[] {
  const before = resolveDocumentLogicalNets(parent);
  const now = resolveDocumentLogicalNets(after);
  const onNet = (netId: string) =>
    before.byBaseNetId.get(netId)?.id === logicalId;
  const members = new Set(
    parent.nets.flatMap((net) =>
      onNet(net.id)
        ? net.terminals.map((item) => `${item.instanceId}\0${item.pinName}`)
        : [],
    ),
  );
  const junctions = new Set(
    parent.junctions.flatMap((item) => (onNet(item.netId) ? [item.id] : [])),
  );
  const pieces = new Map<string, string>();
  const add = (netId: string) => {
    const id = now.byBaseNetId.get(netId)?.id ?? netId;
    if (!pieces.has(id)) pieces.set(id, netId);
  };
  for (const net of after.nets)
    if (
      net.terminals.some(
        (item) =>
          !parts.has(item.instanceId) &&
          members.has(`${item.instanceId}\0${item.pinName}`),
      )
    )
      add(net.id);
  // A Rail nothing else stands on is still the Net its label names.
  for (const { id, netId } of after.junctions)
    if (junctions.has(id) && now.byBaseNetId.get(netId)?.name !== undefined)
      add(netId);
  return [...pieces.values()];
}

/** A child parameter's value at one instance: a literal or an expression. */
interface BoundValue {
  /** The literal, or the expression without its delimiters. */
  text: string;
  expression: boolean;
}

/** The value each child parameter takes at this instance, by lower name. */
function instanceParameterValues(
  child: SchematicDocument,
  instance: Instance,
): Map<string, BoundValue> {
  const overrides = instance.netlist?.parameters ?? {};
  const values = new Map<string, BoundValue>();
  for (const parameter of child.netlist!.formalParameters) {
    const key = Object.keys(overrides).find(
      (name) => name.toLowerCase() === parameter.name.toLowerCase(),
    );
    const value = (key ? overrides[key] : undefined) ?? parameter.defaultValue;
    if (value === undefined) continue;
    const text = String(value).trim();
    const body = parameterExpressionBody(text);
    values.set(
      parameter.name.toLowerCase(),
      body === undefined
        ? { text, expression: false }
        : { text: body, expression: true },
    );
  }
  return values;
}

/**
 * Write a child's parameter references in the parent's terms, keeping the
 * expression's own delimiters: a bare reference takes the value as it is,
 * and a reference inside a larger expression takes it in parentheses.
 */
function substituteParameters(
  value: string,
  values: ReadonlyMap<string, BoundValue>,
): string {
  const text = value.trim();
  const body = parameterExpressionBody(text);
  if (body === undefined) return value;
  const references = parameterReferences(body).filter((reference) =>
    values.has(reference.name.toLowerCase()),
  );
  if (!references.length) return value;
  const [open, close] = [text[0], text.at(-1)];
  const only = references[0]!;
  if (references.length === 1 && body === only.name) {
    const bound = values.get(only.name.toLowerCase())!;
    return bound.expression ? `${open}${bound.text}${close}` : bound.text;
  }
  let next = body;
  for (const reference of [...references].reverse())
    next = `${next.slice(0, reference.from)}(${values.get(reference.name.toLowerCase())!.text})${next.slice(reference.to)}`;
  return `${open}${next}${close}`;
}

function withParameterValues(
  instance: Instance,
  values: ReadonlyMap<string, BoundValue>,
): Instance {
  const parameters = instance.netlist?.parameters;
  if (!parameters || !values.size) return instance;
  return {
    ...instance,
    netlist: {
      ...instance.netlist!,
      parameters: Object.fromEntries(
        Object.entries(parameters).map(([key, value]) => [
          key,
          typeof value === "string"
            ? substituteParameters(value, values)
            : value,
        ]),
      ),
    },
  };
}

function orientationOperations(
  placement: Instance["placement"],
): PlacementOrientationOperation[] {
  if (!placement) return [];
  const operations: PlacementOrientationOperation[] = [];
  const turn = ((placement.rotation % 360) + 360) % 360;
  for (let remaining = turn; remaining > 0;) {
    const step = remaining >= 180 ? 180 : remaining >= 90 ? 90 : 45;
    operations.push({ kind: "rotate", deltaDegrees: step });
    remaining -= step;
  }
  if (placement.mirror === "horizontal" || placement.mirror === "both")
    operations.push({ kind: "reflect", direction: "left-right" });
  if (placement.mirror === "vertical" || placement.mirror === "both")
    operations.push({ kind: "reflect", direction: "top-bottom" });
  return operations;
}

/**
 * Replace an instance with its Cell's parts, drawn as the instance was:
 * turned and mirrored like it, centred on it. Each Net that reached one of
 * the Cell's Pins joins the parent Net that Pin was on. Parameter references
 * take the instance's values. The parts arrive connected but unrouted.
 */
export function planFlattenInstance(
  project: CircuitProject,
  use: CellUse,
  sequence: number,
): {
  childName: string;
  /** The parts as they are in the parent, to select after flattening. */
  instanceIds: string[];
  edits: ProjectStructureEdit[];
} {
  const { parent, instance, cell: child } = resolveCellUse(project, use);
  const instanceId = instance.id;
  const resolver = createProjectSymbolResolver(project, builtInSymbols);
  const deletion = planCellSelectionDeletion(
    parent,
    resolver,
    { instanceIds: [instanceId], routeIds: [], junctionIds: [] },
    sequence,
  );
  const composed = captureDocumentComposition(child);
  const pins = new Set(
    child.netlist!.terminals.flatMap(
      (terminal) => terminal.interfaceInstanceIds,
    ),
  );
  const parts = (composed?.instances ?? []).filter(
    (item) => !pins.has(item.id),
  );
  if (!composed || !parts.length)
    return {
      childName: child.name,
      instanceIds: [],
      edits: [transactOn(parent, deletion.routing.edits)],
    };
  const kept = new Set(parts.map((item) => item.id));
  const values = instanceParameterValues(child, instance);
  const pinNets = new Set(
    (child.netlist?.terminals ?? []).map((pin) => pin.netId),
  );
  // The child's labels join Nets its wires do not, and the wires stay
  // behind: each set of Nets joined by a name becomes one Net, a Pin's Net
  // where the set has one, so the parts keep every connection they had.
  const joinedTo = new Map<string, string>();
  for (const named of deriveProjectNetNameProjection(project)
    .byDocumentId.get(child.id)
    ?.values() ?? []) {
    const representative =
      named.baseNetIds.find((id) => pinNets.has(id)) ?? named.baseNetIds[0];
    if (representative)
      for (const id of named.baseNetIds) joinedTo.set(id, representative);
  }
  const netOf = (id: string) => joinedTo.get(id) ?? id;
  const nets = composed.nets
    .filter((net) => netOf(net.id) === net.id)
    .map((net) => ({
      ...net,
      terminals: composed.nets
        .filter((other) => netOf(other.id) === net.id)
        .flatMap((other) =>
          other.terminals.filter((item) => kept.has(item.instanceId)),
        ),
    }))
    .filter((net) => net.terminals.length > 0);
  // Inner Nets keep their source names, prefixed with the instance's
  // reference where the parent already has the name; Pin Nets join the
  // parent's own Nets and take their names.
  const keptNets = new Set(nets.map((net) => net.id));
  const taken = new Set(
    [
      ...[
        ...(
          deriveProjectNetNameProjection(project).byDocumentId.get(parent.id) ??
          new Map()
        ).values(),
      ].map((item) => item.preferredSpelling),
      ...parent.connectivityEvidence.map((evidence) =>
        evidence.kind === "net-name-hint" ? evidence.sourceName : undefined,
      ),
    ].flatMap((name) => (name ? [name.toLowerCase()] : [])),
  );
  const prefix = instance.reference ?? instance.id;
  // One new spelling per child name, so every label of a Net keeps one name.
  const renamed = new Map<string, string>();
  const parentName = (sourceName: string) => {
    const known = renamed.get(sourceName.toLowerCase());
    if (known) return known;
    const base = taken.has(sourceName.toLowerCase())
      ? `${prefix}_${sourceName}`
      : sourceName;
    const name = freeName(base, (text) => taken.has(text.toLowerCase()));
    taken.add(name.toLowerCase());
    renamed.set(sourceName.toLowerCase(), name);
    return name;
  };
  // A Net that reaches a Pin takes the parent's name; any other keeps its
  // label, renamed where the parent has the name. A global name, such as a
  // supply's, means the same Net in the parent and keeps its spelling.
  const carriesName = (netId: string, scope: "local" | "global") =>
    keptNets.has(netOf(netId)) &&
    (scope === "global" || !pinNets.has(netOf(netId)));
  const claims = child.connectivityEvidence.flatMap((evidence) =>
    evidence.kind === "name-claim" &&
    carriesName(evidence.netId, evidence.scope)
      ? [
          {
            ...evidence,
            netId: netOf(evidence.netId),
            name:
              evidence.scope === "global"
                ? evidence.name
                : parentName(evidence.name),
          },
        ]
      : [],
  );
  const hints = child.connectivityEvidence.flatMap((evidence) =>
    evidence.kind === "net-name-hint" && carriesName(evidence.netId, "local")
      ? [
          {
            ...evidence,
            netId: netOf(evidence.netId),
            sourceName: parentName(evidence.sourceName),
          },
        ]
      : [],
  );
  // A label comes with its claim. Its wire stays behind, so one that hung on
  // a wire or junction stays where it was drawn.
  const labelIds = new Set(
    claims.flatMap((claim) =>
      claim.owner.kind === "net-label"
        ? [claim.owner.annotationId]
        : claim.owner.kind === "power-marker"
          ? [claim.owner.objectId]
          : [],
    ),
  );
  const annotations = composed.annotations.flatMap((annotation) => {
    if (
      annotation.anchor.kind === "object" &&
      kept.has(annotation.anchor.objectId)
    )
      return [annotation];
    if (!labelIds.has(annotation.id)) return [];
    const netId = annotation.netId && netOf(annotation.netId);
    return [
      {
        ...annotation,
        ...(netId ? { netId } : {}),
        ...(annotation.binding?.kind === "net-name"
          ? {
              binding: {
                ...annotation.binding,
                netId: netOf(annotation.binding.netId),
              },
            }
          : {}),
        anchor: {
          kind: "free" as const,
          position: resolveVisualAnchor(child, resolver, annotation.anchor)
            .position,
        },
      },
    ];
  });
  // Couplings between the child's inductors come too, with its values.
  const couplings = (composed.inductorCouplings ?? [])
    .filter((coupling) =>
      coupling.members.every((member) => kept.has(member.instanceId)),
    )
    .map((coupling) => ({
      ...coupling,
      k: substituteParameters(coupling.k, values),
    }));
  const { inductorCouplings: _couplings, ...rest } = composed;
  const clipboard: SchematicClipboard = {
    ...rest,
    ...(couplings.length ? { inductorCouplings: couplings } : {}),
    instances: parts.map((item) => withParameterValues(item, values)),
    cellTerminals: [],
    formalParameters: [],
    nets,
    routes: [],
    junctions: [],
    noConnects: [],
    connectivityEvidence: [...claims, ...hints],
    layoutGroups: [],
    constraints: [],
    annotations,
  };
  const oriented = orientClipboard(
    clipboard,
    orientationOperations(instance.placement),
  );
  const anchor = clipboardPlacementAnchor(oriented) ?? { x: 0, y: 0 };
  const at = instance.placement?.position ?? anchor;
  // A Cell's drawing is larger than its block: where the block was it may
  // cover the parent's other parts, and then it goes beside them.
  const offset = clearOffset(
    partBoxes({ ...parent, instances: oriented.instances }, resolver),
    partBoxes(parent, resolver, new Set([instanceId])),
    [{ x: at.x - anchor.x, y: at.y - anchor.y }],
    parent.presentation.grid,
  );
  const paste = proposePaste(
    parent,
    oriented,
    offset,
    sequence + 1,
    project,
    resolver,
  );
  if (paste.errors.length) throw new Error(paste.errors.join("; "));
  const joins: SchematicEdit[] = child.netlist!.terminals.flatMap((pin) => {
    const inner: Terminal | undefined = nets.find(
      (net) => net.id === netOf(pin.netId),
    )?.terminals[0];
    const outer = parent.nets
      .find((net) =>
        net.terminals.some(
          (item) =>
            item.instanceId === instanceId &&
            item.pinName.toLowerCase() === pin.name.toLowerCase(),
        ),
      )
      ?.terminals.find((item) => item.instanceId !== instanceId);
    return inner && outer
      ? [
          {
            kind: "connect_endpoints" as const,
            from: {
              kind: "terminal" as const,
              instanceId:
                paste.idRemap.instances[inner.instanceId] ?? inner.instanceId,
              pinName: inner.pinName,
            },
            to: { kind: "terminal" as const, ...outer },
          },
        ]
      : [];
  });
  return {
    childName: child.name,
    instanceIds: paste.instanceIds,
    edits: [
      transactOn(parent, [...deletion.routing.edits, ...paste.edits, ...joins]),
    ],
  };
}
