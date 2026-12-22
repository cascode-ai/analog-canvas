import {
  pointOnSegment,
  resolveDocumentLogicalNets,
  resolveEndpointConnection,
  type ResolvedDocumentRoutingGeometry,
} from "@icm/derived";
import {
  routeEndpoints,
  type Point,
  type RouteEndpoint,
  type SchematicDocument,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

import type { SchematicEdit } from "./edit-schema.js";
import { projectRoutingGeometryRead } from "./routing-geometry-projection.js";
import { planStretchedRouteRedraws } from "./stretched-route-clearance.js";
import { newlyTouchedRouteEndpoints } from "./transaction-connectivity-normalizer.js";
import { endpointOwnerNetId } from "./transaction-routing.js";

/** A wire a transform would lay on a pin or Junction of another Net. */
export interface PassiveTransformContact {
  readonly routeId: string;
  readonly endpoint: RouteEndpoint;
  readonly point: Point;
}

/** The parts, Junctions and wires where a transform's own edits put them. */
function projectTransform(
  document: SchematicDocument,
  edits: readonly SchematicEdit[],
): SchematicDocument {
  const turned = new Map<
    string,
    NonNullable<SchematicDocument["instances"][number]["placement"]>
  >();
  const placements = new Map(
    document.instances.map((instance) => [instance.id, instance.placement]),
  );
  const geometry: SchematicEdit[] = [];
  for (const edit of edits) {
    if (edit.kind === "rotate_instance" || edit.kind === "mirror_instance") {
      const placement =
        turned.get(edit.instanceId) ?? placements.get(edit.instanceId);
      if (placement)
        turned.set(edit.instanceId, {
          ...placement,
          ...(edit.kind === "rotate_instance"
            ? { rotation: edit.rotation }
            : { mirror: edit.mirror }),
        });
    } else if (
      edit.kind === "move_instance" ||
      edit.kind === "move_junction" ||
      edit.kind === "set_route_path" ||
      edit.kind === "remove_route_geometry"
    )
      geometry.push(edit);
  }
  return projectRoutingGeometryRead(
    turned.size
      ? {
          ...document,
          instances: document.instances.map((instance) => {
            const placement = turned.get(instance.id);
            return placement ? { ...instance, placement } : instance;
          }),
        }
      : document,
    geometry,
  );
}

/** The Nets each moved pin brings together where it lands. */
function dropJoins(
  document: SchematicDocument,
  drawn: SchematicDocument,
  resolver: SymbolResolver,
  routingGeometry: ResolvedDocumentRoutingGeometry,
  movedInstances: ReadonlySet<string>,
  movedRoutes: ReadonlySet<string>,
): [string, string][] {
  const terminals = drawn.nets.flatMap((net) =>
    net.terminals.flatMap((terminal) => {
      const point = resolveEndpointConnection(drawn, resolver, {
        kind: "terminal",
        ...terminal,
      })?.contactPoint;
      return point
        ? [
            {
              netId: net.id,
              point,
              moved: movedInstances.has(terminal.instanceId),
            },
          ]
        : [];
    }),
  );
  const standing = [
    ...terminals.filter(({ moved }) => !moved),
    ...document.junctions.map(({ netId, position }) => ({
      netId,
      point: position,
    })),
  ];
  return terminals
    .filter(({ moved }) => moved)
    .flatMap(({ netId, point }) => [
      ...standing.flatMap((item): [string, string][] =>
        item.point.x === point.x && item.point.y === point.y
          ? [[netId, item.netId]]
          : [],
      ),
      ...document.routes.flatMap((route): [string, string][] =>
        !movedRoutes.has(route.id) &&
        routingGeometry.routes
          .get(route.id)
          ?.segments.some(({ from, to }) => pointOnSegment(point, from, to))
          ? [[netId, route.netId]]
          : [],
      ),
    ]);
}

/**
 * Turning, flipping or moving parts keeps every Net as it was. A wire the
 * transform stretches or carries onto another Net's pin or Junction is drawn
 * clear of it, along the Agent connect's path; `edits` returns those redraws,
 * to send after the transform's own. `blocked` is the first such contact with
 * something the transform leaves standing that no clear path avoids.
 *
 * A wire's own moved end is not such a contact: where a moved pin lands is
 * the move's to join or leave. With `joinsAtDrop` a moved pin joins what it
 * lands on, so a wire may lie on that Net too. A selection of wires alone draws its wires
 * itself, so nothing is redrawn and a landing end counts as well.
 */
export function clearPassiveTransformContacts(
  document: SchematicDocument,
  resolver: SymbolResolver,
  edits: readonly SchematicEdit[],
  routingGeometry: ResolvedDocumentRoutingGeometry,
  joinsAtDrop = false,
): {
  edits: readonly SchematicEdit[];
  blocked?: PassiveTransformContact;
} {
  const routeIds = new Set(
    edits.flatMap((edit) =>
      edit.kind === "set_route_path" ? [edit.route.id] : [],
    ),
  );
  if (!routeIds.size) return { edits: [] };
  const movedInstances = new Set(
    edits.flatMap((edit) =>
      edit.kind === "move_instance" ? [edit.instanceId] : [],
    ),
  );
  const movedJunctions = new Set(
    edits.flatMap((edit) =>
      edit.kind === "move_junction" ? [edit.junctionId] : [],
    ),
  );
  const moves = (endpoint: RouteEndpoint) =>
    endpoint.kind === "terminal"
      ? movedInstances.has(endpoint.instanceId)
      : movedJunctions.has(endpoint.junctionId);
  let logical:
    ReturnType<typeof resolveDocumentLogicalNets>["byBaseNetId"] | undefined;
  const joined = new Map<string, string>();
  const logicalNet = (netId: string | null): string | null => {
    if (netId === null) return null;
    logical ??= resolveDocumentLogicalNets(document).byBaseNetId;
    let id = logical.get(netId)?.id ?? netId;
    for (let next = joined.get(id); next; next = joined.get(id)) id = next;
    return id;
  };
  const contacts = (extra: readonly SchematicEdit[]) => {
    const drawn = projectTransform(document, [...edits, ...extra]);
    return newlyTouchedRouteEndpoints(document, drawn, resolver, routeIds, {
      beforeGeometry: routingGeometry,
      endpointsMove: true,
    }).filter(({ routeId, endpoint, point }) => {
      const route = drawn.routes.find((item) => item.id === routeId)!;
      if (
        logicalNet(endpointOwnerNetId(document, endpoint)) ===
        logicalNet(route.netId)
      )
        return false;
      return (
        movedInstances.size === 0 ||
        !routeEndpoints(route).some((end) => {
          if (!moves(end)) return false;
          const at = resolveEndpointConnection(drawn, resolver, end);
          return (
            at?.contactPoint.x === point.x && at.contactPoint.y === point.y
          );
        })
      );
    });
  };
  let touched = contacts([]);
  if (joinsAtDrop && touched.length) {
    for (const [left, right] of dropJoins(
      document,
      projectTransform(document, edits),
      resolver,
      routingGeometry,
      movedInstances,
      routeIds,
    )) {
      const [from, to] = [logicalNet(left), logicalNet(right)];
      if (from && to && from !== to) joined.set(from, to);
    }
    if (joined.size) touched = contacts([]);
  }
  if (!touched.length) return { edits: [] };
  const isBlocked = ({ endpoint }: PassiveTransformContact) => !moves(endpoint);
  if (movedInstances.size === 0) {
    const blocked = touched.find(isBlocked);
    return { edits: [], ...(blocked ? { blocked } : {}) };
  }
  const redrawAlways = new Set(touched.map(({ routeId }) => routeId));
  const project = (extra: readonly SchematicEdit[]) =>
    projectTransform(document, [...edits, ...extra]);
  const redraw = (ids: ReadonlySet<string>, avoid: boolean) =>
    planStretchedRouteRedraws(
      { document, resolver },
      resolver,
      document.routes.flatMap((route) =>
        ids.has(route.id) && !route.legs.some((leg) => leg.mode === "locked")
          ? [route.id]
          : [],
      ),
      project,
      project,
      { redrawAlways, avoid },
    ).edits;
  // Only the wires that touch something give way, so the rest stay as they
  // stretch. When another stretched wire is what stands in the way, as after
  // a flip that trades two pins' places, that one gives way too.
  const following = new Set(
    document.routes.flatMap((route) =>
      routeIds.has(route.id) &&
      (route.presentation ?? "wire") === "wire" &&
      !route.members &&
      routeEndpoints(route).some(moves)
        ? [route.id]
        : [],
    ),
  );
  let blocked: PassiveTransformContact | undefined;
  let kept: readonly SchematicEdit[] | undefined;
  for (const [ids, avoid] of [
    [redrawAlways, false],
    [following, false],
    [following, true],
  ] as const) {
    const redraws = redraw(ids, avoid);
    const left = contacts(redraws);
    if (!left.length) return { edits: redraws };
    const standing = left.find(isBlocked);
    if (standing) blocked ??= standing;
    else kept ??= redraws;
  }
  // A wire over its own part's other pin joins nothing, so it may stay.
  return kept ? { edits: kept } : { edits: [], blocked: blocked! };
}
