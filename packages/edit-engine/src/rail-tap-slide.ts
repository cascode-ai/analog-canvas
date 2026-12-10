// A tap wire never runs along its power rail (#2890).
import {
  routeBends,
  routeEnd,
  routeModes,
  type Point,
  type SchematicDocument,
} from "@icm/model";

import { rebuildRoutePath } from "./route-leg-mutation.js";

import type {
  JunctionMoveProposal,
  WireSegmentDragProposal,
} from "./route-operations.js";

type Route = SchematicDocument["routes"][number];

/**
 * A reshaped tap wire whose leg from its rail Junction lies on the rail's own
 * line hides inside the rail. Its Junction slides along the rail to where the
 * wire leaves the line, and that leg goes: the tap then meets the rail
 * square, as drawn. A Junction that another wire also leaves, or that would
 * pass a neighbouring rail Junction, stays where it is.
 */
export function slideTapsOffRails(
  document: SchematicDocument,
  proposal: WireSegmentDragProposal,
): WireSegmentDragProposal {
  const moved = new Map(
    proposal.junctions.map((move) => [move.junctionId, move.position]),
  );
  const at = (junctionId: string): Point | undefined =>
    moved.get(junctionId) ??
    document.junctions.find((junction) => junction.id === junctionId)?.position;
  const endsAt = (route: Route, junctionId: string) =>
    [route.start, routeEnd(route)].some(
      (end) => end.kind === "junction" && end.junctionId === junctionId,
    );
  const otherJunction = (route: Route, junctionId: string) => {
    const ends = [route.start, routeEnd(route)];
    const other = ends.find(
      (end) => !(end.kind === "junction" && end.junctionId === junctionId),
    );
    return other?.kind === "junction" ? other.junctionId : undefined;
  };
  const slides = new Map<string, Point>();
  const routes = proposal.routes.map((item) => {
    const route = document.routes.find(({ id }) => id === item.routeId);
    if (!route || route.presentation === "power-rail" || !item.waypoints.length)
      return item;
    for (const side of ["start", "end"] as const) {
      const end = side === "start" ? route.start : routeEnd(route);
      if (end.kind !== "junction" || slides.has(end.junctionId)) continue;
      const junction = at(end.junctionId);
      if (!junction) continue;
      const incident = document.routes.filter((candidate) =>
        endsAt(candidate, end.junctionId),
      );
      const rails = incident.filter(
        (candidate) => candidate.presentation === "power-rail",
      );
      if (!rails.length || incident.length !== rails.length + 1) continue;
      const neighbours = rails.flatMap((rail) => {
        const id = otherJunction(rail, end.junctionId);
        const point = id ? at(id) : undefined;
        return point ? [point] : [];
      });
      if (neighbours.length !== rails.length) continue;
      const horizontal = neighbours.every((point) => point.y === junction.y);
      const vertical = neighbours.every((point) => point.x === junction.x);
      if (horizontal === vertical) continue;
      const leg = side === "start" ? 0 : item.waypoints.length - 1;
      const next = item.waypoints[leg]!;
      const onLine = horizontal ? next.y === junction.y : next.x === junction.x;
      if (!onLine || (next.x === junction.x && next.y === junction.y)) continue;
      // The Junction stays strictly between its rail neighbours.
      const along = (point: Point) => (horizontal ? point.x : point.y);
      const from = along(junction);
      const to = along(next);
      if (
        neighbours.some(
          (point) =>
            Math.sign(along(point) - from) === Math.sign(to - from) &&
            Math.abs(along(point) - from) <= Math.abs(to - from),
        )
      )
        continue;
      slides.set(end.junctionId, { x: next.x, y: next.y });
      const waypoints = item.waypoints.filter((_, index) => index !== leg);
      const segmentModes =
        side === "start"
          ? item.segmentModes.slice(1)
          : item.segmentModes.slice(0, -1);
      item = { ...item, waypoints, segmentModes };
      if (!item.waypoints.length) break;
    }
    return item;
  });
  if (!slides.size) return proposal;
  const junctions: JunctionMoveProposal[] = [
    ...proposal.junctions.filter((move) => !slides.has(move.junctionId)),
    ...[...slides].map(([junctionId, position]) => ({ junctionId, position })),
  ];
  return { ...proposal, routes, junctions };
}

/**
 * The same at a transaction's end, for every changed wire however it was
 * reshaped (a part moved under the rail, a wire dragged, an Agent edit):
 * the draft's tap Junctions slide and their wires lose the hidden leg.
 */
export function slideDraftTapsOffRails(
  draft: SchematicDocument,
  editedRouteIds: ReadonlySet<string>,
  changedRouteIds: Set<string>,
  changedObjectIds: Set<string>,
): boolean {
  const routes = draft.routes.filter(
    (route) =>
      editedRouteIds.has(route.id) &&
      route.presentation !== "power-rail" &&
      route.legs.length > 1,
  );
  if (!routes.length) return false;
  const slid = slideTapsOffRails(draft, {
    routes: routes.map((route) => ({
      routeId: route.id,
      waypoints: routeBends(route),
      segmentModes: routeModes(route),
    })),
    junctions: [],
  });
  if (!slid.junctions.length) return false;
  for (const { junctionId, position } of slid.junctions) {
    const index = draft.junctions.findIndex(({ id }) => id === junctionId);
    draft.junctions[index] = { ...draft.junctions[index]!, position };
    changedObjectIds.add(junctionId);
  }
  for (const proposal of slid.routes) {
    const index = draft.routes.findIndex(({ id }) => id === proposal.routeId);
    const route = draft.routes[index]!;
    if (proposal.waypoints.length === routeBends(route).length) continue;
    draft.routes[index] = rebuildRoutePath(
      route,
      route.start,
      routeEnd(route),
      proposal.waypoints,
      proposal.segmentModes,
      "route-edit",
    );
    changedRouteIds.add(route.id);
    changedObjectIds.add(route.id);
  }
  return true;
}
