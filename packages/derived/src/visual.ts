import { registerDocumentCache } from "./document-caches.js";
import {
  createAnnotationNameClaimReader,
  flattenRichText,
  isFrozenSnapshot,
  isSinglePinMarkerSymbol,
  readDocumentChangeJournal,
  routeEnd,
  transformPoint,
} from "@icm/model";
import type { Point, Rect, RouteEndpoint, SchematicDocument } from "@icm/model";
import {
  InMemorySymbolResolver,
  adaptiveSignalFlowBounds,
  drawnAdaptiveBodyParts,
  resolveAdaptiveSignalFlowBlockLayout,
  relocatedPin,
  resolveInstanceSymbol,
  resolveSignalFlowPinAt,
  stableResolverSource,
  withShownSupplies,
  variantHidesPin,
  variantPinAt,
} from "@icm/symbols";
import { resolvedSymbolContext } from "./document-derived-context.js";
import { closedSymbolPathBounds } from "./drawing-scene.js";
import type {
  ResolvedSymbol,
  SignalFlowLayoutParameters,
  SymbolPrimitive,
  SymbolResolver,
} from "@icm/symbols";

import {
  endpointKey,
  resolveEndpointConnection,
  resolveEndpointOutwardDirection,
  resolveEndpointPoint,
  type EndpointConnection,
} from "./endpoint.js";
import {
  resolveDocumentRoutingGeometry,
  type ResolvedDocumentRoutingGeometry,
} from "./resolved-route-geometry.js";
import {
  objectStyleProfile,
  resolveDocumentStyleProfile,
  type SchematicStyleProfile,
} from "./style-profile.js";
import { resolvePinNamePresentations } from "./pin-name-presentation.js";
import {
  contactRequiresJunctionDot,
  deriveDocumentContactEvidence,
  type DocumentContactEvidence,
} from "./contact.js";
import {
  isSchematicAnnotationVisible,
  resolveAnnotationPresentation,
} from "./annotation-presentation.js";
import { resolveAnnotationText } from "./annotation-text.js";
import { resolveDrawingScene } from "./drawing-scene.js";
import { drawingOcclusionFindings } from "./drawing-occlusion.js";
import { drawnDraftingTextInkBounds } from "./drafting-geometry.js";
import { sameNetRouteOverlaps } from "./route-overlap.js";
import { pointOnSegment } from "./segment-geometry.js";
import {
  buildTerminalBaseNetMap,
  memberNetIds,
  terminalPinKey,
  visibleDocumentAnnotations,
} from "./document-read-helpers.js";
import {
  resolveCommittedDocumentLogicalNets,
  type ResolvedDocumentLogicalNets,
} from "./logical-net.js";
import {
  buildBoundsSpatialIndex,
  buildDocumentSpatialIndex,
  segmentBounds,
  type BoundsSpatialIndex,
  type DocumentSpatialIndex,
} from "./spatial-index.js";

export interface VisualDiagnostic {
  code: string;
  severity: "error" | "warning" | "info";
  category: "structural" | "observation";
  confidence: "high" | "medium" | "low";
  gateEligible: boolean;
  message: string;
  objectIds: readonly string[];
  bounds?: Rect;
  point?: Point;
  parameters?: Readonly<Record<string, string | number | boolean>>;
}

export interface VisualDiagnosticOptions {
  minimumSegmentLength?: number;
  pageBounds?: Rect;
  /** Revision-scoped routing read model supplied by a shared caller. */
  routingGeometry?: ResolvedDocumentRoutingGeometry;
  /** Contact evidence paired with `routingGeometry`; never persisted. */
  contactEvidence?: DocumentContactEvidence;
  /** Revision-scoped broad-phase geometry supplied by a shared caller. */
  spatialIndex?: DocumentSpatialIndex;
  /** Logical-Net resolution paired with this immutable Document revision. */
  logicalNetResolution?: ResolvedDocumentLogicalNets;
  /** Resolved terminal/junction geometry shared with routing and contact. */
  endpointConnections?: ReadonlyMap<string, EndpointConnection>;
  /** @internal Exact-output comparison hook retained for optimization parity. */
  candidateSearch?: "indexed" | "legacy";
}

interface CachedVisualDiagnostics {
  revision: number;
  resolver: SymbolResolver;
  resolverKey: object | undefined;
  symbols: string | undefined;
  hasOcclusion: boolean;
  diagnostics: readonly VisualDiagnostic[];
}

/** Derived-only default diagnostic cache, invalidated by revision/resolver. */
const visualDiagnosticCache = registerDocumentCache(
  new WeakMap<SchematicDocument, CachedVisualDiagnostics>(),
);

function rectanglesOverlap(left: Rect, right: Rect): boolean {
  return (
    left.x < right.x + right.width &&
    left.x + left.width > right.x &&
    left.y < right.y + right.height &&
    left.y + left.height > right.y
  );
}

function enclosingBounds(input: readonly Rect[]): Rect | undefined {
  if (input.length === 0) return undefined;
  const x = Math.min(...input.map((item) => item.x));
  const y = Math.min(...input.map((item) => item.y));
  const right = Math.max(...input.map((item) => item.x + item.width));
  const bottom = Math.max(...input.map((item) => item.y + item.height));
  return { x, y, width: right - x, height: bottom - y };
}

function orderedOverlap<T extends { id: string }>(
  items: readonly T[],
  rank: (id: string) => number,
): T[] {
  return [...items].sort((left, right) => rank(left.id) - rank(right.id));
}

function frontBackDescription(names: readonly string[]): string {
  const rear = names[0];
  const front = names.at(-1);
  return names.length === 2
    ? `${front} is in front of ${rear}`
    : `${front} is foremost and ${rear} is rearmost`;
}

function overlappingClusters<T extends { id: string; bounds: Rect }>(
  items: readonly T[],
  overlaps: (left: T, right: T) => boolean = (left, right) =>
    rectanglesOverlap(left.bounds, right.bounds),
): T[][] {
  const parents = items.map((_, index) => index);
  const find = (index: number): number => {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]!]!;
      index = parents[index]!;
    }
    return index;
  };
  const join = (left: number, right: number): void => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parents[rightRoot] = leftRoot;
  };
  const byLeftEdge = items
    .map((_, index) => index)
    .sort(
      (left, right) =>
        items[left]!.bounds.x - items[right]!.bounds.x || left - right,
    );
  for (let leftOrder = 0; leftOrder < byLeftEdge.length; leftOrder += 1) {
    const left = byLeftEdge[leftOrder]!;
    const leftItem = items[left]!;
    const leftRight = leftItem.bounds.x + leftItem.bounds.width;
    for (
      let rightOrder = leftOrder + 1;
      rightOrder < byLeftEdge.length;
      rightOrder += 1
    ) {
      const right = byLeftEdge[rightOrder]!;
      const rightItem = items[right]!;
      if (rightItem.bounds.x >= leftRight) break;
      if (!rectanglesOverlap(leftItem.bounds, rightItem.bounds)) continue;
      if (overlaps(leftItem, rightItem)) join(left, right);
    }
  }
  const groups = new Map<number, T[]>();
  items.forEach((item, index) => {
    const root = find(index);
    groups.set(root, [...(groups.get(root) ?? []), item]);
  });
  return [...groups.values()].filter((group) => group.length > 1);
}

function samePoint(left: Point, right: Point): boolean {
  return left.x === right.x && left.y === right.y;
}

function singlePinMarkerPinName(symbolId: string): string | undefined {
  if (symbolId === "ground") return "0";
  if (symbolId === "vdd" || isSinglePinMarkerSymbol(symbolId)) return "P";
  return undefined;
}

function terminalSharesNet(
  document: SchematicDocument,
  left: { instanceId: string; pinName: string },
  right: { instanceId: string; pinName: string },
  terminalNetIds?: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (terminalNetIds) {
    const leftNets = terminalNetIds.get(
      terminalPinKey(left.instanceId, left.pinName),
    );
    const rightNets = terminalNetIds.get(
      terminalPinKey(right.instanceId, right.pinName),
    );
    if (!leftNets || !rightNets) return false;
    for (const netId of leftNets) {
      if (rightNets.has(netId)) return true;
    }
    return false;
  }
  return document.nets.some(
    (net) =>
      net.terminals.some(
        (terminal) =>
          terminal.instanceId === left.instanceId &&
          terminal.pinName === left.pinName,
      ) &&
      net.terminals.some(
        (terminal) =>
          terminal.instanceId === right.instanceId &&
          terminal.pinName === right.pinName,
      ),
  );
}

/**
 * A single-pin marker touching one visible pin on its own Net is an intentional
 * terminal contact, not a symbol collision. This remains deliberately narrow:
 * ordinary same-Net symbol overlap is still reported.
 */
function isExactSinglePinMarkerContact(
  document: SchematicDocument,
  resolver: SymbolResolver,
  leftId: string,
  rightId: string,
  instancesById?: ReadonlyMap<string, SchematicDocument["instances"][number]>,
  terminalNetIds?: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const left = instancesById
    ? instancesById.get(leftId)
    : document.instances.find((item) => item.id === leftId);
  const right = instancesById
    ? instancesById.get(rightId)
    : document.instances.find((item) => item.id === rightId);
  if (!left?.placement || !right?.placement) return false;
  const markerInstance = singlePinMarkerPinName(left.symbolId) ? left : right;
  const otherInstance = markerInstance === left ? right : left;
  const markerPin = singlePinMarkerPinName(markerInstance.symbolId);
  const markerPlacement = markerInstance.placement;
  const otherPlacement = otherInstance.placement;
  if (
    !markerPin ||
    singlePinMarkerPinName(otherInstance.symbolId) ||
    !markerPlacement ||
    !otherPlacement
  ) {
    return false;
  }
  const otherSymbol = resolver.resolve(
    otherInstance.symbolId,
    otherInstance.symbolVariantId,
  );
  if (!otherSymbol) return false;
  const markerEndpoint = {
    kind: "terminal" as const,
    instanceId: markerInstance.id,
    pinName: markerPin,
  };
  const markerPoint = resolveEndpointPoint(document, resolver, markerEndpoint);
  if (!markerPoint) return false;
  return otherSymbol.definition.pins.some((pin) => {
    const isAuxiliaryPin = Boolean(
      otherSymbol.variant?.auxiliaryPins?.some((aux) => aux.name === pin.name),
    );
    if (
      (variantHidesPin(otherSymbol.variant, pin.name) && !isAuxiliaryPin) ||
      pin.presentation.visibility === "implicit"
    ) {
      return false;
    }
    const otherEndpoint = {
      kind: "terminal" as const,
      instanceId: otherInstance.id,
      pinName: pin.name,
    };
    const connection = resolveEndpointConnection(
      document,
      resolver,
      otherEndpoint,
    );
    return (
      connection !== null &&
      (samePoint(markerPoint, connection.contactPoint) ||
        (isAuxiliaryPin && samePoint(markerPoint, connection.gridLanding))) &&
      terminalSharesNet(document, markerEndpoint, otherEndpoint, terminalNetIds)
    );
  });
}

function primitivePoints(primitive: SymbolPrimitive): Point[] | null {
  switch (primitive.kind) {
    case "line":
      return [primitive.from, primitive.to];
    case "polyline":
    case "polygon":
      return [...primitive.points];
    case "circle":
      return [
        {
          x: primitive.center.x - primitive.radius,
          y: primitive.center.y - primitive.radius,
        },
        {
          x: primitive.center.x + primitive.radius,
          y: primitive.center.y + primitive.radius,
        },
      ];
    case "path":
    case "rectangle": {
      const bounds =
        primitive.kind === "path"
          ? (primitive.bounds ?? closedSymbolPathBounds(primitive))
          : primitive.bounds;
      return bounds
        ? [
            { x: bounds.x, y: bounds.y },
            { x: bounds.x + bounds.width, y: bounds.y + bounds.height },
          ]
        : null;
    }
  }
}

/**
 * Tight bounds of the symbol geometry actually drawn on the canvas.
 *
 * This deliberately excludes interaction tolerance. Use it for visual
 * relationships such as label clearance; callers that need a forgiving hit or
 * diagnostic envelope must use `visibleSymbolLocalBounds` below.
 */
export function visibleSymbolInkBounds(
  resolved: ResolvedSymbol,
  signalFlowParameters?: SignalFlowLayoutParameters,
): Rect {
  const adaptive = resolveAdaptiveSignalFlowBlockLayout(
    resolved.definition,
    signalFlowParameters,
  );
  // Supply leads a variant draws reach past the grown body (#1941).
  if (adaptive) {
    const bounds = adaptiveSignalFlowBounds(
      resolved.definition,
      adaptive,
      resolved.variant?.hiddenPrimitiveParts,
    );
    const { extraBodies } = drawnAdaptiveBodyParts(
      resolved.definition,
      resolved.variant?.hiddenPrimitiveParts,
      resolved.variant?.additionalPrimitives,
    );
    if (!extraBodies.length) return bounds;
    const points = extraBodies.flatMap(
      (primitive) => primitivePoints(primitive) ?? [],
    );
    const x = Math.min(bounds.x, ...points.map((point) => point.x));
    const y = Math.min(bounds.y, ...points.map((point) => point.y));
    const right = Math.max(
      bounds.x + bounds.width,
      ...points.map((point) => point.x),
    );
    const bottom = Math.max(
      bounds.y + bounds.height,
      ...points.map((point) => point.y),
    );
    return { x, y, width: right - x, height: bottom - y };
  }
  const hiddenParts = new Set(resolved.variant?.hiddenPrimitiveParts ?? []);
  const primitives = [
    ...resolved.definition.primitives,
    ...(resolved.variant?.additionalPrimitives ?? []),
  ].filter((primitive) => !primitive.part || !hiddenParts.has(primitive.part));
  const primitivePointSets = primitives.map(primitivePoints);
  if (primitivePointSets.some((points) => points === null)) {
    // A shown supply's stub may stand past the viewBox (#1941).
    return withShownSupplies(resolved.definition.viewBox, resolved);
  }
  const points = [
    ...primitivePointSets.flatMap((entry) => entry ?? []),
    ...resolved.definition.pins
      .filter((pin) => !variantHidesPin(resolved.variant, pin.name))
      .map((pin) => variantPinAt(resolved.variant, pin)),
  ];
  if (points.length === 0) return resolved.definition.viewBox;
  const x = Math.min(...points.map((point) => point.x));
  const y = Math.min(...points.map((point) => point.y));
  const right = Math.max(...points.map((point) => point.x));
  const bottom = Math.max(...points.map((point) => point.y));
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * Forgiving envelope used for pointer interaction and visual diagnostics.
 * It must not be used to position visible text: doing so turns its padding
 * into an unintended extra label gap when the result is snapped to the grid.
 */
export function visibleSymbolLocalBounds(
  resolved: ResolvedSymbol,
  signalFlowParameters?: SignalFlowLayoutParameters,
): Rect {
  const ink = visibleSymbolInkBounds(resolved, signalFlowParameters);
  const padding = 1;
  return {
    x: ink.x - padding,
    y: ink.y - padding,
    width: ink.width + padding * 2,
    height: ink.height + padding * 2,
  };
}

/**
 * The envelope symbol overlap compares, ending at the part's visible pins.
 * A lead runs on from its pin into a wire or into another part's lead, so
 * the padding past a pin is no part's drawing: a supply T or a coil whose
 * pin lands on a transistor's source meets it there and nowhere else, and
 * was reported as drawn over it (#1418). Every visible pin sits on the edge
 * its lead points out of, so this trims the padding, or the viewBox margin
 * a coil without declared bounds reaches past its pins, never ink.
 */
function symbolOverlapLocalBounds(
  resolved: ResolvedSymbol,
  signalFlowParameters?: SignalFlowLayoutParameters,
): Rect {
  const box = visibleSymbolLocalBounds(resolved, signalFlowParameters);
  // The outermost pin each way, should a side carry several.
  let north = Infinity;
  let south = -Infinity;
  let west = Infinity;
  let east = -Infinity;
  for (const pin of resolved.definition.pins) {
    if (
      variantHidesPin(resolved.variant, pin.name) ||
      pin.presentation.visibility === "implicit"
    )
      continue;
    const moved = relocatedPin(resolved.variant, pin.name);
    const at =
      moved?.at ??
      resolveSignalFlowPinAt(resolved.definition, pin, signalFlowParameters);
    const direction = moved?.direction ?? pin.direction;
    if (direction === "north") north = Math.min(north, at.y);
    else if (direction === "south") south = Math.max(south, at.y);
    else if (direction === "west") west = Math.min(west, at.x);
    else east = Math.max(east, at.x);
  }
  const top = north > box.y && north < box.y + box.height ? north : box.y;
  const bottom =
    south > top && south < box.y + box.height ? south : box.y + box.height;
  const left = west > box.x && west < box.x + box.width ? west : box.x;
  const right =
    east > left && east < box.x + box.width ? east : box.x + box.width;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function visibleInstanceBounds(
  document: SchematicDocument,
  resolver: SymbolResolver,
): Array<{ id: string; bounds: Rect }> {
  return placedInstanceBounds(document, resolver, visibleSymbolLocalBounds);
}

/** Each placed part's local box, `localBounds`, turned onto the page. */
function placedInstanceBounds(
  document: SchematicDocument,
  resolver: SymbolResolver,
  localBounds: (
    resolved: ResolvedSymbol,
    signalFlowParameters?: SignalFlowLayoutParameters,
  ) => Rect,
): Array<{ id: string; bounds: Rect }> {
  return document.instances.flatMap((instance) => {
    if (!instance.placement) return [];
    const resolved = resolveInstanceSymbol(resolver, instance);
    if (!resolved) return [];
    const box = localBounds(resolved, instance.signalFlowParameters);
    const corners = [
      { x: box.x, y: box.y },
      { x: box.x + box.width, y: box.y },
      { x: box.x, y: box.y + box.height },
      { x: box.x + box.width, y: box.y + box.height },
    ].map((point) =>
      transformPoint(point, instance.placement!.position, instance.placement!),
    );
    const xs = corners.map((point) => point.x);
    const ys = corners.map((point) => point.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return [
      {
        id: instance.id,
        bounds: {
          x,
          y,
          width: Math.max(...xs) - x,
          height: Math.max(...ys) - y,
        },
      },
    ];
  });
}

interface VisualObjectLookup {
  readonly instancesById: ReadonlyMap<
    string,
    SchematicDocument["instances"][number]
  >;
  readonly annotationsById: ReadonlyMap<
    string,
    SchematicDocument["annotations"][number]
  >;
  readonly junctionsById: ReadonlyMap<
    string,
    SchematicDocument["junctions"][number]
  >;
  readonly terminalNameByInstanceId: ReadonlyMap<string, string>;
}

function buildTerminalNameByInstanceId(
  document: SchematicDocument,
): Map<string, string> {
  const byInstanceId = new Map<string, string>();
  for (const terminal of document.netlist?.terminals ?? []) {
    for (const id of terminal.interfaceInstanceIds) {
      if (!byInstanceId.has(id)) byInstanceId.set(id, terminal.name);
    }
  }
  return byInstanceId;
}

function partNameFromLookup(
  lookup: Pick<
    VisualObjectLookup,
    "instancesById" | "terminalNameByInstanceId"
  >,
  instanceId: string,
): string {
  const instance = lookup.instancesById.get(instanceId);
  return (
    instance?.reference ??
    lookup.terminalNameByInstanceId.get(instanceId) ??
    instance?.symbolId ??
    instanceId
  );
}

function objectAnchor(
  document: SchematicDocument,
  objectId: string,
  lookup?: VisualObjectLookup,
): Point | null {
  const instance = lookup
    ? lookup.instancesById.get(objectId)
    : document.instances.find((item) => item.id === objectId);
  if (instance?.placement) return instance.placement.position;
  const annotation = lookup
    ? lookup.annotationsById.get(objectId)
    : document.annotations.find((item) => item.id === objectId);
  if (annotation) {
    return annotation.anchor.kind === "free"
      ? annotation.anchor.position
      : annotation.anchor.fallbackPosition;
  }
  const junction = lookup
    ? lookup.junctionsById.get(objectId)
    : document.junctions.find((item) => item.id === objectId);
  return junction?.position ?? null;
}

function constraintViolation(
  document: SchematicDocument,
  constraint: SchematicDocument["constraints"][number],
  boundsById: ReadonlyMap<string, Rect>,
  lookup?: VisualObjectLookup,
): boolean {
  const anchors = constraint.objectIds.map((id) =>
    objectAnchor(document, id, lookup),
  );
  if (anchors.some((point) => point === null)) return true;
  const points = anchors as Point[];
  switch (constraint.kind) {
    case "align-x":
      return points.some((point) => point.x !== points[0]!.x);
    case "align-y":
      return points.some((point) => point.y !== points[0]!.y);
    case "equal-spacing": {
      const xRange =
        Math.max(...points.map((point) => point.x)) -
        Math.min(...points.map((point) => point.x));
      const yRange =
        Math.max(...points.map((point) => point.y)) -
        Math.min(...points.map((point) => point.y));
      const coordinates = points
        .map((point) => (xRange >= yRange ? point.x : point.y))
        .sort((left, right) => left - right);
      if (coordinates.length < 3) return false;
      const spacing = coordinates[1]! - coordinates[0]!;
      return coordinates
        .slice(2)
        .some((value, index) => value - coordinates[index + 1]! !== spacing);
    }
    case "symmetric": {
      if (points.length % 2 !== 0) return true;
      const axisSum = points[0]!.x + points[1]!.x;
      for (let index = 0; index < points.length; index += 2) {
        if (
          points[index]!.y !== points[index + 1]!.y ||
          points[index]!.x + points[index + 1]!.x !== axisSum
        ) {
          return true;
        }
      }
      return false;
    }
    case "keep-clear":
      return constraint.objectIds.some((leftId, leftIndex) =>
        constraint.objectIds.slice(leftIndex + 1).some((rightId) => {
          const left = boundsById.get(leftId);
          const right = boundsById.get(rightId);
          return left && right ? rectanglesOverlap(left, right) : false;
        }),
      );
  }
}

/**
 * Read-only routing-quality metrics. These report wire-through-symbol,
 * same-Net route overlap, and terminal departure direction. Severity is
 * `info` for departure (evidence) and `warning` for overlap and
 * wire-through-symbol (likely readability defects). They never move objects
 * and never claim good/bad — detour ratio is reported as evidence only.
 */
function pushRoutingQualityMetrics(
  diagnostics: VisualDiagnostic[],
  document: SchematicDocument,
  resolver: SymbolResolver,
  boundsById: Map<string, Rect>,
  routingGeometry: ResolvedDocumentRoutingGeometry,
  contactEvidence: DocumentContactEvidence,
  instanceBoundsIndex: BoundsSpatialIndex<{ id: string; bounds: Rect }>,
  spatialIndex: DocumentSpatialIndex,
  candidateSearch: "indexed" | "legacy",
  lookup: VisualObjectLookup,
  endpointConnections?: ReadonlyMap<string, EndpointConnection>,
): void {
  const drawnRoutes = document.routes.flatMap((route) => {
    const geometry = routingGeometry.routes.get(route.id);
    return geometry ? [{ route, geometry }] : [];
  });
  // 1. Wire-through-symbol: a Route segment passes through an instance
  //    silhouette that is not one of its terminal endpoints.
  const backAcrossOwnPart = new Set<string>();
  for (const {
    route,
    geometry: { centerline },
  } of drawnRoutes) {
    const contactTerminalInstances = (endpoint: RouteEndpoint) =>
      new Set(
        (
          contactEvidence.byEndpointKey.get(endpointKey(endpoint))
            ?.endpoints ?? [endpoint]
        )
          .filter(
            (
              candidate,
            ): candidate is Extract<typeof candidate, { kind: "terminal" }> =>
              candidate.kind === "terminal",
          )
          .map((candidate) => candidate.instanceId),
      );
    const fromTerminalInstances = contactTerminalInstances(route.start);
    const toTerminalInstances = contactTerminalInstances(routeEnd(route));
    for (let index = 1; index < centerline.length; index += 1) {
      const from = centerline[index - 1]!;
      const to = centerline[index]!;
      const candidateBounds =
        candidateSearch === "indexed"
          ? instanceBoundsIndex.queryBounds(segmentBounds(from, to))
          : [...boundsById].map(([id, bounds]) => ({ id, bounds }));
      for (const { id: instanceId, bounds: box } of candidateBounds) {
        const inner = insetRect(box, WIRE_THROUGH_INSET);
        // A wire leaving the part's own pin is judged too: back across the
        // body is still through it (#1301). Only a pin inside the body, such
        // as a bulk at a transistor's centre, must start within it.
        const ownPin =
          index === 1 && fromTerminalInstances.has(instanceId)
            ? from
            : index === centerline.length - 1 &&
                toTerminalInstances.has(instanceId)
              ? to
              : undefined;
        if (ownPin && pointInsideRect(ownPin, inner)) continue;
        if (segmentIntersectsRect(from, to, inner)) {
          // Back across the part a wire starts from is information: drawn
          // drawings often run a bias line from one gate through its own
          // transistor to the next (850 in the Gallery of 2026-10-04).
          if (ownPin)
            backAcrossOwnPart.add(`${route.id}@${ownPin.x},${ownPin.y}`);
          diagnostics.push({
            code: "VISUAL_WIRE_THROUGH_SYMBOL",
            severity: ownPin ? "info" : "warning",
            category: "observation",
            confidence: "low",
            gateEligible: false,
            message: ownPin
              ? `Route ${route.id} runs back across its own part ${partNameFromLookup(lookup, instanceId)}`
              : `Route ${route.id} passes through instance ${instanceId}`,
            objectIds: [route.id, instanceId],
            bounds: box,
            parameters: { segmentIndex: index - 1 },
          });
        }
      }
    }
  }

  // 2. Same-Net route overlap: two Routes on the same Net share a collinear
  //    overlapping segment (not just a shared endpoint).
  const overlappingRouteIdsByNet = sameNetRouteOverlaps(
    drawnRoutes,
    candidateSearch === "indexed" ? spatialIndex.routeSegments : undefined,
  );
  for (const [netId, routeIds] of overlappingRouteIdsByNet) {
    const objectIds = [...routeIds].sort((left, right) =>
      left.localeCompare(right, "en"),
    );
    diagnostics.push({
      code: "VISUAL_ROUTE_OVERLAP",
      severity: "warning",
      category: "observation",
      confidence: "medium",
      gateEligible: false,
      message: `${objectIds.length} Routes share collinear geometry on Net ${netId}`,
      objectIds,
      parameters: { netId, routeCount: objectIds.length },
    });
  }

  // 3. Terminal departure: a wire should leave a pin along the pin's outward
  //    direction, at either end of its Route. Reported as evidence where it
  //    does not read as drafting: backward, against the pin's direction, or
  //    out of the side of a one-pin symbol (a port, supply or ground) no
  //    other wire meets there.
  //    A bend at the end of a part's lead, or a trunk running past the pin it
  //    taps, is ordinary drafting: 1,300 of the Gallery's 1,860 findings on
  //    2026-10-04 were such.
  const routeEndsAt = new Map<string, number>();
  for (const {
    geometry: { centerline },
  } of drawnRoutes) {
    for (const point of [centerline[0], centerline.at(-1)]) {
      if (!point) continue;
      const key = `${point.x},${point.y}`;
      routeEndsAt.set(key, (routeEndsAt.get(key) ?? 0) + 1);
    }
  }
  for (const {
    route,
    geometry: { centerline },
  } of drawnRoutes) {
    if (centerline.length < 2) continue;
    for (const [endpoint, at, next] of [
      [route.start, centerline[0]!, centerline[1]!],
      [routeEnd(route), centerline.at(-1)!, centerline.at(-2)!],
    ] as const) {
      if (endpoint.kind !== "terminal") continue;
      const outward =
        endpointConnections?.get(endpointKey(endpoint))?.outward ??
        resolveEndpointOutwardDirection(document, resolver, endpoint);
      if (!outward) continue;
      const departure = {
        x: Math.sign(next.x - at.x),
        y: Math.sign(next.y - at.y),
      };
      const leaves = (sense: 1 | -1) =>
        (outward.x !== 0 && departure.x === sense * outward.x) ||
        (outward.y !== 0 && departure.y === sense * outward.y);
      if (leaves(1)) continue;
      const backward = leaves(-1);
      // Back across the part itself is already named above.
      if (backward && backAcrossOwnPart.has(`${route.id}@${at.x},${at.y}`))
        continue;
      if (!backward) {
        const instance = lookup.instancesById.get(endpoint.instanceId);
        const pins = instance
          ? resolver.resolve(instance.symbolId, instance.symbolVariantId)
              ?.definition.pins.length
          : undefined;
        if (pins !== 1 || routeEndsAt.get(`${at.x},${at.y}`) !== 1) continue;
      }
      const ownerName = partNameFromLookup(lookup, endpoint.instanceId);
      diagnostics.push({
        code: "VISUAL_TERMINAL_DEPARTURE",
        severity: "info",
        category: "observation",
        confidence: "low",
        gateEligible: false,
        message: backward
          ? `Route ${route.id} leaves ${ownerName}.${endpoint.pinName} backward, against the pin's direction`
          : `Route ${route.id} leaves ${ownerName}.${endpoint.pinName} from the side`,
        objectIds: [route.id],
        point: at,
        parameters: {
          outwardX: outward.x,
          outwardY: outward.y,
          departureX: departure.x,
          departureY: departure.y,
        },
      });
    }
  }
}

/** Each visible symbol pin name's ink, named `X1.VDD`, owned by its part. */
export function visiblePinNameBounds(
  document: SchematicDocument,
  resolver: SymbolResolver,
  profile: SchematicStyleProfile,
): { id: string; name: string; pinName: string; bounds: Rect }[] {
  const terminalNameByInstanceId = buildTerminalNameByInstanceId(document);
  return document.instances.flatMap((instance) => {
    if (!instance.placement) return [];
    const resolved = resolveInstanceSymbol(resolver, instance);
    if (!resolved) return [];
    const ownerName =
      instance.reference ??
      terminalNameByInstanceId.get(instance.id) ??
      instance.symbolId ??
      instance.id;
    return resolvePinNamePresentations(
      resolved.definition,
      resolved.variant?.hiddenPinNames ?? [],
      instance,
      objectStyleProfile(profile, instance),
      document.presentation,
    ).map(({ pin, inkBounds }) => ({
      id: instance.id,
      name: `${ownerName}.${pin.name}`,
      pinName: pin.name,
      bounds: inkBounds,
    }));
  });
}

/** The name an author knows a part by: its Reference, the name of the Cell
 * Pin it marks, or, for an unnamed marker such as a ground, its symbol. */
export function partName(
  document: SchematicDocument,
  instanceId: string,
): string {
  const instance = document.instances.find((item) => item.id === instanceId);
  return (
    instance?.reference ??
    document.netlist?.terminals.find((terminal) =>
      terminal.interfaceInstanceIds.includes(instanceId),
    )?.name ??
    instance?.symbolId ??
    instanceId
  );
}

function candidateRoutesAtPoint(
  document: SchematicDocument,
  routesById: ReadonlyMap<string, SchematicDocument["routes"][number]>,
  point: Point,
  spatialIndex: DocumentSpatialIndex,
  candidateSearch: "indexed" | "legacy",
): readonly SchematicDocument["routes"][number][] {
  if (candidateSearch === "legacy") return document.routes;
  const seen = new Set<string>();
  return spatialIndex.routeSegments.queryPoint(point).flatMap((segment) => {
    if (seen.has(segment.routeId)) return [];
    seen.add(segment.routeId);
    const route = routesById.get(segment.routeId);
    return route ? [route] : [];
  });
}

/**
 * How far a wire must reach into a part's envelope to pass through it: the
 * envelope's one-unit padding and half a unit more. A wire that only grazes
 * the padding, leaving a pin along the part's edge or turning at its corner
 * toward a gate, does not cross the part; four such wires in a StrongARM
 * latch were reported as through M3 and M4.
 */
const WIRE_THROUGH_INSET = 1.5;

function pointInsideRect(point: Point, box: Rect): boolean {
  return (
    point.x > box.x &&
    point.x < box.x + box.width &&
    point.y > box.y &&
    point.y < box.y + box.height
  );
}

function insetRect(box: Rect, inset: number): Rect {
  return {
    x: box.x + inset,
    y: box.y + inset,
    width: Math.max(0, box.width - 2 * inset),
    height: Math.max(0, box.height - 2 * inset),
  };
}

function segmentIntersectsRect(from: Point, to: Point, box: Rect): boolean {
  // Axial-aligned segment vs axis-aligned rect intersection. A segment whose
  // endpoint lies strictly inside the box counts as passing through.
  const minX = Math.min(from.x, to.x);
  const maxX = Math.max(from.x, to.x);
  const minY = Math.min(from.y, to.y);
  const maxY = Math.max(from.y, to.y);
  return (
    maxX > box.x &&
    minX < box.x + box.width &&
    maxY > box.y &&
    minY < box.y + box.height
  );
}

function* ambiguousJunctionFindings(
  document: SchematicDocument,
  routingGeometry: ResolvedDocumentRoutingGeometry,
  routesById: ReadonlyMap<string, SchematicDocument["routes"][number]>,
  spatialIndex: DocumentSpatialIndex,
  candidateSearch: "indexed" | "legacy",
): Generator<VisualDiagnostic> {
  for (const junction of document.junctions) {
    // Aggregate anchors have no junction dot: each scalar contact is explicit
    // in a member-qualified endpoint, and crossings retain their plain ink.
    if (junction.members) continue;
    for (const route of candidateRoutesAtPoint(
      document,
      routesById,
      junction.position,
      spatialIndex,
      candidateSearch,
    )) {
      if (route.netId === junction.netId) continue;
      const centerline = routingGeometry.routes.get(route.id)?.centerline;
      if (
        centerline
          ?.slice(1)
          .some((to, index) =>
            pointOnSegment(junction.position, centerline[index]!, to),
          )
      ) {
        yield {
          code: "VISUAL_AMBIGUOUS_JUNCTION",
          severity: "error",
          category: "structural",
          confidence: "high",
          gateEligible: true,
          message: `Junction ${junction.id} lies on unrelated route ${route.id}`,
          objectIds: [junction.id, route.id],
          point: junction.position,
          parameters: {
            junctionNetId: junction.netId,
            routeNetId: route.netId,
          },
        };
      }
    }
  }
}

/** Transaction preflight checks just the structural junction rule. */
export function diagnoseAmbiguousJunctions(
  document: SchematicDocument,
  resolver: SymbolResolver,
): VisualDiagnostic[] {
  if (!document.junctions.length || !document.routes.length) return [];
  const routing = resolveDocumentRoutingGeometry(document, resolver);
  return [
    ...ambiguousJunctionFindings(
      document,
      routing,
      new Map(document.routes.map((route) => [route.id, route])),
      buildDocumentSpatialIndex(document, routing),
      "indexed",
    ),
  ];
}

function collectLabelOverlapFindings(
  document: SchematicDocument,
  resolver: SymbolResolver,
  styleProfile: SchematicStyleProfile,
  routingGeometry: ResolvedDocumentRoutingGeometry,
  initialLogicalNets: ResolvedDocumentLogicalNets | undefined,
  paintRanks: {
    instance: (id: string) => number;
    annotation: (id: string) => number;
    drafting: (id: string) => number;
  },
): {
  annotationBounds: { id: string; name: string; bounds: Rect }[];
  findings: VisualDiagnostic[];
} {
  let logicalNets = initialLogicalNets;
  const readClaims = createAnnotationNameClaimReader(document);
  const annotationBounds = visibleDocumentAnnotations(document).flatMap(
    (annotation) => {
      if (annotation.binding?.kind === "net-name")
        logicalNets ??= resolveCommittedDocumentLogicalNets(document);
      const text = resolveAnnotationText(
        document,
        annotation,
        logicalNets,
        resolver,
        readClaims,
      );
      if (
        !isSchematicAnnotationVisible(
          document,
          annotation,
          logicalNets,
          text,
          resolver,
        )
      )
        return [];
      return [
        {
          id: annotation.id,
          name: flattenRichText(text).trim(),
          bounds: resolveAnnotationPresentation(
            document,
            resolver,
            annotation,
            styleProfile,
            routingGeometry,
            logicalNets,
            text,
          ).inkBounds,
        },
      ];
    },
  );
  const pinNames = visiblePinNameBounds(document, resolver, styleProfile);
  const pinNameOwners = new Set(pinNames.map(({ id }) => id));
  const draftingTexts = drawnDraftingTextInkBounds(
    document,
    resolver,
    routingGeometry,
  );
  const draftingIds = new Set(draftingTexts.map(({ id }) => id));
  const textRank = (id: string) =>
    pinNameOwners.has(id)
      ? paintRanks.instance(id)
      : draftingIds.has(id)
        ? paintRanks.drafting(id)
        : paintRanks.annotation(id);
  const findings: VisualDiagnostic[] = [];
  for (const cluster of overlappingClusters([
    ...annotationBounds,
    ...pinNames,
    ...draftingTexts,
  ])) {
    if (cluster.every((item) => draftingIds.has(item.id))) continue;
    const inOrder = orderedOverlap(cluster, textRank);
    const objectIds = [...new Set(inOrder.map((item) => item.id))];
    const clusterPinNames = inOrder.flatMap((item) =>
      "pinName" in item ? [item.name] : [],
    );
    const frontId = objectIds[0];
    const bounds = enclosingBounds(cluster.map((item) => item.bounds));
    if (!bounds) continue;
    findings.push({
      code: "VISUAL_LABEL_OVERLAP",
      severity: "warning",
      category: "observation",
      confidence: "low",
      gateEligible: false,
      message: `${frontBackDescription(inOrder.map(({ name }) => name))} where the text bounds overlap`,
      objectIds,
      bounds,
      parameters: {
        clusteredObjectCount: objectIds.length,
        ...(clusterPinNames.length
          ? { pinNames: clusterPinNames.join(", ") }
          : {}),
        ...(frontId && draftingIds.has(frontId)
          ? { drawingTargetId: frontId }
          : {}),
      },
    });
  }
  return { annotationBounds, findings };
}

export function diagnoseVisualQuality(
  document: SchematicDocument,
  resolver: SymbolResolver,
  options: VisualDiagnosticOptions = {},
): readonly VisualDiagnostic[] {
  const cacheEligible =
    options.minimumSegmentLength === undefined &&
    options.pageBounds === undefined &&
    options.candidateSearch !== "legacy";
  const resolverKey = stableResolverSource(resolver);
  const cached = cacheEligible
    ? visualDiagnosticCache.get(document)
    : undefined;
  if (
    cached?.revision === document.revision &&
    (cached.resolver === resolver ||
      (isFrozenSnapshot(document) &&
        resolverKey !== undefined &&
        cached.resolverKey === resolverKey))
  ) {
    return cached.diagnostics;
  }
  const diagnostics: VisualDiagnostic[] = [];
  let lazyDrawingScene: ReturnType<typeof resolveDrawingScene> | undefined;
  const getDrawingScene = () => {
    lazyDrawingScene ??= resolveDrawingScene(document, resolver);
    return lazyDrawingScene;
  };
  const paintRanks = {
    instance: (id: string) => getDrawingScene().rank({ kind: "instance", id }),
    annotation: (id: string) =>
      getDrawingScene().rank({ kind: "annotation", id }),
    drafting: (id: string) => getDrawingScene().rank({ kind: "drafting", id }),
  };
  const routingGeometry =
    options.routingGeometry ??
    resolveDocumentRoutingGeometry(document, resolver);
  if (
    routingGeometry.documentId !== document.id ||
    routingGeometry.documentRevision !== document.revision
  ) {
    throw new Error("Visual diagnostics received stale routing geometry");
  }
  const frozen = isFrozenSnapshot(document);
  const stableDefinitions =
    frozen && InMemorySymbolResolver.hasStableDefinitions(resolver);
  let computedSymbols: string | undefined;
  const getSymbols = () => {
    computedSymbols ??= resolvedSymbolContext(document, resolver);
    return computedSymbols;
  };
  const journal =
    cacheEligible && frozen ? readDocumentChangeJournal(document) : undefined;
  const previousVisual = journal
    ? visualDiagnosticCache.get(journal.before)
    : undefined;
  if (
    previousVisual &&
    journal &&
    !previousVisual.hasOcclusion &&
    journal.before.id === document.id &&
    journal.before.instances === document.instances &&
    journal.before.routes === document.routes &&
    journal.before.junctions === document.junctions &&
    journal.before.nets === document.nets &&
    journal.before.noConnects === document.noConnects &&
    journal.before.netlist === document.netlist &&
    journal.before.drawingOrder === document.drawingOrder &&
    document.constraints.length === 0 &&
    journal.before.constraints === document.constraints &&
    journal.before.presentation === document.presentation &&
    (document.drafting?.objects ?? []).every(
      (object) => object.kind === "text",
    ) &&
    ((resolverKey !== undefined &&
      previousVisual.resolverKey === resolverKey) ||
      (stableDefinitions &&
        previousVisual.symbols !== undefined &&
        previousVisual.symbols === getSymbols()))
  ) {
    const reusedDiagnostics = previousVisual.diagnostics.filter(
      (item) => item.code !== "VISUAL_LABEL_OVERLAP",
    );
    const styleProfile = resolveDocumentStyleProfile(document.presentation);
    const { findings } = collectLabelOverlapFindings(
      document,
      resolver,
      styleProfile,
      routingGeometry,
      options.logicalNetResolution,
      paintRanks,
    );
    reusedDiagnostics.push(...findings);
    const orderedReused = reusedDiagnostics.sort((left, right) =>
      `${left.code}\0${left.objectIds.join("\0")}`.localeCompare(
        `${right.code}\0${right.objectIds.join("\0")}`,
        "en",
      ),
    );
    visualDiagnosticCache.set(document, {
      revision: document.revision,
      resolver,
      resolverKey,
      symbols: stableDefinitions
        ? (previousVisual.symbols ?? getSymbols())
        : undefined,
      hasOcclusion: false,
      diagnostics: orderedReused,
    });
    return orderedReused;
  }
  const minimumSegmentLength =
    options.minimumSegmentLength ?? document.presentation.grid;
  const bounds = visibleInstanceBounds(document, resolver);
  const boundsById = new Map(bounds.map((item) => [item.id, item.bounds]));
  const spatialIndex =
    options.spatialIndex ??
    buildDocumentSpatialIndex(document, routingGeometry);
  if (
    spatialIndex.documentId !== document.id ||
    spatialIndex.documentRevision !== document.revision
  ) {
    throw new Error("Visual diagnostics received a stale spatial index");
  }
  const candidateSearch = options.candidateSearch ?? "indexed";
  const routesById = new Map(
    document.routes.map((route) => [route.id, route] as const),
  );
  const contactEvidence =
    options.contactEvidence ??
    deriveDocumentContactEvidence(
      document,
      resolver,
      routingGeometry,
      candidateSearch === "indexed"
        ? { spatialIndex, routesById }
        : { routesById },
    );
  const lookup: VisualObjectLookup = {
    instancesById: new Map(
      document.instances.map((instance) => [instance.id, instance] as const),
    ),
    annotationsById: new Map(
      document.annotations.map(
        (annotation) => [annotation.id, annotation] as const,
      ),
    ),
    junctionsById: new Map(
      document.junctions.map((junction) => [junction.id, junction] as const),
    ),
    terminalNameByInstanceId: buildTerminalNameByInstanceId(document),
  };
  const terminalNetIds = buildTerminalBaseNetMap(document);
  const instanceBoundsIndex = buildBoundsSpatialIndex(
    bounds.map((item) => ({ bounds: item.bounds, value: item })),
    Math.max(80, document.presentation.grid * 8),
  );

  for (const instance of document.instances) {
    if (!instance.placement) {
      diagnostics.push({
        code: "VISUAL_UNPLACED_INSTANCE",
        severity: "warning",
        category: "structural",
        confidence: "high",
        gateEligible: true,
        message: `Instance ${instance.id} is not placed`,
        objectIds: [instance.id],
        parameters: { placed: false },
      });
    } else if (!resolver.resolve(instance.symbolId, instance.symbolVariantId)) {
      diagnostics.push({
        code: "VISUAL_UNRESOLVED_SYMBOL",
        severity: "error",
        category: "structural",
        confidence: "high",
        gateEligible: true,
        message: `Instance ${instance.id} has an unresolved symbol`,
        objectIds: [instance.id],
        point: instance.placement.position,
        parameters: { symbolId: instance.symbolId },
      });
    }
  }
  for (const cluster of overlappingClusters(
    placedInstanceBounds(document, resolver, symbolOverlapLocalBounds),
    (left, right) =>
      rectanglesOverlap(left.bounds, right.bounds) &&
      !isExactSinglePinMarkerContact(
        document,
        resolver,
        left.id,
        right.id,
        lookup.instancesById,
        terminalNetIds,
      ),
  )) {
    const inOrder = orderedOverlap(cluster, paintRanks.instance);
    const objectIds = inOrder.map((item) => item.id);
    const names = objectIds.map((id) => partNameFromLookup(lookup, id));
    diagnostics.push({
      code: "VISUAL_SYMBOL_OVERLAP",
      severity: "warning",
      category: "observation",
      confidence: "low",
      gateEligible: false,
      message: `${frontBackDescription(names)} where their symbol bounds overlap`,
      objectIds,
      bounds: enclosingBounds(cluster.map((item) => item.bounds))!,
      parameters: { clusteredObjectCount: objectIds.length },
    });
  }

  const styleProfile = resolveDocumentStyleProfile(document.presentation);
  const { annotationBounds, findings: labelOverlaps } =
    collectLabelOverlapFindings(
      document,
      resolver,
      styleProfile,
      routingGeometry,
      options.logicalNetResolution,
      paintRanks,
    );
  diagnostics.push(...labelOverlaps);

  const mayHaveOcclusion =
    (document.drafting?.objects.some((object) => object.kind !== "text") ??
      false) ||
    document.instances.some((instance) =>
      Boolean(instance.bodyFill || instance.styleOverride?.background),
    );
  const sceneForOcclusion = mayHaveOcclusion ? getDrawingScene() : undefined;
  if (sceneForOcclusion) {
    for (const finding of drawingOcclusionFindings(
      document,
      resolver,
      sceneForOcclusion,
      styleProfile,
      routingGeometry,
      annotationBounds,
      (id) => partNameFromLookup(lookup, id),
    ))
      diagnostics.push(finding);
  }

  for (const route of document.routes) {
    const centerline = routingGeometry.routes.get(route.id)?.centerline;
    if (!centerline) continue;
    for (let index = 1; index < centerline.length; index += 1) {
      const from = centerline[index - 1]!;
      const to = centerline[index]!;
      const length = Math.abs(to.x - from.x) + Math.abs(to.y - from.y);
      if (length < minimumSegmentLength) {
        diagnostics.push({
          code: "VISUAL_SHORT_SEGMENT",
          severity: "warning",
          category: "observation",
          confidence: "medium",
          gateEligible: false,
          message: `Route ${route.id} contains a short segment`,
          objectIds: [route.id],
          bounds: {
            x: Math.min(from.x, to.x),
            y: Math.min(from.y, to.y),
            width: Math.max(1, Math.abs(to.x - from.x)),
            height: Math.max(1, Math.abs(to.y - from.y)),
          },
          parameters: { segmentIndex: index - 1, length },
        });
        break;
      }
    }
  }
  for (const finding of ambiguousJunctionFindings(
    document,
    routingGeometry,
    routesById,
    spatialIndex,
    candidateSearch,
  ))
    diagnostics.push(finding);

  // The terminal twin of the ambiguous-junction rule: a visible pin whose
  // contact point rests on a Net it does not belong to reads as connected
  // while the model says otherwise. A rest on the pin's own Net is the
  // ordinary contact idiom, and a NoConnect marker is the author stating
  // the rest is deliberate; both stay quiet. Graded warning and kept out of
  // the submission gate: a production-corpus sweep found the rest idiom in
  // 8 published abbreviated schematics (floating pins parked on power
  // rails), and the gallery contract welcomes abbreviated drawings — the
  // finding is evidence for the author, not a wall in front of them.
  const noConnectKeys = new Set(
    document.noConnects
      .filter((noConnect) => !noConnect.endpoint.memberId)
      .map((noConnect) =>
        terminalPinKey(
          noConnect.endpoint.instanceId,
          noConnect.endpoint.pinName,
        ),
      ),
  );
  for (const instance of document.instances) {
    if (!instance.placement) continue;
    const resolved = resolver.resolve(
      instance.symbolId,
      instance.symbolVariantId,
    );
    if (!resolved) continue;
    for (const pin of resolved.definition.pins) {
      if (pin.presentation.visibility === "implicit") continue;
      if (variantHidesPin(resolved.variant, pin.name)) continue;
      const key = terminalPinKey(instance.id, pin.name);
      if (noConnectKeys.has(key)) continue;
      const terminalNetId = terminalNetIds.get(key);
      const endpoint = {
        kind: "terminal",
        instanceId: instance.id,
        pinName: pin.name,
      } as const;
      const contactPoint =
        options.endpointConnections?.get(endpointKey(endpoint))?.contactPoint ??
        resolveEndpointPoint(document, resolver, endpoint);
      if (!contactPoint) continue;
      for (const route of candidateRoutesAtPoint(
        document,
        routesById,
        contactPoint,
        spatialIndex,
        candidateSearch,
      )) {
        if (memberNetIds(route).some((netId) => terminalNetId?.has(netId)))
          continue;
        const centerline = routingGeometry.routes.get(route.id)?.centerline;
        if (
          centerline
            ?.slice(1)
            .some((to, index) =>
              pointOnSegment(contactPoint, centerline[index]!, to),
            )
        ) {
          diagnostics.push({
            code: "VISUAL_TERMINAL_ON_FOREIGN_ROUTE",
            severity: "warning",
            category: "structural",
            confidence: "high",
            gateEligible: false,
            message: `Terminal ${instance.id}:${pin.name} lies on unrelated route ${route.id}`,
            objectIds: [instance.id, route.id],
            point: contactPoint,
            parameters: {
              instanceId: instance.id,
              pinName: pin.name,
              ...(terminalNetId === undefined
                ? {}
                : { terminalNetId: [...terminalNetId].join(",") }),
              routeNetId: route.netId,
            },
          });
        }
      }
    }
  }

  for (const constraint of document.constraints) {
    if (constraintViolation(document, constraint, boundsById, lookup)) {
      const violationBounds = enclosingBounds(
        constraint.objectIds.flatMap((id) => {
          const item = boundsById.get(id);
          return item ? [item] : [];
        }),
      );
      diagnostics.push({
        code: "VISUAL_CONSTRAINT_VIOLATION",
        severity: "warning",
        category: "structural",
        confidence: "high",
        gateEligible: true,
        message: `Layout constraint ${constraint.id} is not satisfied`,
        objectIds: [constraint.id, ...constraint.objectIds],
        ...(violationBounds ? { bounds: violationBounds } : {}),
        parameters: { constraintKind: constraint.kind },
      });
    }
  }
  if (options.pageBounds) {
    for (const item of [...bounds, ...annotationBounds]) {
      const page = options.pageBounds;
      if (
        item.bounds.x < page.x ||
        item.bounds.y < page.y ||
        item.bounds.x + item.bounds.width > page.x + page.width ||
        item.bounds.y + item.bounds.height > page.y + page.height
      ) {
        diagnostics.push({
          code: "VISUAL_OUTSIDE_PAGE",
          severity: "warning",
          category: "observation",
          confidence: "high",
          gateEligible: false,
          message: `Object ${item.id} extends outside the export page`,
          objectIds: [item.id],
          bounds: item.bounds,
          parameters: { pageBounds: JSON.stringify(page) },
        });
      }
    }
  }
  // Read-only routing-quality metrics. These are evidence, not pass/fail
  // judges: they report wire-through-symbol, same-Net route overlap, and
  // terminal departure direction. They never move objects.
  pushRoutingQualityMetrics(
    diagnostics,
    document,
    resolver,
    boundsById,
    routingGeometry,
    contactEvidence,
    instanceBoundsIndex,
    spatialIndex,
    candidateSearch,
    lookup,
    options.endpointConnections,
  );
  pushPortOnJunctionDiagnostics(
    diagnostics,
    document,
    boundsById,
    routesById,
    contactEvidence,
    lookup,
  );
  const ordered = diagnostics.sort((left, right) =>
    `${left.code}\0${left.objectIds.join("\0")}`.localeCompare(
      `${right.code}\0${right.objectIds.join("\0")}`,
      "en",
    ),
  );
  if (cacheEligible) {
    visualDiagnosticCache.set(document, {
      revision: document.revision,
      resolver,
      resolverKey,
      symbols: stableDefinitions ? getSymbols() : undefined,
      hasOcclusion: sceneForOcclusion?.hasOcclusion ?? false,
      diagnostics: ordered,
    });
  }
  return ordered;
}

export function hasBlockingVisualDiagnostics(
  diagnostics: readonly VisualDiagnostic[],
): boolean {
  return diagnostics.some((diagnostic) =>
    isVisualDiagnosticGateFailure(diagnostic),
  );
}

/**
 * A formal Port (`port` / `port-filled`) whose pin lands on a contact that
 * renders a filled junction dot puts the dot directly onto the port circle at
 * zero stub length (#2606).
 */
function pushPortOnJunctionDiagnostics(
  diagnostics: VisualDiagnostic[],
  document: SchematicDocument,
  boundsById: ReadonlyMap<string, Rect>,
  routesById: ReadonlyMap<string, SchematicDocument["routes"][number]>,
  contactEvidence: DocumentContactEvidence,
  lookup: VisualObjectLookup,
): void {
  const portById = new Map(
    document.instances
      .filter(
        (instance) =>
          instance.symbolId === "port" || instance.symbolId === "port-filled",
      )
      .map((instance) => [instance.id, instance]),
  );
  if (portById.size === 0) return;
  const junctionsById = new Map(
    document.junctions.map((junction) => [junction.id, junction]),
  );
  const powerRailRouteIds = new Set(
    document.routes
      .filter((route) => route.presentation === "power-rail")
      .map((route) => route.id),
  );
  for (const contact of contactEvidence.contacts) {
    if (
      contact.endpoints.some(
        (endpoint) =>
          endpoint.memberId ||
          (endpoint.kind === "junction" &&
            (junctionsById.get(endpoint.junctionId)?.members?.length ?? 0) > 1),
      ) ||
      contact.incidents.some(
        (incident) =>
          incident.kind === "route" &&
          ((routesById.get(incident.objectId)?.members?.length ?? 0) > 1 ||
            powerRailRouteIds.has(incident.objectId)),
      ) ||
      !contactRequiresJunctionDot(contact)
    ) {
      continue;
    }
    const routeIds = [
      ...new Set(
        contact.incidents.flatMap((incident) =>
          incident.kind === "route" ? [incident.objectId] : [],
        ),
      ),
    ].sort();
    const seenPorts = new Set<string>();
    for (const endpoint of contact.endpoints) {
      if (endpoint.kind !== "terminal") continue;
      if (seenPorts.has(endpoint.instanceId)) continue;
      const port = portById.get(endpoint.instanceId);
      if (!port) continue;
      seenPorts.add(port.id);
      const portBounds = boundsById.get(port.id);
      diagnostics.push({
        code: "VISUAL_PORT_ON_JUNCTION",
        severity: "warning",
        category: "observation",
        confidence: "high",
        gateEligible: false,
        message: `Port ${partNameFromLookup(lookup, port.id)} sits directly on a wire junction dot; route a short stub from the junction instead`,
        objectIds: [port.id, ...routeIds],
        point: contact.point,
        ...(portBounds ? { bounds: portBounds } : {}),
        parameters: {
          symbolId: port.symbolId,
          branchCount: contact.branchDirections.length,
        },
      });
    }
  }
}

export function isVisualDiagnosticGateFailure(
  diagnostic: VisualDiagnostic,
  configuredCodes: ReadonlySet<string> = new Set(),
): boolean {
  if (diagnostic.category !== "structural" || !diagnostic.gateEligible) {
    return false;
  }
  return (
    diagnostic.severity === "error" || configuredCodes.has(diagnostic.code)
  );
}
