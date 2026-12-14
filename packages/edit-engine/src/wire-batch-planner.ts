import {
  deriveNetConnectivityContext,
  endpointKey,
  intersectSegments,
  pointOnSegment,
  resolveEndpointConnection,
  resolveRouteGeometry,
  samePoint,
  type ResolvedDocumentLogicalNets,
} from "@icm/derived";
import {
  electricalConnectionGrid,
  routeEnd,
  routeEndpoints,
  routeElectricalConnections,
  junctionElectricalEndpoints,
  type Point,
  type RouteEndpoint,
  type SchematicDocument,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";
import { executeTransaction, type SchematicEdit } from "./transaction.js";
import { routeIsProtected } from "./transaction-routing.js";
import {
  defaultBoundMosBody,
  proposeWireIntent,
  type WireIntent,
} from "./wire-intent-planner.js";
import { createContactPlanningDraft } from "./contact-planning-draft.js";
import { createRouteClearance } from "./route-clearance.js";
import {
  createBatchClearanceState,
  terminalMemberKey,
  terminalPinKey,
  type BatchClearanceState,
} from "./wire-batch-clearance-state.js";
import {
  AMBIGUOUS_WIRE_CROSSING,
  NO_WIRE_AT,
  onWireGrid,
  resolveWireIntentTarget,
  wireTargetReference,
} from "./wire-intent-target.js";

/** What a wire batch's plan says beside its edits, for the receipt. */
export interface WirePlanNote {
  readonly wireIndex?: number;
  readonly routeId?: string;
  readonly code: string;
  readonly message: string;
  readonly objectIds: readonly string[];
}

type PlanningNote = Omit<WirePlanNote, "message" | "wireIndex"> & {
  text: string;
};

function wireGridRefusal(
  document: SchematicDocument,
  intent: WireIntent,
): string | undefined {
  const grid = electricalConnectionGrid(document.presentation.grid);
  for (const [index, point] of (intent.waypoints ?? []).entries())
    if (!onWireGrid(document, point))
      return `via[${index}] (${point.x}, ${point.y}) is off the wire grid ${grid}`;
  for (const [side, anchor] of [
    ["from", intent.from],
    ["to", intent.to],
  ] as const)
    if (anchor.kind === "free" && !onWireGrid(document, anchor.point))
      return `${side} point (${anchor.point.x}, ${anchor.point.y}) is off the wire grid ${grid}`;
}

function addTapHint(
  message: string,
  document: SchematicDocument,
  resolver: SymbolResolver,
  intent: WireIntent,
): string {
  for (const [anchor, other] of [
    [intent.from, intent.to],
    [intent.to, intent.from],
  ] as const) {
    if (anchor.kind !== "free") continue;
    const { x, y } = anchor.point;
    const tap = resolveWireIntentTarget(
      document,
      resolver,
      { kind: "wire-at", point: anchor.point },
      other,
    );
    if (typeof tap !== "string")
      return `${message}. To join the conductor at (${x}, ${y}), use {kind:"wire-at",point:{x:${x},y:${y}}}`;
    if (tap.startsWith(AMBIGUOUS_WIRE_CROSSING))
      return `${message}. Use wire-at on the intended conductor away from the crossing at (${x}, ${y})`;
  }
  return message;
}

/** A wire's end as its intent names it, to say which wire a refusal is. */
function anchorText(
  document: SchematicDocument,
  anchor: WireIntent["from"],
): string {
  const at = (point: Point) => `(${point.x}, ${point.y})`;
  switch (anchor.kind) {
    case "endpoint": {
      const endpoint = anchor.endpoint;
      if (endpoint.kind === "junction")
        return `Junction ${endpoint.junctionId}`;
      const reference = document.instances.find(
        (instance) => instance.id === endpoint.instanceId,
      )?.reference;
      return `${reference ?? endpoint.instanceId}.${endpoint.pinName}`;
    }
    case "route-segment":
      return `Route ${anchor.routeId} at ${at(anchor.point)}`;
    case "net":
      return `Net ${anchor.net}`;
    case "wire-at":
    case "free":
      return at(anchor.point);
  }
}

/** The receipt's word that a wire-at point off the tap grid was moved. */
function snappedTapNote(
  document: SchematicDocument,
  resolver: SymbolResolver,
  requested: WireIntent["from"],
  resolved: Exclude<WireIntent["from"], { kind: "net" | "wire-at" }>,
): PlanningNote[] {
  if (requested.kind !== "wire-at" || onWireGrid(document, requested.point))
    return [];
  const landing =
    resolved.kind === "endpoint"
      ? resolveEndpointConnection(document, resolver, resolved.endpoint)
          ?.gridLanding
      : resolved.point;
  const at = (point: Point) => `(${point.x}, ${point.y})`;
  const grid = electricalConnectionGrid(document.presentation.grid);
  return [
    {
      code: "TAP_SNAPPED",
      text: `wire-at ${at(requested.point)} is off the ${grid}-unit tap grid and resolves to ${landing ? at(landing) : "the nearest grid point"}`,
      objectIds: resolved.kind === "route-segment" ? [resolved.routeId] : [],
    },
  ];
}

function tapRefusal(message: string, taps: readonly PlanningNote[]): string {
  return [...taps.map(({ text }) => text), message].join(". ");
}

/**
 * A drawn path from landing to landing, as the clearance check reads one: the
 * lead from a pin's contact to its landing is the pin's own, as a hidden MOS
 * body's is out of the channel. Read from the contact, a body wire passed
 * through its own part, so one given via points was refused (#1514).
 */
function fromLandings(
  document: SchematicDocument,
  resolver: SymbolResolver,
  points: readonly Point[],
  ends: readonly (RouteEndpoint | undefined)[],
): Point[] {
  const trim = (path: Point[], end: RouteEndpoint | undefined) => {
    const connection =
      end && resolveEndpointConnection(document, resolver, end);
    if (
      !connection ||
      path.length < 2 ||
      samePoint(connection.contactPoint, connection.gridLanding) ||
      !samePoint(path[0]!, connection.contactPoint) ||
      !pointOnSegment(connection.gridLanding, path[0]!, path[1]!)
    )
      return path;
    return samePoint(connection.gridLanding, path[1]!)
      ? path.slice(1)
      : [connection.gridLanding, ...path.slice(1)];
  };
  return trim(trim([...points], ends[0]).reverse(), ends[1]).reverse();
}

/**
 * A wire that keeps clear of what it must not touch (#1257): another Net's
 * pin, a part's body or drawing, another Net's wire. Any of those would read
 * as a connection the netlist does not have. It leaves a pin or a Junction
 * for another, for a Net (the conductor the selector resolves to), for a tap
 * on a wire or for an open end. Only a wire between two endpoints used to be
 * checked: one to a Net was drawn straight through four transistors of an
 * OTA to reach its bias Net. The planner's own path is kept when it is
 * clear. Otherwise a wire with no via points takes the cheapest clear path,
 * and one with via points, which the caller chose, is refused with what it
 * would meet, where, and what to send instead.
 */
function keepClear(
  document: SchematicDocument,
  resolver: SymbolResolver,
  intent: WireIntent,
  say: (note: PlanningNote) => void = () => {},
  batchState?: BatchClearanceState,
): WireIntent | string {
  const from = resolveWireIntentTarget(
    document,
    resolver,
    intent.from,
    wireTargetReference(intent.waypoints, "from", intent.to),
  );
  if (typeof from === "string") return intent;
  const to = resolveWireIntentTarget(
    document,
    resolver,
    intent.to,
    wireTargetReference(intent.waypoints, "to", from),
  );
  if (typeof to === "string") return intent;
  // A wire drawn between points alone is drawn where it is asked: it may
  // end on another wire to join it.
  if (from.kind !== "endpoint" && to.kind !== "endpoint") return intent;
  const resolved = { ...intent, from, to };
  const planned = proposeWireIntent(document, resolver, resolved);
  if (typeof planned === "string") return intent;
  const path = planned.edits.find((edit) => edit.kind === "set_route_path");
  if (!path) return intent;
  // A tap's Junction exists only once the planned edits apply.
  let points = resolveRouteGeometry(document, resolver, path.route)?.centerline;
  if (!points) {
    const canFastResolve = planned.edits.every((edit) => {
      if (edit.kind === "add_junction") {
        if (edit.contactAnchor) return false;
        const duplicate = batchState
          ? batchState.junctionsById.has(edit.junctionId)
          : document.junctions.some((j) => j.id === edit.junctionId);
        if (duplicate) return false;
        if (edit.split) {
          const splitRoute = batchState
            ? batchState.routesById.get(edit.split.routeId)
            : document.routes.find((r) => r.id === edit.split!.routeId);
          if (
            !splitRoute ||
            splitRoute.netId !== edit.netId ||
            routeIsProtected(splitRoute) ||
            !splitRoute.legs.some((leg) => leg.id === edit.split!.legId)
          ) {
            return false;
          }
        }
        return true;
      }
      if (edit.kind === "set_route_path") {
        const existing = batchState
          ? batchState.routesById.get(edit.route.id)
          : document.routes.find((r) => r.id === edit.route.id);
        return !existing || !routeIsProtected(existing);
      }
      return (
        edit.kind === "connect_endpoints" ||
        edit.kind === "merge_nets" ||
        edit.kind === "clear_mos_bulk_default" ||
        edit.kind === "remove_connectivity_evidence"
      );
    });
    if (canFastResolve) {
      const addedJunctions = planned.edits.flatMap((edit) =>
        edit.kind === "add_junction"
          ? [
              {
                id: edit.junctionId,
                netId: edit.netId,
                position: edit.position,
                ...(edit.members ? { members: edit.members } : {}),
                ...(edit.role ? { role: edit.role } : {}),
              },
            ]
          : [],
      );
      if (addedJunctions.length) {
        points = resolveRouteGeometry(
          {
            ...document,
            junctions: [...document.junctions, ...addedJunctions],
          },
          resolver,
          path.route,
        )?.centerline;
      }
    }
    if (!points) {
      const draft = createContactPlanningDraft(document, resolver);
      try {
        for (const edit of planned.edits) draft.apply(edit);
      } catch {
        return intent;
      }
      points = resolveRouteGeometry(
        draft.document,
        resolver,
        path.route,
      )?.centerline;
    }
  }
  if (!points) return intent;
  const context = batchState
    ? batchState.baseContext
    : deriveNetConnectivityContext(document, resolver);
  const logical = batchState
    ? batchState.getLogical(document)
    : context.logicalNetResolution;
  const ends = [from, to].map((anchor, index) =>
    anchor.kind === "endpoint"
      ? index === 0
        ? path.route.start
        : routeEnd(path.route)
      : undefined,
  );
  points = fromLandings(document, resolver, points, ends);
  const netsOf = (anchor: typeof from, side: "from" | "to"): string[] => {
    const selectedEndpoint =
      side === "from" ? path.route.start : routeEnd(path.route);
    const selectedIds = path.route.members
      ? new Set(
          path.route.members.map((member) =>
            side === "from" ? member.startMemberId : member.endMemberId,
          ),
        )
      : selectedEndpoint.memberId
        ? new Set([selectedEndpoint.memberId])
        : undefined;
    if (anchor.kind === "route-segment") {
      const route = batchState
        ? batchState.routesById.get(anchor.routeId)
        : document.routes.find((route) => route.id === anchor.routeId);
      const connections = route ? routeElectricalConnections(route) : [];
      return (
        selectedIds
          ? [...selectedIds].flatMap((id) =>
              connections.filter((connection) => connection.memberId === id),
            )
          : connections
      ).map(({ netId }) => logical.byBaseNetId.get(netId)?.id ?? netId);
    }
    if (anchor.kind !== "endpoint") return [];
    const endpoint = anchor.endpoint;
    const key = endpointKey(endpoint);
    const junction =
      endpoint.kind === "junction"
        ? batchState
          ? batchState.junctionsById.get(endpoint.junctionId)
          : document.junctions.find((item) => item.id === endpoint.junctionId)
        : undefined;
    if (selectedIds) {
      return [...selectedIds].flatMap((memberId) => {
        const memberEndpoint = { ...endpoint, memberId };
        const memberKey = endpointKey(memberEndpoint);
        const netId =
          endpoint.kind === "junction"
            ? junction?.members?.find((member) => member.id === memberId)?.netId
            : batchState
              ? (batchState.terminalMemberNetId.get(
                  terminalMemberKey(
                    endpoint.instanceId,
                    endpoint.pinName,
                    memberId,
                  ),
                ) ??
                batchState.routesByConnectionEndpointKey.get(memberKey)?.[0]
                  ?.netId)
              : (document.nets.find((net) =>
                  net.terminals.some(
                    (terminal) =>
                      terminal.instanceId === endpoint.instanceId &&
                      terminal.pinName === endpoint.pinName &&
                      terminal.memberId === memberId,
                  ),
                )?.id ??
                document.routes
                  .flatMap(routeElectricalConnections)
                  .find((connection) =>
                    connection.endpoints.some(
                      (end) => endpointKey(end) === memberKey,
                    ),
                  )?.netId);
        return netId ? [logical.byBaseNetId.get(netId)?.id ?? netId] : [];
      });
    }
    const netIds = [
      ...(endpoint.kind === "junction"
        ? (junction ? junctionElectricalEndpoints(junction) : []).map(
            (item) => item.netId,
          )
        : // A body on its Cell's default leaves it for the wire's Net.
          defaultBoundMosBody(document, endpoint)
          ? []
          : batchState
            ? [
                ...(batchState.terminalBaseNetIds.get(
                  terminalPinKey(endpoint.instanceId, endpoint.pinName),
                ) ?? []),
              ]
            : document.nets
                .filter((net) =>
                  net.terminals.some(
                    (terminal) =>
                      terminal.instanceId === endpoint.instanceId &&
                      terminal.pinName === endpoint.pinName,
                  ),
                )
                .map((net) => net.id)),
      // A wire an earlier connect of this batch ran to the pin is the pin's
      // own: its Net membership settles only at commit (#1304).
      ...(batchState
        ? (batchState.routesByConnectionEndpointKey.get(key) ?? []).map(
            (entry) => entry.netId,
          )
        : document.routes
            .flatMap(routeElectricalConnections)
            .filter((connection) =>
              connection.endpoints.some((end) => endpointKey(end) === key),
            )
            .map((connection) => connection.netId)),
    ];
    return netIds.flatMap((netId) =>
      netId ? [logical.byBaseNetId.get(netId)?.id ?? netId] : [],
    );
  };
  const nets = { from: netsOf(from, "from"), to: netsOf(to, "to") };
  const clearance = createRouteClearance(
    document,
    resolver,
    context,
    {
      logicalIds: new Set([...nets.from, ...nets.to]),
      signalWidth: path.route.members?.length ?? 1,
      routeContacts: [from, to].flatMap((anchor) =>
        anchor.kind === "route-segment"
          ? [{ routeId: anchor.routeId, point: anchor.point }]
          : [],
      ),
      endpointKeys: new Set(
        ends.flatMap((end) => (end ? [endpointKey(end)] : [])),
      ),
    },
    batchState
      ? { scene: batchState.scene, logicalNetResolution: logical }
      : undefined,
  );
  // Its own Net's wires: those on its ends' Nets, and those an earlier wire
  // of the batch joined to them, whose Nets settle only at commit. One that
  // ends on the path, or runs along it, the commit joins in a T; a crossing,
  // or a bend on the other's line, it leaves with no dot, an unmarked join.
  const own = new Set([...nets.from, ...nets.to]);
  const width = path.route.members?.length ?? 1;
  const reached = new Set(
    [from, to].flatMap((anchor) =>
      anchor.kind === "endpoint" ? [endpointKey(anchor.endpoint)] : [],
    ),
  );
  const ownRoutes = new Set<string>(
    [from, to].flatMap((anchor) =>
      anchor.kind === "route-segment" ? [anchor.routeId] : [],
    ),
  );
  if (batchState) {
    const queue: string[] = [...reached];
    const visitedKeys = new Set<string>(reached);
    const considerRoute = (routeId: string) => {
      if (ownRoutes.has(routeId)) return;
      const route = batchState.routesById.get(routeId);
      if (!route || (route.members?.length ?? 1) !== width) return;
      ownRoutes.add(routeId);
      for (const end of routeEndpoints(route)) {
        const key = endpointKey(end);
        if (!visitedKeys.has(key)) {
          visitedKeys.add(key);
          queue.push(key);
        }
      }
    };
    for (const logicalId of own) {
      const group = logical.byId.get(logicalId);
      const baseNetIds = group ? group.baseNetIds : [logicalId];
      for (const baseNetId of baseNetIds) {
        const candidateIds = batchState.routesByBaseNetId.get(baseNetId);
        if (!candidateIds) continue;
        for (const routeId of candidateIds) {
          if (ownRoutes.has(routeId)) continue;
          const route = batchState.routesById.get(routeId);
          if (!route || (route.members?.length ?? 1) !== width) continue;
          const connections = routeElectricalConnections(route);
          if (
            connections.length &&
            connections.every((connection) =>
              own.has(
                logical.byBaseNetId.get(connection.netId)?.id ??
                  connection.netId,
              ),
            )
          ) {
            considerRoute(routeId);
          }
        }
      }
    }
    for (let head = 0; head < queue.length; head += 1) {
      const key = queue[head]!;
      const connected = batchState.routesByEndpointKey.get(key);
      if (!connected) continue;
      for (const routeId of connected) considerRoute(routeId);
    }
  } else {
    for (let grown = true; grown;) {
      grown = false;
      for (const route of document.routes) {
        if (ownRoutes.has(route.id) || (route.members?.length ?? 1) !== width)
          continue;
        const keys = routeEndpoints(route).map(endpointKey);
        const connections = routeElectricalConnections(route);
        if (
          !keys.some((key) => reached.has(key)) &&
          !(
            connections.length &&
            connections.every((connection) =>
              own.has(
                logical.byBaseNetId.get(connection.netId)?.id ??
                  connection.netId,
              ),
            )
          )
        )
          continue;
        ownRoutes.add(route.id);
        for (const key of keys) reached.add(key);
        grown = true;
      }
    }
  }
  const ownLines: (readonly Point[])[] = [];
  if (batchState) {
    const orderedOwnRouteIds = [...ownRoutes].sort(
      (left, right) =>
        (batchState.routeOrderById.get(left) ?? Number.MAX_SAFE_INTEGER) -
        (batchState.routeOrderById.get(right) ?? Number.MAX_SAFE_INTEGER),
    );
    for (const routeId of orderedOwnRouteIds) {
      const line = batchState.routeGeometryById.get(routeId)?.centerline;
      if (line && line.length > 1) ownLines.push(line);
    }
  } else {
    for (const route of document.routes) {
      if (!ownRoutes.has(route.id)) continue;
      const line = resolveRouteGeometry(document, resolver, route)?.centerline;
      if (line && line.length > 1) ownLines.push(line);
    }
  }
  const pairs = (line: readonly Point[]) =>
    line.slice(1).map((to, index) => [line[index]!, to] as const);
  const unmarked = (path: readonly Point[]) => {
    // Where the path runs along a wire of its Net, the commit merges the two
    // and dots the point where they part.
    const shared = pairs(path).flatMap(([a, b]) =>
      ownLines.flatMap((line) =>
        pairs(line).flatMap(([c, d]) => {
          const near = intersectSegments(a, b, c, d);
          const far = intersectSegments(b, a, c, d);
          return near?.kind === "overlap" &&
            far?.kind === "overlap" &&
            !samePoint(near.point, far.point)
            ? [[near.point, far.point] as const]
            : [];
        }),
      ),
    );
    for (const [a, b] of pairs(path))
      for (const line of ownLines)
        for (const [c, d] of pairs(line)) {
          const hit = intersectSegments(a, b, c, d);
          if (
            hit?.kind === "crossing" &&
            ![path[0]!, path.at(-1)!, line[0]!, line.at(-1)!].some((end) =>
              samePoint(end, hit.point),
            ) &&
            !shared.some(([p, q]) => pointOnSegment(hit.point, p, q))
          )
            return hit.point;
        }
    return null;
  };
  const crossesOwn = (path: readonly Point[]) => {
    const point = unmarked(path);
    return point
      ? `crosses a wire of its own Net at (${point.x}, ${point.y}), where nothing would put a dot`
      : null;
  };
  const problem = clearance.conflict(points, ends) ?? crossesOwn(points);
  // A crossing joins nothing and has no dot; the receipt names each one, so
  // a wire over a supply's taps is never a silent surprise.
  const crossingText = (path: readonly Point[]) => {
    const crossed = clearance.crossings(path);
    return crossed.length
      ? `it crosses ${crossed
          .map(
            (crossing) =>
              `Route ${crossing.routeId} of Net ${crossing.net} at (${crossing.point.x}, ${crossing.point.y})`,
          )
          .join(", ")}, without a dot: a crossing joins nothing`
      : null;
  };
  const crossedIds = (path: readonly Point[]) => [
    ...new Set(clearance.crossings(path).map((crossing) => crossing.routeId)),
  ];
  if (!problem) {
    const crossing = crossingText(points);
    if (crossing)
      say({
        code: "WIRE_CROSSES",
        text: crossing,
        objectIds: crossedIds(points),
      });
  }
  if (!problem)
    return (
      tapOwnWire(
        document,
        resolver,
        resolved,
        points,
        nets,
        path.route.members?.length ?? 1,
        logical,
        batchState,
      ) ?? intent
    );
  let clear = clearance.path(endOf(from), endOf(to));
  // A detour over its own Net's wire keeps clear of all of them instead.
  if (typeof clear !== "string" && unmarked(clear.points!))
    clear = clearance.path(endOf(from), endOf(to), {
      own: { apart: ownLines.flatMap(pairs) },
    });
  if (intent.waypoints?.length) {
    // What the caller can send instead, so it need not guess new via
    // points: a hand-routed body wire was refused where leaving the route
    // to the editor worked, and nothing said so (#1527).
    const { waypoints: _refused, ...unforced } = intent;
    const editor = keepClear(
      document,
      resolver,
      unforced,
      undefined,
      batchState,
    );
    const bends = typeof clear === "string" ? [] : corners(clear.points!);
    const instead =
      typeof editor === "string"
        ? `Leaving the route to the editor fails too: ${editor}`
        : bends.length
          ? `The editor finds a clear path: send via ${JSON.stringify(bends)} (a wireIntent's waypoints) in the next call, or omit via to let it route`
          : "Omit via to let the editor route it clear";
    return `the requested path ${problem}, so it would read as connected there. ${instead}`;
  }
  if (typeof clear === "string") return clear;
  // Say what the direct path met, so a detour is never unexplained: two
  // PMOS gates joined over the transistors' sources said only that the
  // wire was drawn.
  const round = corners(clear.points!);
  const crossing = crossingText(clear.points!);
  say({
    code: "WIRE_DETOURED",
    text: `the direct path ${problem}, so it goes round${round.length ? ` through ${round.map((point) => `(${point.x}, ${point.y})`).join(", ")}` : ""}${crossing ? `; ${crossing}` : ""}`,
    objectIds: crossedIds(clear.points!),
  });
  // The detour is orthogonal and its corners the planner's, never a
  // caller's diagonal to refuse (#1437).
  const cleared = {
    ...resolved,
    waypoints: clear.waypoints,
    routingMode: "orthogonal" as const,
    cornerOrder: clear.cornerOrder,
  };
  return (
    (clear.points &&
      tapOwnWire(
        document,
        resolver,
        cleared,
        clear.points,
        nets,
        path.route.members?.length ?? 1,
        logical,
        batchState,
      )) ??
    cleared
  );
}

/**
 * A wire whose last leg into a pin, or first leg out of one, would run along
 * a wire of that pin's own Net there ends where it meets that wire instead,
 * with a T: two wires drawn over each other read as one, and the eye cannot
 * tell where either goes. A source follower's body, wired to its source,
 * came down beside the device and ran back along the output wire into the
 * source pin (#1337). It now taps the output wire where it comes down. Only
 * a wire of the end's own Net may take the wire there: one of the other
 * end's Net would leave the pin unjoined, and a body still on its Cell's
 * default has no Net to tap. Null when no end needs it.
 */
function tapOwnWire(
  document: SchematicDocument,
  resolver: SymbolResolver,
  intent: WireIntent,
  points: readonly Point[],
  nets: { from: readonly string[]; to: readonly string[] },
  signalWidth: number,
  logicalNetResolution?: ResolvedDocumentLogicalNets,
  batchState?: BatchClearanceState,
): WireIntent | null {
  if (points.length < 3) return null;
  const logical =
    logicalNetResolution ??
    deriveNetConnectivityContext(document, resolver).logicalNetResolution;
  const wiresOf = (logicalIds: readonly string[]) => {
    const own = new Set(logicalIds);
    const candidateRoutes = batchState
      ? (() => {
          const seen = new Set<string>();
          const routes: SchematicDocument["routes"][number][] = [];
          for (const logicalId of own) {
            const group = logical.byId.get(logicalId);
            const baseIds = group ? group.baseNetIds : [logicalId];
            for (const baseId of baseIds) {
              const ids = batchState.routesByBaseNetId.get(baseId);
              if (!ids) continue;
              for (const routeId of ids) {
                if (seen.has(routeId)) continue;
                seen.add(routeId);
                const route = batchState.routesById.get(routeId);
                if (route) routes.push(route);
              }
            }
          }
          routes.sort(
            (left, right) =>
              (batchState.routeOrderById.get(left.id) ??
                Number.MAX_SAFE_INTEGER) -
              (batchState.routeOrderById.get(right.id) ??
                Number.MAX_SAFE_INTEGER),
          );
          return routes;
        })()
      : document.routes;
    return candidateRoutes.flatMap((route) => {
      if (
        (route.members?.length ?? 1) !== signalWidth ||
        !routeElectricalConnections(route).every((connection) =>
          own.has(
            logical.byBaseNetId.get(connection.netId)?.id ?? connection.netId,
          ),
        )
      )
        return [];
      const orderedMembers =
        route.members &&
        logicalIds.map((id) =>
          route.members!.find(
            (member) =>
              (logical.byBaseNetId.get(member.netId)?.id ?? member.netId) ===
              id,
          ),
        );
      if (
        orderedMembers &&
        (orderedMembers.length !== signalWidth ||
          orderedMembers.some((member) => !member))
      )
        return [];
      const geometry = batchState
        ? batchState.routeGeometryById.get(route.id)
        : resolveRouteGeometry(document, resolver, route);
      return (geometry?.segments ?? []).map((segment) => ({
        route,
        segment,
        memberIds: orderedMembers?.map((member) => member!.id),
        ends: [
          {
            point: geometry!.centerline[0],
            endpoint: route.start,
            memberIds: orderedMembers?.map((member) => member!.startMemberId),
          },
          {
            point: geometry!.centerline.at(-1),
            endpoint: routeEnd(route),
            memberIds: orderedMembers?.map((member) => member!.endMemberId),
          },
        ],
      }));
    });
  };
  const nearestWhole = (point: Point): Point => {
    const whole = (value: number) =>
      Math.abs(value - Math.round(value)) < 1e-6 ? Math.round(value) : value;
    return { x: whole(point.x), y: whole(point.y) };
  };
  /** Where a leg, walked from `outer` toward the pin at `pin`, first runs
   * along one of `wires` for some length. */
  const meeting = (
    wires: ReturnType<typeof wiresOf>,
    outer: Point,
    pin: Point,
  ) => {
    let best: Extract<
      WireIntent["to"],
      { kind: "route-segment" } | { kind: "endpoint" }
    > | null = null;
    let bestPoint: Point | null = null;
    for (const { route, segment, ends, memberIds } of wires) {
      const met = intersectSegments(outer, pin, segment.from, segment.to);
      // The intersection is solved in floating point: an overlap of two
      // grid wires meets on the grid, not 1e-14 off it.
      const near =
        met?.kind === "overlap"
          ? { ...met, point: nearestWhole(met.point) }
          : met;
      const far = intersectSegments(pin, outer, segment.from, segment.to);
      // Touching at one point is a crossing, or the pin itself.
      if (
        near?.kind !== "overlap" ||
        far?.kind !== "overlap" ||
        samePoint(near.point, far.point)
      )
        continue;
      if (
        !bestPoint ||
        Math.hypot(near.point.x - outer.x, near.point.y - outer.y) <
          Math.hypot(bestPoint.x - outer.x, bestPoint.y - outer.y)
      ) {
        bestPoint = near.point;
        // Met where that wire ends, at a Junction a wire there already left
        // from, or a pin, the wire joins that end: there is no wire on
        // either side to split (#1589).
        const end = ends.find(
          (candidate) =>
            candidate.point && samePoint(candidate.point, near.point),
        );
        best = end
          ? {
              kind: "endpoint",
              endpoint: end.endpoint,
              ...(end.memberIds ? { memberIds: end.memberIds } : {}),
            }
          : {
              kind: "route-segment",
              routeId: route.id,
              legId: segment.address.legId,
              point: near.point,
              ...(memberIds ? { memberIds } : {}),
            };
      }
    }
    return best && bestPoint ? { anchor: best, point: bestPoint } : null;
  };
  let path = [...points];
  let next: WireIntent = intent;
  if (intent.to.kind === "endpoint" && nets.to.length) {
    const end = meeting(wiresOf(nets.to), path.at(-2)!, path.at(-1)!);
    if (end) {
      path = [...path.slice(0, -1), end.point];
      next = { ...next, to: end.anchor };
    }
  }
  if (intent.from.kind === "endpoint" && nets.from.length) {
    const start = meeting(wiresOf(nets.from), path[1]!, path[0]!);
    if (start) {
      path = [start.point, ...path.slice(1)];
      next = { ...next, from: start.anchor };
    }
  }
  if (next === intent) return null;
  const bends = path
    .slice(1, -1)
    .filter(
      (point, index, all) =>
        !samePoint(point, path[0]!) &&
        !samePoint(point, path.at(-1)!) &&
        (index === 0 || !samePoint(point, all[index - 1]!)),
    );
  // The bends of a path already planned, in its own routing mode.
  return {
    ...next,
    waypoints: bends,
    routingMode: intent.routingMode ?? "orthogonal",
  };
}

/** The corners of an orthogonal path between its ends: as via points, they
 * draw it again whatever the corner order. */
function corners(points: readonly Point[]): Point[] {
  const kept: Point[] = [];
  for (const point of points) {
    if (kept.length && samePoint(kept.at(-1)!, point)) continue;
    const [before, last] = [kept.at(-2), kept.at(-1)];
    // A point on the line through the two before it bends nothing.
    if (
      before &&
      last &&
      (before.x - last.x) * (last.y - point.y) ===
        (before.y - last.y) * (last.x - point.x)
    )
      kept.pop();
    kept.push(point);
  }
  return kept.slice(1, -1);
}

/** Where a resolved wire end is: its endpoint, or the point of a tap or an
 * open end. */
function endOf(
  anchor: Exclude<WireIntent["from"], { kind: "net" | "wire-at" }>,
): RouteEndpoint | Point {
  return anchor.kind === "endpoint" ? anchor.endpoint : anchor.point;
}

/** Plan on private evolving state, then dispatch the combined edits once.
 * `keepClear` (the Agent's connect) routes each wire between two endpoints
 * clear of foreign pins, bodies and wires; route-net clears its own. A wire
 * whose wire-at finds no wire yet waits until the rest are drawn, so a tap
 * may name a wire a later intent draws. */
export function planWireBatch(
  document: SchematicDocument,
  resolver: SymbolResolver,
  input:
    | Parameters<typeof proposeWireIntent>[2]
    | Parameters<typeof proposeWireIntent>[2][],
  options: {
    keepClear?: boolean;
    /** Preserve the wire-to-route link even when no deviation needs explaining. */
    reportRoutes?: boolean;
    /** Told the index of the wire a batch's refusal concerns. */
    onRefusal?: (wireIndex: number) => void;
  } = {},
): { edits: SchematicEdit[]; notes?: WirePlanNote[] } | string {
  /** A keepClear word about wire `index`, as the receipt says it. */
  const sayFor =
    (index: number, into: WirePlanNote[]) =>
    ({ text, ...note }: PlanningNote) =>
      into.push({
        ...note,
        wireIndex: index,
        message: `Wire ${index + 1}: ${text}`,
      });
  const routeNotes = (
    wireIndex: number,
    routeId: string,
    routed: WirePlanNote[],
  ): WirePlanNote[] =>
    !routed.length && options.reportRoutes
      ? [
          {
            code: "WIRE_ROUTED",
            message: `Wire ${wireIndex + 1}: routed as planned.`,
            objectIds: [routeId],
            wireIndex,
            routeId,
          },
        ]
      : routed.map((note) => ({ ...note, routeId }));
  if (!Array.isArray(input)) {
    const invalidGrid = wireGridRefusal(document, input);
    if (invalidGrid) return invalidGrid;
    const taps = (["from", "to"] as const).flatMap((side) => {
      const requested = input[side];
      if (requested.kind !== "wire-at" || onWireGrid(document, requested.point))
        return [];
      const resolved = resolveWireIntentTarget(
        document,
        resolver,
        requested,
        wireTargetReference(
          input.waypoints,
          side,
          side === "from" ? input.to : input.from,
        ),
      );
      return typeof resolved === "string"
        ? []
        : snappedTapNote(document, resolver, requested, resolved);
    });
    const routed: WirePlanNote[] = [];
    const intent = options.keepClear
      ? keepClear(document, resolver, input, sayFor(0, routed))
      : input;
    if (typeof intent === "string")
      return tapRefusal(addTapHint(intent, document, resolver, input), taps);
    const planned = proposeWireIntent(document, resolver, intent);
    if (typeof planned === "string") return tapRefusal(planned, taps);
    taps.forEach(sayFor(0, routed));
    const notes = routeNotes(0, planned.routeId, routed);
    return notes.length ? { edits: planned.edits, notes } : planned;
  }
  const draft = createContactPlanningDraft(document, resolver);
  const working = draft.document;
  const edits = draft.edits;
  const batchState = options.keepClear
    ? createBatchClearanceState(working, resolver)
    : undefined;
  let cachedPreview:
    { editCount: number; document: SchematicDocument } | undefined;
  const descendants = new Map(
    document.routes.map((route) => [route.id, new Set([route.id])]),
  );
  const resolveAnchor = (
    anchor: Parameters<typeof proposeWireIntent>[2]["from"],
    other: Parameters<typeof proposeWireIntent>[2]["from"],
  ) => {
    const resolved = resolveWireIntentTarget(working, resolver, anchor, other);
    if (
      typeof resolved !== "string" ||
      (anchor.kind !== "wire-at" && anchor.kind !== "net") ||
      !edits.length
    )
      return resolved;
    // A preceding gesture may create overlapping portions of one conductor,
    // still bearing different Net hints until endpoint topology is finalized.
    // New terminal membership and named Net selectors also need that derived
    // view when the raw draft cannot resolve them.
    // Ask the ordinary finalizer whether the tap is unambiguous, but never
    // copy its rewritten IDs into the replay draft. Foreign crossings remain
    // subject to the same selector contract.
    if (!cachedPreview || cachedPreview.editCount !== edits.length) {
      const preview = executeTransaction(
        document,
        {
          transactionId: "wire-batch-selector",
          documentId: document.id,
          expectedRevision: document.revision,
          actor: { kind: "agent", id: "wire-planner" },
          dryRun: true,
          edits,
        },
        { symbolResolver: resolver },
      );
      if (!preview.ok) return resolved;
      cachedPreview = { editCount: edits.length, document: preview.document };
    }
    const previewDocument = cachedPreview.document;
    const otherPoint =
      other.kind === "endpoint"
        ? resolveEndpointConnection(working, resolver, other.endpoint)
            ?.gridLanding
        : undefined;
    const selected = resolveWireIntentTarget(
      previewDocument,
      resolver,
      anchor,
      otherPoint ? { kind: "free", point: otherPoint } : other,
    );
    if (typeof selected === "string") return selected;
    if (
      selected.kind === "endpoint" &&
      resolveEndpointConnection(working, resolver, selected.endpoint)
    )
      return selected;
    const point =
      selected.kind === "endpoint"
        ? resolveEndpointConnection(
            previewDocument,
            resolver,
            selected.endpoint,
          )?.gridLanding
        : selected.point;
    if (!point) return resolved;
    for (const route of working.routes) {
      const segment = resolveRouteGeometry(
        working,
        resolver,
        route,
      )?.segments.find((s) => pointOnSegment(point, s.from, s.to));
      if (segment)
        return {
          kind: "route-segment" as const,
          routeId: route.id,
          legId: segment.address.legId,
          point,
        };
    }
    return resolved;
  };
  const rebaseAnchor = (
    anchor: Parameters<typeof proposeWireIntent>[2]["from"],
  ): typeof anchor | string => {
    if (
      anchor.kind !== "route-segment" ||
      working.routes.some((route) => route.id === anchor.routeId)
    )
      return anchor;
    const original = document.routes.find(
      (route) => route.id === anchor.routeId,
    );
    if (!original || !original.legs.some((leg) => leg.id === anchor.legId))
      return `Wire route or leg does not exist: ${anchor.routeId}/${anchor.legId}`;
    const selectedIds =
      anchor.memberIds ?? (anchor.memberId ? [anchor.memberId] : []);
    const missingId = selectedIds.find(
      (id) => !original.members?.some((member) => member.id === id),
    );
    if (missingId !== undefined)
      return `Route ${original.id} has no member ${missingId}`;
    const originalSegment = resolveRouteGeometry(
      document,
      resolver,
      original,
    )?.segments.find((segment) => segment.address.legId === anchor.legId);
    if (
      !originalSegment ||
      !pointOnSegment(anchor.point, originalSegment.from, originalSegment.to)
    )
      return `Wire route point is not on the original leg: ${anchor.routeId}/${anchor.legId}`;
    const candidates = [...(descendants.get(anchor.routeId) ?? [])].flatMap(
      (routeId) => {
        const route = working.routes.find((entry) => entry.id === routeId);
        if (!route) return [];
        const geometry = resolveRouteGeometry(working, resolver, route);
        if (!geometry) return [];
        return geometry.segments
          .filter((segment) =>
            pointOnSegment(anchor.point, segment.from, segment.to),
          )
          .map((segment) => ({ route, segment, geometry }));
      },
    );
    const junction = candidates.flatMap(({ route, geometry }) => {
      const member = anchor.memberId
        ? route.members?.find((item) => item.id === anchor.memberId)
        : undefined;
      const endpoints = [
        {
          endpoint: route.start,
          point: geometry.centerline[0],
          memberId: member?.startMemberId,
          memberIds: anchor.memberIds?.map(
            (id) =>
              route.members!.find((item) => item.id === id)!.startMemberId,
          ),
        },
        {
          endpoint: routeEnd(route),
          point: geometry.centerline.at(-1),
          memberId: member?.endMemberId,
          memberIds: anchor.memberIds?.map(
            (id) => route.members!.find((item) => item.id === id)!.endMemberId,
          ),
        },
      ];
      return endpoints
        .filter(
          ({ endpoint, point }) =>
            endpoint.kind === "junction" &&
            point?.x === anchor.point.x &&
            point.y === anchor.point.y,
        )
        .map(({ endpoint, memberId, memberIds }) => ({
          kind: "endpoint" as const,
          endpoint: memberId ? { ...endpoint, memberId } : endpoint,
          ...(memberIds ? { memberIds } : {}),
          ...(anchor.selectionExpression !== undefined
            ? { selectionExpression: anchor.selectionExpression }
            : {}),
        }));
    })[0];
    if (junction) return junction;
    if (candidates.length !== 1)
      return `Wire route segment has ${candidates.length} descendants at the requested point: ${anchor.routeId}/${anchor.legId}`;
    const match = candidates[0]!;
    return {
      ...anchor,
      routeId: match.route.id,
      legId: match.segment.address.legId,
    };
  };
  const notes: WirePlanNote[] = [];
  /** Plan one intent onto the draft, or say why not; `waits` when only a
   * wire-at found no wire, which a later intent may still draw. */
  const plan = (
    index: number,
    intent: WireIntent,
  ): { index: number; message: string; waits: boolean } | undefined => {
    // Which wire, by its number and its ends, so an Agent fixes that one.
    const refused = (message: string, waits = false) => ({
      index,
      message: `Wire ${index + 1} (${anchorText(document, intent.from)} → ${anchorText(document, intent.to)}): ${message}`,
      waits,
    });
    const invalidGrid = wireGridRefusal(working, intent);
    if (invalidGrid) return refused(invalidGrid);

    const from = rebaseAnchor(intent.from);
    if (typeof from === "string") return refused(from);
    const to = rebaseAnchor(intent.to);
    if (typeof to === "string") return refused(to);
    const waits = (anchor: WireIntent["from"], message: string) =>
      anchor.kind === "wire-at" && message.startsWith(NO_WIRE_AT);
    const selectedFrom = resolveAnchor(
      from,
      wireTargetReference(intent.waypoints, "from", to),
    );
    if (typeof selectedFrom === "string")
      return refused(selectedFrom, waits(from, selectedFrom));
    const selectedTo = resolveAnchor(
      to,
      wireTargetReference(intent.waypoints, "to", selectedFrom),
    );
    if (typeof selectedTo === "string")
      return refused(selectedTo, waits(to, selectedTo));
    const selected = { ...intent, from: selectedFrom, to: selectedTo };
    const taps = [
      ...snappedTapNote(working, resolver, from, selectedFrom),
      ...snappedTapNote(working, resolver, to, selectedTo),
    ];
    const routed: WirePlanNote[] = [];
    const cleared = options.keepClear
      ? keepClear(
          working,
          resolver,
          selected,
          sayFor(index, routed),
          batchState,
        )
      : selected;
    if (typeof cleared === "string")
      return refused(
        tapRefusal(addTapHint(cleared, working, resolver, selected), taps),
      );
    const planned = proposeWireIntent(working, resolver, cleared);
    if (typeof planned === "string") return refused(tapRefusal(planned, taps));
    // Match the final transaction's pre-finalization state. Normalizing each
    // private step would invent Net/Route identities absent during replay.
    // A new route's Net remains a hint until finalization; a tap can materialize
    // that hint using the existing createNet contract.
    const materialized = planned.edits.map((edit): SchematicEdit =>
      edit.kind === "add_junction" &&
      !document.nets.some((net) => net.id === edit.netId)
        ? { ...edit, createNet: true }
        : edit,
    );
    try {
      for (const edit of materialized) {
        draft.apply(edit);
        batchState?.onEditApplied(working, edit);
      }
    } catch (error) {
      return refused(
        tapRefusal(
          error instanceof Error ? error.message : String(error),
          taps,
        ),
      );
    }
    taps.forEach(sayFor(index, routed));
    notes.push(...routeNotes(index, planned.routeId, routed));
    for (const edit of planned.edits) {
      if (edit.kind !== "add_junction" || !edit.split) continue;
      for (const lineage of descendants.values()) {
        if (!lineage.delete(edit.split.routeId)) continue;
        lineage.add(edit.split.firstRouteId);
        lineage.add(edit.split.secondRouteId);
      }
    }
    return undefined;
  };
  // In order; a wire whose tap finds no wire yet waits for the rest, and the
  // batch is refused only once a round draws nothing new.
  let queue = [...input.entries()];
  while (queue.length) {
    const waiting: typeof queue = [];
    let firstRefusal: { index: number; message: string } | undefined;
    for (const [index, intent] of queue) {
      const refusal = plan(index, intent);
      if (!refusal) continue;
      if (!refusal.waits) {
        options.onRefusal?.(refusal.index);
        return refusal.message;
      }
      waiting.push([index, intent]);
      firstRefusal ??= refusal;
    }
    if (waiting.length === queue.length) {
      options.onRefusal?.(firstRefusal!.index);
      return firstRefusal!.message;
    }
    queue = waiting;
  }
  return notes.length ? { edits, notes } : { edits };
}
