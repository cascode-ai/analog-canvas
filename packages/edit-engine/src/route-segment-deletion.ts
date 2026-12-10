// Delete one segment of a wire, keeping the rest (#2891).
import { resolveRouteGeometry } from "@icm/derived";
import {
  createRoutePath,
  routeEnd,
  type Point,
  type RouteEndpoint,
  type SchematicDocument,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

import type { SchematicEdit } from "./transaction.js";

/**
 * Edits that remove segment `segmentIndex` of an ordinary wire and keep the
 * pieces on either side, each ending in a loose Junction where the segment
 * was; the cut splits the wire's Net as deleting a whole wire does. Null when
 * the wire has one segment (delete the wire), or is a power rail, a bus, a
 * MOS body wire or locked.
 */
export function planRouteSegmentDeletion(
  document: SchematicDocument,
  resolver: SymbolResolver,
  routeId: string,
  segmentIndex: number,
  suffix: string,
): SchematicEdit[] | null {
  const route = document.routes.find(({ id }) => id === routeId);
  if (
    !route ||
    route.members ||
    (route.presentation ?? "wire") !== "wire" ||
    route.legs.some((leg) => leg.mode === "locked")
  )
    return null;
  const points = resolveRouteGeometry(document, resolver, route)?.centerline;
  if (!points || points.length < 3) return null;
  const last = points.length - 2;
  if (
    !Number.isInteger(segmentIndex) ||
    segmentIndex < 0 ||
    segmentIndex > last
  )
    return null;
  const cutStart = points[segmentIndex]!;
  const cutEnd = points[segmentIndex + 1]!;
  const edits: SchematicEdit[] = [];
  const looseJunction = (name: string, position: Point): RouteEndpoint => {
    const junctionId = `${route.id}-cut-${name}-${suffix}`;
    edits.push({
      kind: "add_junction",
      junctionId,
      netId: route.netId,
      position: { ...position },
      role: "route-anchor",
    } as SchematicEdit);
    return { kind: "junction", junctionId };
  };
  const piece = (
    name: string,
    start: RouteEndpoint,
    end: RouteEndpoint,
    path: readonly Point[],
  ) =>
    edits.push({
      kind: "set_route_path",
      route: createRoutePath({
        id: `${route.id}-${name}-${suffix}`,
        netId: route.netId,
        start,
        end,
        bends: path.slice(1, -1).map((point) => ({ ...point })),
        modes: path.slice(1).map(() => "manual" as const),
        ...(route.styleOverride ? { styleOverride: route.styleOverride } : {}),
      }),
    } as SchematicEdit);
  const before = segmentIndex > 0 ? looseJunction("a", cutStart) : route.start;
  const after =
    segmentIndex < last ? looseJunction("b", cutEnd) : routeEnd(route);
  if (segmentIndex > 0)
    piece("a", route.start, before, points.slice(0, segmentIndex + 1));
  if (segmentIndex < last)
    piece("b", after, routeEnd(route), points.slice(segmentIndex + 1));
  // The wire itself becomes just the cut segment, then goes as a whole
  // wire's deletion goes, so the Net splits where nothing joins any more.
  edits.push(
    {
      kind: "set_route_path",
      route: {
        ...createRoutePath({
          id: route.id,
          netId: route.netId,
          start: before,
          end: after,
          bends: [],
          modes: ["manual"],
        }),
        legs: [
          { ...route.legs[0]!, to: { kind: "endpoint", endpoint: after } },
        ],
      },
    } as SchematicEdit,
    { kind: "cut_connection", routeId: route.id } as SchematicEdit,
  );
  return edits;
}
