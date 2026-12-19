import {
  createElectricalContactResolver,
  resolveElectricalContactTargets,
  type ResolvedDrawingScene,
  type ResolvedRouteGeometry,
  type RoutedComponent,
} from "@icm/derived";
import type { WireSource } from "@icm/edit-engine";
import {
  isFrozenSnapshot,
  type Point,
  type RouteBranch,
  type SchematicDocument,
} from "@icm/model";
import { InMemorySymbolResolver, type SymbolResolver } from "@icm/symbols";

import {
  buildRectangleEdgeSnapAnchors,
  endpointSnapAnchor,
} from "../../snap/candidates";
import { closestPointOnSegment } from "../../canvas/canvas-geometry";
import {
  resolvePointSnap,
  SNAP_PROFILES,
  snapCoordinate,
  type SnapAnchor,
  type SnapGuideLine,
} from "../../snap/engine";
import { routeTapPoint } from "./route-interaction-geometry";

interface IndexedEndpointTarget {
  source: WireSource;
  anchor: ReturnType<typeof endpointSnapAnchor>;
}

interface IndexedRouteSegment {
  routeId: string;
  netId: string;
  segmentIndex: number;
  from: Point;
  to: Point;
}

export interface WireCanvasSnapIndex {
  readonly cellSize: number;
  readonly endpointTargets: readonly IndexedEndpointTarget[];
  readonly routeSegments: readonly IndexedRouteSegment[];
  /** Where a wire enters a drafted block: geometry only, never a contact. */
  readonly entryAnchors: readonly SnapAnchor[];
  readonly endpointBuckets: ReadonlyMap<string, readonly number[]>;
  readonly routeBuckets: ReadonlyMap<string, readonly number[]>;
  readonly entryBuckets: ReadonlyMap<string, readonly number[]>;
}

function bucketKey(x: number, y: number): string {
  return `${x}:${y}`;
}

function addToBucket(
  buckets: Map<string, number[]>,
  key: string,
  index: number,
): void {
  const bucket = buckets.get(key);
  if (bucket) bucket.push(index);
  else buckets.set(key, [index]);
}

function cellsForBounds(from: Point, to: Point, cellSize: number): string[] {
  const minX = Math.floor(Math.min(from.x, to.x) / cellSize);
  const maxX = Math.floor(Math.max(from.x, to.x) / cellSize);
  const minY = Math.floor(Math.min(from.y, to.y) / cellSize);
  const maxY = Math.floor(Math.max(from.y, to.y) / cellSize);
  const cells: string[] = [];
  for (let x = minX; x <= maxX; x += 1) {
    for (let y = minY; y <= maxY; y += 1) cells.push(bucketKey(x, y));
  }
  return cells;
}

/** Stable endpoint and segment lookup, rebuilt only with derived geometry. */
export function buildWireCanvasSnapIndex(
  wiringEndpoints: readonly WireSource[],
  routeGeometryRecords: WireCanvasSnapContext["routeGeometryRecords"],
  entryAnchors: readonly SnapAnchor[] = [],
  cellSize = 100,
): WireCanvasSnapIndex {
  const endpointTargets = wiringEndpoints.map((source) => ({
    source,
    anchor: endpointSnapAnchor(source),
  }));
  const routeSegments = routeGeometryRecords.flatMap(({ route, geometry }) =>
    geometry.centerline.slice(0, -1).map((from, segmentIndex) => ({
      routeId: route.id,
      netId: route.netId,
      segmentIndex,
      from,
      to: geometry.centerline[segmentIndex + 1]!,
    })),
  );
  const pointBucket = (point: Point) =>
    bucketKey(Math.floor(point.x / cellSize), Math.floor(point.y / cellSize));
  const endpointBuckets = new Map<string, number[]>();
  endpointTargets.forEach((target, index) => {
    addToBucket(endpointBuckets, pointBucket(target.anchor.point), index);
  });
  const entryBuckets = new Map<string, number[]>();
  entryAnchors.forEach((anchor, index) => {
    addToBucket(entryBuckets, pointBucket(anchor.point), index);
  });
  const routeBuckets = new Map<string, number[]>();
  routeSegments.forEach((segment, index) => {
    for (const cell of cellsForBounds(segment.from, segment.to, cellSize)) {
      addToBucket(routeBuckets, cell, index);
    }
  });
  return {
    cellSize,
    endpointTargets,
    routeSegments,
    entryAnchors,
    endpointBuckets,
    routeBuckets,
    entryBuckets,
  };
}

function nearbyIndices(
  buckets: ReadonlyMap<string, readonly number[]>,
  point: Point,
  tolerance: number,
  cellSize: number,
): number[] {
  const cells = cellsForBounds(
    { x: point.x - tolerance, y: point.y - tolerance },
    { x: point.x + tolerance, y: point.y + tolerance },
    cellSize,
  );
  return [
    ...new Set(cells.flatMap((cell) => [...(buckets.get(cell) ?? [])])),
  ].sort((left, right) => left - right);
}

export interface WireCanvasSnapContext {
  document: SchematicDocument;
  resolver: SymbolResolver;
  wiringEndpoints: readonly WireSource[];
  routeGeometryRecords: readonly {
    route: RouteBranch;
    geometry: ResolvedRouteGeometry;
  }[];
  contactComponents: readonly RoutedComponent[];
  wireSource: WireSource | null;
  wireWaypoints: readonly Point[];
  captureTolerance: number;
  snapIndex?: WireCanvasSnapIndex;
  /** The editor's stable source read; omitted for stateless/mutable callers. */
  contactResolver?: ReturnType<typeof createElectricalContactResolver>;
  drawingScene?: ResolvedDrawingScene;
}

export interface WireCanvasSnapResult {
  point: Point;
  endpoint?: WireSource;
  route?: { routeId: string; segmentIndex: number; point: Point };
  ambiguous?: boolean;
  guides: SnapGuideLine[];
}

function findNearbyMosBulkTarget(
  index: WireCanvasSnapIndex,
  point: Point,
  tolerance: number,
  activeSourceAnchorId: string | null,
  drawingScene?: ResolvedDrawingScene,
): IndexedEndpointTarget | undefined {
  const candidates = nearbyIndices(
    index.endpointBuckets,
    point,
    tolerance,
    index.cellSize,
  )
    .map((endpointIndex) => index.endpointTargets[endpointIndex]!)
    .flatMap((target) => {
      if (target.anchor.id === activeSourceAnchorId) return [];
      if (target.source.routePresentation !== "bulk-dashed") return [];
      if (
        target.source.endpoint.kind !== "terminal" ||
        target.source.endpoint.pinName !== "B"
      ) {
        return [];
      }
      if (!(
        drawingScene?.isEndpointVisibleAt(
          target.source.endpoint,
          target.anchor.point,
        ) ?? true
      )) {
        return [];
      }
      const distance = Math.hypot(
        target.anchor.point.x - point.x,
        target.anchor.point.y - point.y,
      );
      if (distance > tolerance) return [];
      // Do not hijack a pointer that is actually closer to D, G, or S on the
      // same MOS instance than to its back bulk anchor.
      const instanceId = target.source.endpoint.instanceId;
      const closerSameInstanceTerminal = nearbyIndices(
        index.endpointBuckets,
        point,
        distance,
        index.cellSize,
      ).some((otherIndex) => {
        const other = index.endpointTargets[otherIndex]!;
        if (
          other.source.endpoint.kind !== "terminal" ||
          other.source.endpoint.instanceId !== instanceId ||
          other.source.endpoint.pinName === "B"
        ) {
          return false;
        }
        return (
          Math.hypot(
            other.anchor.point.x - point.x,
            other.anchor.point.y - point.y,
          ) <
          distance - 1e-6
        );
      });
      return closerSameInstanceTerminal ? [] : [{ target, distance }];
    })
    .sort(
      (left, right) =>
        left.distance - right.distance ||
        left.target.anchor.id.localeCompare(right.target.anchor.id),
    );
  return candidates[0]?.target;
}

/** Resolve one wire-canvas pointer to a grid, endpoint, or routed conductor. */
export function resolveWireCanvasSnap(
  {
    document,
    resolver,
    wiringEndpoints,
    routeGeometryRecords,
    contactComponents,
    wireSource,
    wireWaypoints,
    captureTolerance,
    snapIndex,
    contactResolver,
    drawingScene,
  }: WireCanvasSnapContext,
  point: Point,
  suppressSnap: boolean,
): WireCanvasSnapResult {
  if (suppressSnap) {
    return {
      point: {
        x: snapCoordinate(point.x, document.presentation.grid),
        y: snapCoordinate(point.y, document.presentation.grid),
      },
      guides: [],
    };
  }
  const arrival = wireSource
    ? (wireWaypoints.at(-1) ?? wireSource.connection.contactPoint)
    : null;
  const visibleConductorAt = (position: Point) =>
    drawingScene?.isVisibleAt({ kind: "electrical" }, position) ?? true;
  const index =
    snapIndex ??
    buildWireCanvasSnapIndex(
      wiringEndpoints,
      routeGeometryRecords,
      buildRectangleEdgeSnapAnchors(document, resolver),
    );
  const routeTargets = nearbyIndices(
    index.routeBuckets,
    point,
    captureTolerance,
    index.cellSize,
  ).flatMap((routeSegmentIndex) => {
    const segment = index.routeSegments[routeSegmentIndex]!;
    // Hit and rank the actual conductor before choosing its grid landing.
    // Quantizing here makes even a click ON a wire miss at higher zoom.
    const tapPoint = closestPointOnSegment(point, segment.from, segment.to);
    const landing = drawingScene?.hasOcclusion
      ? routeTapPoint(
          tapPoint,
          segment.from,
          segment.to,
          document.presentation.grid,
          arrival,
        )
      : tapPoint;
    return visibleConductorAt(tapPoint) &&
      visibleConductorAt(landing) &&
      Math.hypot(tapPoint.x - point.x, tapPoint.y - point.y) <= captureTolerance
      ? [
          {
            anchor: {
              id: `wire-route:${segment.routeId}:${segment.segmentIndex}`,
              point: tapPoint,
              kind: "route" as const,
            },
            routeId: segment.routeId,
            netId: segment.netId,
            segmentIndex: segment.segmentIndex,
            from: segment.from,
            to: segment.to,
          },
        ]
      : [];
  });
  const endpointTargets = nearbyIndices(
    index.endpointBuckets,
    point,
    captureTolerance,
    index.cellSize,
  )
    .map((endpointIndex) => index.endpointTargets[endpointIndex]!)
    .filter(
      (target) =>
        (drawingScene?.isEndpointVisibleAt(
          target.source.endpoint,
          target.anchor.point,
        ) ??
          true) &&
        Math.hypot(
          target.anchor.point.x - point.x,
          target.anchor.point.y - point.y,
        ) <= captureTolerance,
    );
  const entryTargets = nearbyIndices(
    index.entryBuckets,
    point,
    captureTolerance,
    index.cellSize,
  )
    .map((entryIndex) => index.entryAnchors[entryIndex]!)
    .filter(
      (anchor) =>
        Math.hypot(anchor.point.x - point.x, anchor.point.y - point.y) <=
        captureTolerance,
    );
  const activeSourceAnchorId = wireSource
    ? endpointSnapAnchor(wireSource).id
    : null;
  const resolved = resolvePointSnap(
    point,
    [
      ...endpointTargets.map((candidate) => candidate.anchor),
      ...routeTargets.map((candidate) => candidate.anchor),
      ...entryTargets,
    ],
    {
      grid: document.presentation.grid,
      tolerance: captureTolerance,
      profile: SNAP_PROFILES.wire,
      ...(activeSourceAnchorId
        ? { excludedTargetIds: new Set([activeSourceAnchorId]) }
        : {}),
    },
  );
  const bulkSnapActive = wireSource?.routePresentation === "bulk-dashed";
  const bulkProximityTarget =
    bulkSnapActive && !resolved.pointMatch
      ? findNearbyMosBulkTarget(
          index,
          point,
          Math.max(captureTolerance, document.presentation.grid * 2),
          activeSourceAnchorId,
          drawingScene,
        )
      : undefined;
  const capturedPoint = bulkProximityTarget
    ? bulkProximityTarget.anchor.point
    : {
        x: point.x + resolved.delta.x,
        y: point.y + resolved.delta.y,
      };
  const capturedRoute = bulkProximityTarget
    ? undefined
    : routeTargets.find(
        (candidate) => candidate.anchor.id === resolved.pointMatch?.id,
      );
  const snappedPoint = capturedRoute
    ? routeTapPoint(
        capturedPoint,
        capturedRoute.from,
        capturedRoute.to,
        document.presentation.grid,
        arrival,
      )
    : capturedPoint;
  const effectiveEndpointTargets = bulkProximityTarget
    ? nearbyIndices(index.endpointBuckets, snappedPoint, 1e-6, index.cellSize)
        .map((endpointIndex) => index.endpointTargets[endpointIndex]!)
        .filter(
          (target) =>
            target.anchor.id !== activeSourceAnchorId &&
            (drawingScene?.isEndpointVisibleAt(
              target.source.endpoint,
              target.anchor.point,
            ) ??
              true) &&
            Math.abs(target.anchor.point.x - snappedPoint.x) < 1e-6 &&
            Math.abs(target.anchor.point.y - snappedPoint.y) < 1e-6,
        )
    : endpointTargets;
  const effectiveRouteTargets = bulkProximityTarget
    ? nearbyIndices(
        index.routeBuckets,
        snappedPoint,
        1e-6,
        index.cellSize,
      ).flatMap((routeSegmentIndex) => {
        const segment = index.routeSegments[routeSegmentIndex]!;
        const projection = closestPointOnSegment(
          snappedPoint,
          segment.from,
          segment.to,
        );
        return visibleConductorAt(projection) &&
          Math.hypot(
            projection.x - snappedPoint.x,
            projection.y - snappedPoint.y,
          ) < 1e-6
          ? [
              {
                anchor: {
                  id: `wire-route:${segment.routeId}:${segment.segmentIndex}`,
                  point: snappedPoint,
                  kind: "route" as const,
                },
                routeId: segment.routeId,
                netId: segment.netId,
                segmentIndex: segment.segmentIndex,
                from: segment.from,
                to: segment.to,
              },
            ]
          : [];
      })
    : routeTargets;
  const atPoint = (candidate: { anchor: { id: string; point: Point } }) =>
    candidate.anchor.id !== activeSourceAnchorId &&
    Math.abs(candidate.anchor.point.x - snappedPoint.x) < 1e-6 &&
    Math.abs(candidate.anchor.point.y - snappedPoint.y) < 1e-6;
  const contactCandidates = [
    ...effectiveEndpointTargets.filter(atPoint).map((candidate) => ({
      kind: "endpoint" as const,
      id: candidate.anchor.id,
      point: candidate.anchor.point,
      netId: candidate.source.netId,
      endpoint: candidate.source.endpoint,
    })),
    // Check electrical ambiguity at the chosen landing as well. A tap
    // quantized onto a crossing must not silently choose one of its Nets.
    ...effectiveRouteTargets
      .filter((candidate) => {
        const projection = closestPointOnSegment(
          snappedPoint,
          candidate.from,
          candidate.to,
        );
        return (
          visibleConductorAt(projection) &&
          Math.hypot(
            projection.x - snappedPoint.x,
            projection.y - snappedPoint.y,
          ) < 1e-6
        );
      })
      .map((candidate) => ({
        kind: "route" as const,
        id: candidate.anchor.id,
        point: snappedPoint,
        netId: candidate.netId,
        routeId: candidate.routeId,
        segmentIndex: candidate.segmentIndex,
      })),
  ];
  // Recheck on consumption: a delegated resolver may become mutable after
  // the memoized reader was warmed without changing the outer identity.
  const contactTargets =
    contactResolver &&
    isFrozenSnapshot(document) &&
    InMemorySymbolResolver.hasStableDefinitions(resolver)
      ? contactResolver(contactCandidates)
      : resolveElectricalContactTargets(
          document,
          resolver,
          contactCandidates,
          contactComponents,
        );
  const ambiguous = contactTargets.length > 1;
  const contact = ambiguous ? undefined : contactTargets[0];
  const endpoint = contact?.endpoint
    ? effectiveEndpointTargets.find(
        (candidate) => candidate.anchor.id === contact.endpoint!.id,
      )?.source
    : undefined;
  const route =
    !endpoint && contact?.route
      ? effectiveRouteTargets.find(
          (candidate) => candidate.anchor.id === contact.route!.id,
        )
      : undefined;
  return {
    point: snappedPoint,
    ...(ambiguous ? { ambiguous: true } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(route
      ? {
          route: {
            routeId: route.routeId,
            segmentIndex: route.segmentIndex,
            point: snappedPoint,
          },
        }
      : {}),
    guides: bulkProximityTarget ? [] : resolved.guides,
  };
}
