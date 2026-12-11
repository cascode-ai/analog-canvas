// A tap wire never runs along its power rail (#2890, #2809).
import {
  deriveDocumentContactEvidence,
  derivePowerRailComponent,
  resolveEndpointConnection,
  type PowerRailComponent,
} from "@icm/derived";
import {
  createRoutePath,
  routeBends,
  routeEnd,
  routeModes,
  type Point,
  type RouteEndpoint,
  type SchematicDocument,
  type VisualAnchor,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

import { rebuildRoutePath } from "./route-leg-mutation.js";
import {
  captureNetLabelRouteAnchors,
  captureRouteMarkerAnchors,
} from "./transaction-route-annotations.js";
import {
  remapNetLabelsAfterSplit,
  remapRouteMarkersAfterSplit,
} from "./transaction-route-annotation-follow.js";
import { retargetConnectivityEvidenceOwner } from "./transaction-connectivity.js";

import type {
  JunctionMoveProposal,
  WireSegmentDragProposal,
} from "./route-operations.js";

type Route = SchematicDocument["routes"][number];
type Junction = SchematicDocument["junctions"][number];

export interface StraightPowerRailAxis {
  readonly component: PowerRailComponent;
  readonly railRouteSet: ReadonlySet<string>;
  readonly railJunctions: readonly Junction[];
  readonly sortedJunctions: readonly Junction[];
  readonly horizontal: boolean;
  readonly fixedCoord: number;
  readonly along: (point: Point) => number;
  readonly makePoint: (coord: number) => Point;
}

export function resolveStraightPowerRailAxis(
  document: SchematicDocument,
  seedRouteId: string,
): StraightPowerRailAxis | null {
  const component = derivePowerRailComponent(document, seedRouteId);
  if (!component || component.junctionIds.length < 2) return null;
  const routesById = new Map(document.routes.map((r) => [r.id, r]));
  const railRoutes = component.routeIds.flatMap((id) => {
    const found = routesById.get(id);
    return found ? [found] : [];
  });
  if (
    railRoutes.length !== component.routeIds.length ||
    railRoutes.some(
      (r) =>
        r.start.kind !== "junction" ||
        routeEnd(r).kind !== "junction" ||
        routeBends(r).length > 0,
    )
  ) {
    return null;
  }
  const junctionsById = new Map(document.junctions.map((j) => [j.id, j]));
  const railJunctions = component.junctionIds.flatMap((id) => {
    const found = junctionsById.get(id);
    return found ? [found] : [];
  });
  if (railJunctions.length !== component.junctionIds.length) return null;
  const firstPos = railJunctions[0]?.position;
  if (!firstPos) return null;
  const horizontal = railJunctions.every((j) => j.position.y === firstPos.y);
  const vertical = railJunctions.every((j) => j.position.x === firstPos.x);
  if (horizontal === vertical) return null;
  const fixedCoord = horizontal ? firstPos.y : firstPos.x;
  const along = (point: Point) => (horizontal ? point.x : point.y);
  const makePoint = (coord: number): Point =>
    horizontal ? { x: coord, y: fixedCoord } : { x: fixedCoord, y: coord };
  const sortedJunctions = [...railJunctions].sort(
    (left, right) => along(left.position) - along(right.position),
  );
  if (
    railRoutes.length !== sortedJunctions.length - 1 ||
    sortedJunctions.some((j, idx) => {
      const prev = idx > 0 ? sortedJunctions[idx - 1] : undefined;
      return prev !== undefined && along(prev.position) >= along(j.position);
    })
  ) {
    return null;
  }
  const orderById = new Map(sortedJunctions.map((j, idx) => [j.id, idx]));
  for (const r of railRoutes) {
    const e = routeEnd(r);
    if (r.start.kind !== "junction" || e.kind !== "junction") return null;
    const iStart = orderById.get(r.start.junctionId);
    const iEnd = orderById.get(e.junctionId);
    if (
      iStart === undefined ||
      iEnd === undefined ||
      Math.abs(iStart - iEnd) !== 1
    ) {
      return null;
    }
  }
  return {
    component,
    railRouteSet: new Set(component.routeIds),
    railJunctions,
    sortedJunctions,
    horizontal,
    fixedCoord,
    along,
    makePoint,
  };
}

function endsAtJunction(route: Route, junctionId: string): boolean {
  return [route.start, routeEnd(route)].some(
    (end) => end.kind === "junction" && end.junctionId === junctionId,
  );
}

function otherJunctionOf(route: Route, junctionId: string): string | undefined {
  const ends = [route.start, routeEnd(route)];
  const other = ends.find(
    (end) => !(end.kind === "junction" && end.junctionId === junctionId),
  );
  return other?.kind === "junction" ? other.junctionId : undefined;
}

function nextUniqueId(used: ReadonlySet<string>, prefix: string): string {
  if (!used.has(prefix)) return prefix;
  let counter = 2;
  while (used.has(`${prefix}-${counter}`)) counter += 1;
  return `${prefix}-${counter}`;
}

function anchorReferencesObject(anchor: VisualAnchor, id: string): boolean {
  return (
    (anchor.kind === "object" && anchor.objectId === id) ||
    (anchor.kind === "route" && anchor.routeId === id)
  );
}

function draftingReferencesId(draft: SchematicDocument, id: string): boolean {
  for (const obj of draft.drafting?.objects ?? []) {
    if (anchorReferencesObject(obj.anchor, id)) return true;
    if (
      obj.kind === "arrow" &&
      (anchorReferencesObject(obj.from, id) ||
        anchorReferencesObject(obj.to, id))
    ) {
      return true;
    }
    if (
      (obj.kind === "leader" || obj.kind === "callout") &&
      anchorReferencesObject(obj.target, id)
    ) {
      return true;
    }
  }
  return false;
}

function replaceGroupAndConstraintRefs(
  draft: SchematicDocument,
  sourceId: string,
  replacementIds: readonly string[],
  changedObjectIds: Set<string>,
): void {
  for (const owner of [...draft.layoutGroups, ...draft.constraints]) {
    if (!owner.objectIds.includes(sourceId)) continue;
    const next = [
      ...new Set(
        owner.objectIds.flatMap((id) =>
          id === sourceId ? [...replacementIds] : [id],
        ),
      ),
    ];
    if (next.join("\0") !== owner.objectIds.join("\0")) {
      owner.objectIds = next;
      changedObjectIds.add(owner.id);
    }
  }
}

function createStyledRailSegment(
  template: Route,
  id: string,
  startJunctionId: string,
  endJunctionId: string,
  mode: Route["legs"][number]["mode"],
): Route {
  return createRoutePath({
    id,
    netId: template.netId,
    start: { kind: "junction", junctionId: startJunctionId },
    end: { kind: "junction", junctionId: endJunctionId },
    bends: [],
    modes: [mode],
    presentation: "power-rail",
    ...(template.styleOverride
      ? { styleOverride: structuredClone(template.styleOverride) }
      : {}),
    ...(template.documentStyle
      ? { documentStyle: template.documentStyle }
      : {}),
  });
}

function collectPinContactJunctionIds(
  draft: SchematicDocument,
  resolver?: SymbolResolver,
): Set<string> {
  const result = new Set<string>();
  for (const junction of draft.junctions) {
    if (junction.contactAnchor) result.add(junction.id);
  }
  if (!resolver) return result;
  const contacts = deriveDocumentContactEvidence(draft, resolver).contacts;
  for (const contact of contacts) {
    if (!contact.endpoints.some((ep) => ep.kind === "terminal")) continue;
    for (const ep of contact.endpoints) {
      if (ep.kind === "junction") result.add(ep.junctionId);
    }
  }
  return result;
}

/**
 * A reshaped tap wire whose leg from its rail Junction lies on the rail's own
 * line hides inside the rail. Its Junction slides along the rail to where the
 * wire leaves the line, and that leg goes: the tap then meets the rail
 * square, as drawn. Preview-only proposals slide exclusive Junctions within
 * their immediate rail span; transaction commits further split, coalesce or
 * extend the Power Rail when needed (see {@link slideDraftTapsOffRails}).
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
  const slides = new Map<string, Point>();
  const routes = proposal.routes.map((item) => {
    const route = document.routes.find(({ id }) => id === item.routeId);
    if (!route || route.presentation === "power-rail" || !item.waypoints.length)
      return item;
    for (const side of ["start", "end"] as const) {
      const end = side === "start" ? route.start : routeEnd(route);
      if (end.kind !== "junction" || slides.has(end.junctionId)) continue;
      const junctionRecord = document.junctions.find(
        ({ id }) => id === end.junctionId,
      );
      if (junctionRecord?.contactAnchor) continue;
      const junction = at(end.junctionId);
      if (!junction) continue;
      const incident = document.routes.filter((candidate) =>
        endsAtJunction(candidate, end.junctionId),
      );
      const rails = incident.filter(
        (candidate) => candidate.presentation === "power-rail",
      );
      if (!rails.length || incident.length !== rails.length + 1) continue;
      const neighbours = rails.flatMap((rail) => {
        const id = otherJunctionOf(rail, end.junctionId);
        const point = id ? at(id) : undefined;
        return point ? [point] : [];
      });
      if (neighbours.length !== rails.length) continue;
      const horizontal = neighbours.every((point) => point.y === junction.y);
      const vertical = neighbours.every((point) => point.x === junction.x);
      if (horizontal === vertical) continue;
      const leg = side === "start" ? 0 : item.waypoints.length - 1;
      const next = item.waypoints[leg];
      if (!next) continue;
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

function coalesceUnownedDegreeTwoRailJunction(
  draft: SchematicDocument,
  junctionId: string,
  pinContactJunctionIds: ReadonlySet<string>,
  changedRouteIds: Set<string>,
  changedObjectIds: Set<string>,
  resolver?: SymbolResolver,
): void {
  const junctionIndex = draft.junctions.findIndex(
    ({ id }) => id === junctionId,
  );
  const junction =
    junctionIndex >= 0 ? draft.junctions[junctionIndex] : undefined;
  if (
    !junction ||
    junction.members ||
    junction.contactAnchor ||
    pinContactJunctionIds.has(junctionId) ||
    junction.styleOverride?.color
  ) {
    return;
  }
  const hasJunctionReferences =
    draft.annotations.some(
      (ann) =>
        ann.anchor.kind === "object" && ann.anchor.objectId === junctionId,
    ) ||
    draftingReferencesId(draft, junctionId) ||
    draft.layoutGroups.some((g) => g.objectIds.includes(junctionId)) ||
    draft.constraints.some((c) => c.objectIds.includes(junctionId)) ||
    (draft.connectivityEvidence ?? []).some(
      (ev) =>
        "owner" in ev &&
        "objectId" in ev.owner &&
        ev.owner.objectId === junctionId,
    );
  if (hasJunctionReferences) return;

  const incident = draft.routes.filter((candidate) =>
    endsAtJunction(candidate, junctionId),
  );
  if (
    incident.length !== 2 ||
    incident.some(
      (candidate) =>
        candidate.presentation !== "power-rail" ||
        Boolean(candidate.members) ||
        routeBends(candidate).length > 0 ||
        candidate.legs.some((leg) => leg.mode === "locked"),
    )
  ) {
    return;
  }
  const first = incident[0];
  const second = incident[1];
  if (!first || !second || first.netId !== second.netId) return;
  if (draftingReferencesId(draft, second.id)) return;
  if (
    !resolver &&
    draft.annotations.some(
      (ann) =>
        ann.anchor.kind === "route" &&
        (ann.anchor.routeId === first.id || ann.anchor.routeId === second.id),
    )
  ) {
    return;
  }
  const outerA = otherJunctionOf(first, junctionId);
  const outerB = otherJunctionOf(second, junctionId);
  if (!outerA || !outerB || outerA === outerB) return;
  const posA = draft.junctions.find((j) => j.id === outerA)?.position;
  const posB = draft.junctions.find((j) => j.id === outerB)?.position;
  if (!posA || !posB) return;
  const betweenHorizontal =
    posA.y === junction.position.y &&
    junction.position.y === posB.y &&
    ((posA.x < junction.position.x && junction.position.x < posB.x) ||
      (posB.x < junction.position.x && junction.position.x < posA.x));
  const betweenVertical =
    posA.x === junction.position.x &&
    junction.position.x === posB.x &&
    ((posA.y < junction.position.y && junction.position.y < posB.y) ||
      (posB.y < junction.position.y && junction.position.y < posA.y));
  if (!betweenHorizontal && !betweenVertical) return;

  const firstIndex = draft.routes.findIndex(({ id }) => id === first.id);
  if (firstIndex < 0) return;

  const sourceIds = new Set([first.id, second.id]);
  const markerAnchors = resolver
    ? captureRouteMarkerAnchors(draft, resolver, sourceIds)
    : [];
  const labelAnchors = resolver
    ? captureNetLabelRouteAnchors(draft, resolver, sourceIds)
    : [];

  draft.routes[firstIndex] = rebuildRoutePath(
    first,
    { kind: "junction", junctionId: outerA },
    { kind: "junction", junctionId: outerB },
    [],
    [first.legs[0]?.mode ?? "manual"],
    "coalesce",
  );
  draft.routes = draft.routes.filter(({ id }) => id !== second.id);
  draft.junctions = draft.junctions.filter(({ id }) => id !== junctionId);
  changedRouteIds.add(first.id);
  changedRouteIds.add(second.id);
  changedObjectIds.add(first.id);
  changedObjectIds.add(second.id);
  changedObjectIds.add(junctionId);

  if (resolver) {
    remapRouteMarkersAfterSplit(
      draft,
      resolver,
      markerAnchors,
      [first.id],
      changedObjectIds,
    );
    remapNetLabelsAfterSplit(
      draft,
      resolver,
      labelAnchors,
      [first.id],
      changedObjectIds,
    );
  }
  retargetConnectivityEvidenceOwner(
    draft,
    second.id,
    first.id,
    changedObjectIds,
  );
  replaceGroupAndConstraintRefs(draft, second.id, [first.id], changedObjectIds);
}

function ensureRailTapJunctionAt(options: {
  draft: SchematicDocument;
  axis: StraightPowerRailAxis;
  incidentRail: Route;
  oldJunctionId: string;
  routeId: string;
  targetPoint: Point;
  usedJunctionIds: Set<string>;
  usedRouteIds: Set<string>;
  pinContactJunctionIds: ReadonlySet<string>;
  changedRouteIds: Set<string>;
  changedObjectIds: Set<string>;
  movedJunctionIds?: Set<string> | undefined;
  resolver?: SymbolResolver | undefined;
}): { targetJunctionId: string; primaryRailId: string } | null {
  const {
    draft,
    axis,
    incidentRail,
    oldJunctionId,
    routeId,
    targetPoint,
    usedJunctionIds,
    usedRouteIds,
    pinContactJunctionIds,
    changedRouteIds,
    changedObjectIds,
    movedJunctionIds,
    resolver,
  } = options;
  const { along, railJunctions, sortedJunctions, railRouteSet } = axis;
  const minJunction = sortedJunctions[0];
  const maxJunction = sortedJunctions[sortedJunctions.length - 1];
  if (!minJunction || !maxJunction) return null;

  const coincident = railJunctions.find(
    (j) => j.position.x === targetPoint.x && j.position.y === targetPoint.y,
  );
  if (coincident) {
    const seg =
      draft.routes.find(
        (r) => railRouteSet.has(r.id) && endsAtJunction(r, coincident.id),
      ) ?? incidentRail;
    return { targetJunctionId: coincident.id, primaryRailId: seg.id };
  }

  const nextCoord = along(targetPoint);
  if (
    nextCoord > along(minJunction.position) &&
    nextCoord < along(maxJunction.position)
  ) {
    const spanningRail = draft.routes.find((candidate) => {
      if (!railRouteSet.has(candidate.id)) return false;
      const s = candidate.start;
      const e = routeEnd(candidate);
      if (s.kind !== "junction" || e.kind !== "junction") return false;
      const js = draft.junctions.find((j) => j.id === s.junctionId);
      const je = draft.junctions.find((j) => j.id === e.junctionId);
      if (!js || !je) return false;
      const lo = Math.min(along(js.position), along(je.position));
      const hi = Math.max(along(js.position), along(je.position));
      return nextCoord > lo && nextCoord < hi;
    });
    if (
      !spanningRail ||
      spanningRail.legs.some((l) => l.mode === "locked") ||
      draftingReferencesId(draft, spanningRail.id)
    ) {
      return null;
    }
    const spanSource = new Set([spanningRail.id]);
    const markerAnchors = resolver
      ? captureRouteMarkerAnchors(draft, resolver, spanSource)
      : [];
    const labelAnchors = resolver
      ? captureNetLabelRouteAnchors(draft, resolver, spanSource)
      : [];

    const newJunctionId = nextUniqueId(usedJunctionIds, `${oldJunctionId}-tap`);
    usedJunctionIds.add(newJunctionId);
    draft.junctions.push({
      id: newJunctionId,
      netId: spanningRail.netId,
      position: { x: targetPoint.x, y: targetPoint.y },
      role: "branch",
    });
    const spanIndex = draft.routes.findIndex(
      ({ id }) => id === spanningRail.id,
    );
    const spanEnd = routeEnd(spanningRail);
    if (spanIndex < 0 || spanEnd.kind !== "junction") return null;
    const mode = spanningRail.legs[0]?.mode ?? "manual";
    draft.routes[spanIndex] = rebuildRoutePath(
      spanningRail,
      spanningRail.start,
      { kind: "junction", junctionId: newJunctionId },
      [],
      [mode],
      "split",
    );
    const secondRailId = nextUniqueId(usedRouteIds, `${spanningRail.id}-tap`);
    usedRouteIds.add(secondRailId);
    draft.routes.push(
      createStyledRailSegment(
        spanningRail,
        secondRailId,
        newJunctionId,
        spanEnd.junctionId,
        mode,
      ),
    );
    changedObjectIds.add(newJunctionId);
    changedObjectIds.add(spanningRail.id);
    changedObjectIds.add(secondRailId);
    changedRouteIds.add(spanningRail.id);
    changedRouteIds.add(secondRailId);
    movedJunctionIds?.add(newJunctionId);
    if (resolver) {
      remapRouteMarkersAfterSplit(
        draft,
        resolver,
        markerAnchors,
        [spanningRail.id, secondRailId],
        changedObjectIds,
      );
      remapNetLabelsAfterSplit(
        draft,
        resolver,
        labelAnchors,
        [spanningRail.id, secondRailId],
        changedObjectIds,
      );
    }
    replaceGroupAndConstraintRefs(
      draft,
      spanningRail.id,
      [spanningRail.id, secondRailId],
      changedObjectIds,
    );
    return { targetJunctionId: newJunctionId, primaryRailId: spanningRail.id };
  }

  const outerJunction =
    nextCoord < along(minJunction.position) ? minJunction : maxJunction;
  const outerRail =
    draft.routes.find(
      (candidate) =>
        railRouteSet.has(candidate.id) &&
        endsAtJunction(candidate, outerJunction.id),
    ) ?? incidentRail;
  if (outerRail.legs.some((l) => l.mode === "locked")) return null;
  const hasLockedOuterPowerLabel = draft.annotations.some(
    (ann) =>
      ann.kind === "power-label" &&
      ann.locked &&
      ann.anchor.kind === "object" &&
      ann.anchor.objectId === outerJunction.id,
  );
  if (hasLockedOuterPowerLabel) return null;
  const otherNonRailOnOuter =
    pinContactJunctionIds.has(outerJunction.id) ||
    draft.routes.some(
      (candidate) =>
        candidate.id !== routeId &&
        !railRouteSet.has(candidate.id) &&
        endsAtJunction(candidate, outerJunction.id),
    );
  if (!otherNonRailOnOuter) {
    const outerIndex = draft.junctions.findIndex(
      ({ id }) => id === outerJunction.id,
    );
    if (outerIndex < 0) return null;
    draft.junctions[outerIndex] = {
      ...outerJunction,
      position: { x: targetPoint.x, y: targetPoint.y },
    };
    changedObjectIds.add(outerJunction.id);
    movedJunctionIds?.add(outerJunction.id);
    return { targetJunctionId: outerJunction.id, primaryRailId: outerRail.id };
  }

  const newJunctionId = nextUniqueId(
    usedJunctionIds,
    `${outerJunction.id}-ext`,
  );
  usedJunctionIds.add(newJunctionId);
  draft.junctions.push({
    id: newJunctionId,
    netId: outerJunction.netId,
    position: { x: targetPoint.x, y: targetPoint.y },
    role: "route-anchor",
  });
  const extRailId = nextUniqueId(usedRouteIds, `${outerRail.id}-ext`);
  usedRouteIds.add(extRailId);
  draft.routes.push(
    createStyledRailSegment(
      outerRail,
      extRailId,
      outerJunction.id,
      newJunctionId,
      outerRail.legs[0]?.mode ?? "manual",
    ),
  );
  draft.annotations = draft.annotations.map((ann) => {
    if (
      ann.kind === "power-label" &&
      ann.anchor.kind === "object" &&
      ann.anchor.objectId === outerJunction.id
    ) {
      changedObjectIds.add(ann.id);
      return {
        ...ann,
        anchor: { ...ann.anchor, objectId: newJunctionId },
      };
    }
    return ann;
  });
  changedObjectIds.add(newJunctionId);
  changedObjectIds.add(extRailId);
  changedRouteIds.add(extRailId);
  movedJunctionIds?.add(newJunctionId);
  return { targetJunctionId: newJunctionId, primaryRailId: extRailId };
}

/**
 * At a transaction's end, for every changed wire however it was reshaped (a
 * part moved under the rail, a wire dragged past a neighbor tap or rail end,
 * a shared tap junction, a 1-leg collinear wire, or an Agent edit): absorb any
 * hidden leg running collinearly along its same-Net Power Rail so the tap meets
 * the rail square.
 */
export function slideDraftTapsOffRails(
  draft: SchematicDocument,
  editedRouteIds: ReadonlySet<string>,
  changedRouteIds: Set<string>,
  changedObjectIds: Set<string>,
  movedJunctionIds?: Set<string>,
  resolver?: SymbolResolver,
): boolean {
  const candidates = draft.routes.filter(
    (route) =>
      editedRouteIds.has(route.id) &&
      (route.presentation ?? "wire") === "wire" &&
      !route.members,
  );
  if (!candidates.length) return false;

  let changed = false;
  const multiLegCandidates = candidates.filter(
    (route) => route.legs.length > 1,
  );
  if (multiLegCandidates.length > 0) {
    const slid = slideTapsOffRails(draft, {
      routes: multiLegCandidates.map((route) => ({
        routeId: route.id,
        waypoints: routeBends(route),
        segmentModes: routeModes(route),
      })),
      junctions: [],
    });
    if (slid.junctions.length > 0) {
      changed = true;
      for (const { junctionId, position } of slid.junctions) {
        const index = draft.junctions.findIndex(({ id }) => id === junctionId);
        const current = index >= 0 ? draft.junctions[index] : undefined;
        if (!current) continue;
        draft.junctions[index] = { ...current, position };
        changedObjectIds.add(junctionId);
        movedJunctionIds?.add(junctionId);
      }
      for (const proposal of slid.routes) {
        const index = draft.routes.findIndex(
          ({ id }) => id === proposal.routeId,
        );
        const route = index >= 0 ? draft.routes[index] : undefined;
        if (!route || proposal.waypoints.length === routeBends(route).length)
          continue;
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
    }
  }

  const usedJunctionIds = new Set(draft.junctions.map((j) => j.id));
  const usedRouteIds = new Set(draft.routes.map((r) => r.id));
  let pinContactJunctionIds = collectPinContactJunctionIds(draft, resolver);

  // Second pass: absorb collinear tap legs (including 1-leg wires) that cross
  // neighbouring rail taps, detach from shared tap junctions, or extend past a
  // Power Rail's end.
  for (const routeId of editedRouteIds) {
    let routeIndex = draft.routes.findIndex(({ id }) => id === routeId);
    let route = routeIndex >= 0 ? draft.routes[routeIndex] : undefined;
    if (
      !route ||
      (route.presentation ?? "wire") !== "wire" ||
      route.members ||
      route.legs.some((leg) => leg.mode === "locked")
    ) {
      continue;
    }

    for (const side of ["start", "end"] as const) {
      routeIndex = draft.routes.findIndex(({ id }) => id === routeId);
      route = routeIndex >= 0 ? draft.routes[routeIndex] : undefined;
      if (!route) break;

      const endpoint: RouteEndpoint =
        side === "start" ? route.start : routeEnd(route);
      if (endpoint.kind !== "junction") continue;
      const oldJunctionId = endpoint.junctionId;
      const oldJunction = draft.junctions.find(
        ({ id }) => id === oldJunctionId,
      );
      if (!oldJunction) continue;

      const incidentRail = draft.routes.find(
        (candidate) =>
          candidate.presentation === "power-rail" &&
          candidate.netId === route?.netId &&
          endsAtJunction(candidate, oldJunctionId),
      );
      if (!incidentRail) continue;

      const axis = resolveStraightPowerRailAxis(draft, incidentRail.id);
      if (!axis) continue;

      const bends = routeBends(route);
      const modes = routeModes(route);

      if (bends.length === 0) {
        // 1-leg wire: absorb only when its far endpoint also lies on the rail's line.
        if (draftingReferencesId(draft, route.id)) continue;
        const otherEnd: RouteEndpoint =
          side === "start" ? routeEnd(route) : route.start;
        const otherPoint =
          otherEnd.kind === "junction"
            ? draft.junctions.find((j) => j.id === otherEnd.junctionId)
                ?.position
            : resolver
              ? resolveEndpointConnection(draft, resolver, otherEnd)
                  ?.contactPoint
              : undefined;
        if (!otherPoint) continue;
        const onLine = axis.horizontal
          ? otherPoint.y === axis.fixedCoord
          : otherPoint.x === axis.fixedCoord;
        if (
          !onLine ||
          (otherPoint.x === oldJunction.position.x &&
            otherPoint.y === oldJunction.position.y)
        ) {
          continue;
        }
        if (otherEnd.kind === "junction") {
          const mergeCandidate = draft.junctions.find(
            (j) => j.id === otherEnd.junctionId,
          );
          const alreadyOnRail = axis.railJunctions.some(
            (j) => j.id === otherEnd.junctionId,
          );
          if (
            draftingReferencesId(draft, otherEnd.junctionId) ||
            (!alreadyOnRail &&
              (!mergeCandidate ||
                Boolean(mergeCandidate.members) ||
                Boolean(mergeCandidate.contactAnchor) ||
                Boolean(mergeCandidate.styleOverride?.color)))
          ) {
            continue;
          }
        }
        const tap = ensureRailTapJunctionAt({
          draft,
          axis,
          incidentRail,
          oldJunctionId,
          routeId,
          targetPoint: otherPoint,
          usedJunctionIds,
          usedRouteIds,
          pinContactJunctionIds,
          changedRouteIds,
          changedObjectIds,
          movedJunctionIds,
          resolver,
        });
        if (!tap) continue;

        const { targetJunctionId, primaryRailId } = tap;
        const removedSource = new Set([routeId]);
        const markerAnchors = resolver
          ? captureRouteMarkerAnchors(draft, resolver, removedSource)
          : [];
        const labelAnchors = resolver
          ? captureNetLabelRouteAnchors(draft, resolver, removedSource)
          : [];

        draft.routes = draft.routes.filter(({ id }) => id !== routeId);
        changedRouteIds.add(routeId);
        changedObjectIds.add(routeId);
        changed = true;

        if (
          otherEnd.kind === "junction" &&
          otherEnd.junctionId !== targetJunctionId
        ) {
          const mergeJunctionId = otherEnd.junctionId;
          draft.routes = draft.routes.map((candidate) => {
            const s = candidate.start;
            const e = routeEnd(candidate);
            const swapStart =
              s.kind === "junction" && s.junctionId === mergeJunctionId;
            const swapEnd =
              e.kind === "junction" && e.junctionId === mergeJunctionId;
            if (!swapStart && !swapEnd) return candidate;
            changedRouteIds.add(candidate.id);
            changedObjectIds.add(candidate.id);
            return rebuildRoutePath(
              candidate,
              swapStart
                ? { kind: "junction", junctionId: targetJunctionId }
                : s,
              swapEnd ? { kind: "junction", junctionId: targetJunctionId } : e,
              routeBends(candidate),
              routeModes(candidate),
              "route-edit",
            );
          });
          draft.annotations = draft.annotations.map((ann) => {
            if (
              ann.anchor.kind === "object" &&
              ann.anchor.objectId === mergeJunctionId
            ) {
              changedObjectIds.add(ann.id);
              return {
                ...ann,
                anchor: { ...ann.anchor, objectId: targetJunctionId },
              };
            }
            return ann;
          });
          retargetConnectivityEvidenceOwner(
            draft,
            mergeJunctionId,
            targetJunctionId,
            changedObjectIds,
          );
          replaceGroupAndConstraintRefs(
            draft,
            mergeJunctionId,
            [targetJunctionId],
            changedObjectIds,
          );
          draft.junctions = draft.junctions.filter(
            ({ id }) => id !== mergeJunctionId,
          );
          changedObjectIds.add(mergeJunctionId);
        } else if (otherEnd.kind === "terminal") {
          pinContactJunctionIds.add(targetJunctionId);
        }

        if (resolver) {
          remapRouteMarkersAfterSplit(
            draft,
            resolver,
            markerAnchors,
            [primaryRailId],
            changedObjectIds,
          );
          remapNetLabelsAfterSplit(
            draft,
            resolver,
            labelAnchors,
            [primaryRailId],
            changedObjectIds,
          );
        }
        retargetConnectivityEvidenceOwner(
          draft,
          routeId,
          primaryRailId,
          changedObjectIds,
        );
        replaceGroupAndConstraintRefs(
          draft,
          routeId,
          [primaryRailId],
          changedObjectIds,
        );
        if (oldJunctionId !== targetJunctionId) {
          coalesceUnownedDegreeTwoRailJunction(
            draft,
            oldJunctionId,
            pinContactJunctionIds,
            changedRouteIds,
            changedObjectIds,
            resolver,
          );
        }
        pinContactJunctionIds = collectPinContactJunctionIds(draft, resolver);
        break;
      }

      const leg = side === "start" ? 0 : bends.length - 1;
      const next = bends[leg];
      if (!next) continue;

      const onLine = axis.horizontal
        ? next.y === axis.fixedCoord
        : next.x === axis.fixedCoord;
      if (
        !onLine ||
        (next.x === oldJunction.position.x && next.y === oldJunction.position.y)
      ) {
        continue;
      }

      const tap = ensureRailTapJunctionAt({
        draft,
        axis,
        incidentRail,
        oldJunctionId,
        routeId,
        targetPoint: next,
        usedJunctionIds,
        usedRouteIds,
        pinContactJunctionIds,
        changedRouteIds,
        changedObjectIds,
        movedJunctionIds,
        resolver,
      });
      if (!tap) continue;

      const { targetJunctionId } = tap;
      const nextBends = bends.filter((_, index) => index !== leg);
      const nextModes = side === "start" ? modes.slice(1) : modes.slice(0, -1);
      const newEndpoint: RouteEndpoint = {
        kind: "junction",
        junctionId: targetJunctionId,
      };
      routeIndex = draft.routes.findIndex(({ id }) => id === routeId);
      const latestRoute =
        routeIndex >= 0 ? draft.routes[routeIndex] : undefined;
      if (!latestRoute) break;
      draft.routes[routeIndex] = rebuildRoutePath(
        latestRoute,
        side === "start" ? newEndpoint : latestRoute.start,
        side === "end" ? newEndpoint : routeEnd(latestRoute),
        nextBends,
        nextModes,
        "route-edit",
      );
      changedRouteIds.add(routeId);
      changedObjectIds.add(routeId);
      changed = true;

      if (oldJunctionId !== targetJunctionId) {
        coalesceUnownedDegreeTwoRailJunction(
          draft,
          oldJunctionId,
          pinContactJunctionIds,
          changedRouteIds,
          changedObjectIds,
          resolver,
        );
      }
      pinContactJunctionIds = collectPinContactJunctionIds(draft, resolver);
    }
  }

  return changed;
}
