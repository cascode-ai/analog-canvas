import {
  buildBoundsSpatialIndex,
  createMutableBoundsSpatialIndex,
  endpointKey,
  resolveEndpointConnection,
  visibleSymbolInkBounds,
  type BoundsSpatialIndex,
  type EndpointConnection,
  type MutableBoundsSpatialIndex,
  type NetConnectivityContext,
} from "@icm/derived";
import {
  routeElectricalConnections,
  routeEndpoints,
  transformPoint,
  type Point,
  type RouteEndpoint,
  type SchematicDocument,
} from "@icm/model";
import {
  resolveInstanceSymbol,
  variantHiddenPinNames,
  type SymbolPrimitive,
  type SymbolResolver,
} from "@icm/symbols";

export type ClearanceRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** Artwork coordinates are not grid values; this absorbs their rounding. */
export const CLEARANCE_TOLERANCE = 1e-3;

export interface ClearancePin {
  readonly key: string;
  readonly label: string;
  readonly points: readonly Point[];
  baseNetId: string | undefined;
  /** How an Agent names this pin as a wire's end. */
  readonly target: string;
  /** The pin in words, for a part with or without a Reference. */
  readonly text: string;
}

export interface ClearanceBody {
  readonly instanceId: string;
  readonly label: string;
  /** The ink's open interior; its outline itself is not drawn. */
  readonly interior: ClearanceRect | null;
  /** Drawn straight strokes, such as leads on the outline. */
  readonly strokes: readonly (readonly [Point, Point])[];
  /** Union bounding box of interior and strokes, padded by CLEARANCE_TOLERANCE. */
  readonly bounds: ClearanceRect | null;
}

export interface ClearanceRoute {
  readonly id: string;
  readonly baseNetId: string | null | undefined;
  readonly memberWidth: number;
  readonly connectionBaseNetIds: readonly (string | null | undefined)[];
  readonly points: readonly Point[];
  readonly segments: readonly (readonly [Point, Point])[];
  readonly segmentBoxes: readonly ClearanceRect[];
  readonly endpoints: readonly RouteEndpoint[];
}

/**
 * Reusable spatial obstacle scene for a document whose parts stay fixed while
 * routes are added or split across a multi-wire batch (#2698).
 */
export interface RouteClearanceScene {
  readonly labels: ReadonlyMap<string, string>;
  readonly connections: Map<string, EndpointConnection>;
  readonly pinIndex: BoundsSpatialIndex<ClearancePin>;
  readonly bodyIndex: BoundsSpatialIndex<ClearanceBody>;
  readonly routeIndex: MutableBoundsSpatialIndex<ClearanceRoute>;
  readonly cellSize: number;
  setPinBaseNet(pinKey: string, baseNetId: string | undefined): void;
  syncPinBaseNets(document: SchematicDocument): void;
  setRoute(
    route: SchematicDocument["routes"][number],
    points: readonly Point[],
    order?: number,
  ): void;
  deleteRoute(routeId: string): void;
}

export function expandRect(box: ClearanceRect, pad: number): ClearanceRect {
  return {
    x: box.x - pad,
    y: box.y - pad,
    width: box.width + 2 * pad,
    height: box.height + 2 * pad,
  };
}

export function segmentBoundsPadded(
  a: Point,
  b: Point,
  pad = CLEARANCE_TOLERANCE,
): ClearanceRect {
  const minX = a.x < b.x ? a.x : b.x;
  const maxX = a.x > b.x ? a.x : b.x;
  const minY = a.y < b.y ? a.y : b.y;
  const maxY = a.y > b.y ? a.y : b.y;
  return {
    x: minX - pad,
    y: minY - pad,
    width: maxX - minX + 2 * pad,
    height: maxY - minY + 2 * pad,
  };
}

export function pointsBounds(
  points: readonly Point[],
  pad = CLEARANCE_TOLERANCE,
): ClearanceRect {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]!;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    x: minX - pad,
    y: minY - pad,
    width: maxX - minX + 2 * pad,
    height: maxY - minY + 2 * pad,
  };
}

export function boundsOverlap(
  left: ClearanceRect,
  right: ClearanceRect,
): boolean {
  return (
    left.x <= right.x + right.width &&
    left.x + left.width >= right.x &&
    left.y <= right.y + right.height &&
    left.y + left.height >= right.y
  );
}

export function segmentAabbsOverlap(
  a: Point,
  b: Point,
  c: Point,
  d: Point,
  pad = CLEARANCE_TOLERANCE,
): boolean {
  const minAx = a.x < b.x ? a.x : b.x;
  const maxAx = a.x > b.x ? a.x : b.x;
  const minCx = c.x < d.x ? c.x : d.x;
  const maxCx = c.x > d.x ? c.x : d.x;
  if (maxAx + pad < minCx || maxCx + pad < minAx) return false;
  const minAy = a.y < b.y ? a.y : b.y;
  const maxAy = a.y > b.y ? a.y : b.y;
  const minCy = c.y < d.y ? c.y : d.y;
  const maxCy = c.y > d.y ? c.y : d.y;
  return !(maxAy + pad < minCy || maxCy + pad < minAy);
}

export function pathSignature(points: readonly Point[]): string {
  let out = "";
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]!;
    out += i === 0 ? `${p.x},${p.y}` : `;${p.x},${p.y}`;
  }
  return out;
}

/** Straight-segment strokes of an SVG path (M/L/H/V/Z); curves are ignored. */
function straightPathPoints(data: string): Point[] {
  const tokens = data.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g);
  if (!tokens) return [];
  const points: Point[] = [];
  let command = "";
  let current: Point = { x: 0, y: 0 };
  let start: Point = { x: 0, y: 0 };
  for (let index = 0; index < tokens.length;) {
    const token = tokens[index]!;
    if (/^[a-zA-Z]$/.test(token)) {
      command = token;
      index += 1;
      if (command === "Z" || command === "z") {
        points.push(start);
        current = start;
      }
      continue;
    }
    const number = (offset: number) => Number(tokens[index + offset]);
    const relative = command === command.toLowerCase();
    switch (command.toUpperCase()) {
      case "M":
      case "L":
        current = {
          x: relative ? current.x + number(0) : number(0),
          y: relative ? current.y + number(1) : number(1),
        };
        if (command.toUpperCase() === "M") {
          // A second figure in one path is not joined to the first.
          if (points.length) return [];
          start = current;
          command = relative ? "l" : "L";
        }
        points.push(current);
        index += 2;
        break;
      case "H":
        current = {
          x: relative ? current.x + number(0) : number(0),
          y: current.y,
        };
        points.push(current);
        index += 1;
        break;
      case "V":
        current = {
          x: current.x,
          y: relative ? current.y + number(0) : number(0),
        };
        points.push(current);
        index += 1;
        break;
      default:
        return [];
    }
  }
  return points;
}

function primitiveStrokePoints(primitive: SymbolPrimitive): readonly Point[] {
  switch (primitive.kind) {
    case "line":
      return [primitive.from, primitive.to];
    case "polyline":
      return primitive.points;
    case "polygon": {
      const first = primitive.points[0];
      return first ? [...primitive.points, first] : [];
    }
    case "rectangle": {
      const { x, y, width, height } = primitive.bounds;
      return [
        { x, y },
        { x: x + width, y },
        { x: x + width, y: y + height },
        { x, y: y + height },
        { x, y },
      ];
    }
    case "path":
      return straightPathPoints(primitive.data);
    case "circle":
      return [];
  }
}

function buildClearanceRoute(
  route: SchematicDocument["routes"][number],
  points: readonly Point[],
): ClearanceRoute {
  const segments: (readonly [Point, Point])[] = new Array(points.length - 1);
  const segmentBoxes: ClearanceRect[] = new Array(points.length - 1);
  for (let i = 1; i < points.length; i += 1) {
    const from = points[i - 1]!;
    const to = points[i]!;
    segments[i - 1] = [from, to] as const;
    segmentBoxes[i - 1] = segmentBoundsPadded(from, to, CLEARANCE_TOLERANCE);
  }
  return {
    id: route.id,
    baseNetId: route.netId,
    memberWidth: route.members?.length ?? 1,
    connectionBaseNetIds: routeElectricalConnections(route).map(
      (connection) => connection.netId,
    ),
    points,
    segments,
    segmentBoxes,
    endpoints: routeEndpoints(route),
  };
}

/**
 * Build the spatial obstacle scene once for a document so a multi-wire batch
 * can update only newly routed or split wires instead of rebuilding symbols,
 * pins, bodies, and routes on every wire (#2698).
 */
export function createRouteClearanceScene(
  document: SchematicDocument,
  resolver: SymbolResolver,
  context: NetConnectivityContext,
): RouteClearanceScene {
  const pinNet = new Map<string, string>();
  for (const net of document.nets)
    for (const terminal of net.terminals)
      pinNet.set(endpointKey({ kind: "terminal", ...terminal }), net.id);
  const connections = new Map<string, EndpointConnection>();
  const connectionOf = (endpoint: RouteEndpoint) => {
    const key = endpointKey(endpoint);
    let connection = connections.get(key);
    if (!connection) {
      connection =
        resolveEndpointConnection(document, resolver, endpoint, context) ??
        undefined;
      if (connection) connections.set(key, connection);
    }
    return connection;
  };
  const labels = new Map<string, string>();
  const pinsByKey = new Map<string, ClearancePin>();
  const pinEntries: { bounds: ClearanceRect; value: ClearancePin }[] = [];
  const bodyEntries: { bounds: ClearanceRect; value: ClearanceBody }[] = [];
  for (const instance of document.instances) {
    if (!instance.placement) continue;
    // The ink the Instance draws, an adder's sign marks included, as
    // visual diagnostics measure it: a wire planned clear of it is not
    // reported as through it.
    const resolved = resolveInstanceSymbol(resolver, instance);
    if (!resolved) continue;
    const label = instance.reference ?? instance.id;
    labels.set(instance.id, label);
    const place = (point: Point) =>
      transformPoint(point, instance.placement!.position, instance.placement!);
    const ink = visibleSymbolInkBounds(resolved, instance.signalFlowParameters);
    const corners = [
      { x: ink.x, y: ink.y },
      { x: ink.x + ink.width, y: ink.y + ink.height },
    ].map(place);
    const x =
      Math.min(...corners.map((point) => point.x)) + CLEARANCE_TOLERANCE;
    const y =
      Math.min(...corners.map((point) => point.y)) + CLEARANCE_TOLERANCE;
    const width =
      Math.max(...corners.map((point) => point.x)) - CLEARANCE_TOLERANCE - x;
    const height =
      Math.max(...corners.map((point) => point.y)) - CLEARANCE_TOLERANCE - y;
    const hiddenParts = new Set(resolved.variant?.hiddenPrimitiveParts ?? []);
    const strokes = [
      ...resolved.definition.primitives,
      ...(resolved.variant?.additionalPrimitives ?? []),
    ]
      .filter(
        (primitive) => !primitive.part || !hiddenParts.has(primitive.part),
      )
      .flatMap((primitive) => {
        const points = primitiveStrokePoints(primitive);
        return points
          .slice(1)
          .map((to, index) => [place(points[index]!), place(to)] as const);
      });
    const interior = width > 0 && height > 0 ? { x, y, width, height } : null;
    let minX = interior ? interior.x : Infinity;
    let minY = interior ? interior.y : Infinity;
    let maxX = interior ? interior.x + interior.width : -Infinity;
    let maxY = interior ? interior.y + interior.height : -Infinity;
    for (const [c, d] of strokes) {
      if (c.x < minX) minX = c.x;
      if (c.x > maxX) maxX = c.x;
      if (c.y < minY) minY = c.y;
      if (c.y > maxY) maxY = c.y;
      if (d.x < minX) minX = d.x;
      if (d.x > maxX) maxX = d.x;
      if (d.y < minY) minY = d.y;
      if (d.y > maxY) maxY = d.y;
    }
    const bounds =
      minX <= maxX && minY <= maxY
        ? {
            x: minX - CLEARANCE_TOLERANCE,
            y: minY - CLEARANCE_TOLERANCE,
            width: maxX - minX + 2 * CLEARANCE_TOLERANCE,
            height: maxY - minY + 2 * CLEARANCE_TOLERANCE,
          }
        : null;
    const body: ClearanceBody = {
      instanceId: instance.id,
      label,
      interior,
      strokes,
      bounds,
    };
    if (bounds) bodyEntries.push({ bounds, value: body });
    const hidden = variantHiddenPinNames(resolved.variant);
    for (const pin of resolved.definition.pins) {
      if (hidden.has(pin.name)) continue;
      const endpoint: RouteEndpoint = {
        kind: "terminal",
        instanceId: instance.id,
        pinName: pin.name,
      };
      const connection = connectionOf(endpoint);
      if (!connection) continue;
      const key = endpointKey(endpoint);
      const pinPoints = [connection.contactPoint, connection.gridLanding];
      const clearancePin: ClearancePin = {
        key,
        label: `${label}.${pin.name}`,
        points: pinPoints,
        baseNetId: pinNet.get(key),
        target: instance.reference
          ? `{kind:"pin",instance:"${instance.reference}",pin:"${pin.name}"}`
          : `{kind:"pin",instance:{kind:"instance",id:"${instance.id}"},pin:"${pin.name}"}`,
        text: instance.reference
          ? `${instance.reference}.${pin.name}`
          : `pin ${pin.name} of the ${instance.symbolId} ${instance.id}`,
      };
      pinsByKey.set(key, clearancePin);
      pinEntries.push({
        bounds: pointsBounds(pinPoints, CLEARANCE_TOLERANCE),
        value: clearancePin,
      });
    }
  }
  const cellSize = Math.max(40, document.presentation.grid * 4);
  const pinIndex = buildBoundsSpatialIndex(pinEntries, cellSize);
  const bodyIndex = buildBoundsSpatialIndex(bodyEntries, cellSize);
  const routeIndex = createMutableBoundsSpatialIndex<ClearanceRoute>(cellSize);
  const setRoute = (
    route: SchematicDocument["routes"][number],
    points: readonly Point[],
    order?: number,
  ) => {
    if (points.length <= 1) {
      routeIndex.delete(route.id);
      return;
    }
    const entry = buildClearanceRoute(route, points);
    routeIndex.set(
      route.id,
      pointsBounds(points, CLEARANCE_TOLERANCE),
      entry,
      order,
    );
  };
  const deleteRoute = (routeId: string) => {
    routeIndex.delete(routeId);
  };
  const setPinBaseNet = (pinKey: string, baseNetId: string | undefined) => {
    const pin = pinsByKey.get(pinKey);
    if (pin) pin.baseNetId = baseNetId;
  };
  const syncPinBaseNets = (nextDocument: SchematicDocument) => {
    for (const pin of pinsByKey.values()) pin.baseNetId = undefined;
    for (const net of nextDocument.nets) {
      for (const terminal of net.terminals) {
        const pin = pinsByKey.get(
          endpointKey({ kind: "terminal", ...terminal }),
        );
        if (pin) pin.baseNetId = net.id;
      }
    }
  };
  for (let i = 0; i < document.routes.length; i += 1) {
    const route = document.routes[i]!;
    const points = context.routingGeometry.routes.get(route.id)?.centerline;
    if (points && points.length > 1) setRoute(route, points, i);
  }
  return {
    labels,
    connections,
    pinIndex,
    bodyIndex,
    routeIndex,
    cellSize,
    setPinBaseNet,
    syncPinBaseNets,
    setRoute,
    deleteRoute,
  };
}
