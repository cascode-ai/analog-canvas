import {
  deriveDocumentContactEvidence,
  deriveRoutingAffectedClosure,
  internalGroupNetIds,
  resolveDocumentRoutingGeometry,
  type ResolvedDocumentRoutingGeometry,
  type RoutingAffectedClosure,
  type RoutingSelectionSeed,
} from "@icm/derived";
import {
  routeEnd,
  type Point,
  type RouteEndpoint,
  type SchematicDocument,
  type ScreenFlip,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

import { resolveStraightPowerRailAxis } from "./rail-tap-slide.js";

import {
  createRoutingOperationPlan,
  type RoutingOperationPlan,
} from "./routing-operation-plan.js";
import {
  proposeGroupMoveEdits,
  proposeJunctionMoveEdits,
  proposeGroupReflectionEdits,
  proposeGroupRotationEdits,
} from "./routing-planner.js";
import type { SchematicEdit } from "./edit-schema.js";
import {
  clearPassiveTransformContacts,
  type PassiveTransformContact,
} from "./passive-transform-contacts.js";
import type { RoutingTranslationSource } from "./route-operations.js";

export type TransformOperation =
  | { readonly kind: "translate"; readonly delta: Point }
  | {
      readonly kind: "rotate";
      readonly center?: Point;
      readonly degrees: 45 | 90 | 135 | 180 | 225 | 270 | 315;
    }
  | {
      readonly kind: "mirror";
      readonly center?: Point;
      readonly axis: "x" | "y";
    };

/**
 * Along-axis slides for partially selected Power Rails (#2809): a rail stays
 * strictly on its horizontal or vertical line, while selected rail Junctions
 * (and free rail ends pushed outward by them) slide along the rail's axis
 * within strict neighbor order.
 */
function planPartialPowerRailSlides(
  document: SchematicDocument,
  resolver: SymbolResolver,
  seed: RoutingSelectionSeed,
  affected: RoutingAffectedClosure,
  delta: Point,
): Map<string, Point> {
  const result = new Map<string, Point>();
  const internalRoutes = new Set(affected.internalRoutes);
  const movingInstances = new Set(affected.instances);
  const movingJunctions = new Set(affected.internalJunctions);
  const seedJunctions = new Set(seed.junctionIds);
  const seedRoutes = new Set(seed.routeIds);
  const endpointMoving = (ep: RouteEndpoint): boolean =>
    ep.kind === "terminal"
      ? movingInstances.has(ep.instanceId)
      : movingJunctions.has(ep.junctionId);

  const pinInstancesByJunction = new Map<string, Set<string>>();
  const recordPin = (junctionId: string, instanceId: string) => {
    const set = pinInstancesByJunction.get(junctionId) ?? new Set<string>();
    set.add(instanceId);
    pinInstancesByJunction.set(junctionId, set);
  };
  for (const junction of document.junctions) {
    if (junction.contactAnchor) {
      recordPin(junction.id, junction.contactAnchor.instanceId);
    }
  }
  const contacts = deriveDocumentContactEvidence(document, resolver).contacts;
  for (const contact of contacts) {
    const terminals = contact.endpoints.filter((ep) => ep.kind === "terminal");
    if (terminals.length === 0) continue;
    for (const ep of contact.endpoints) {
      if (ep.kind !== "junction") continue;
      for (const term of terminals) recordPin(ep.junctionId, term.instanceId);
    }
  }

  const visitedRailRoutes = new Set<string>();
  const minStep = Math.max(1, document.presentation.grid);

  for (const route of document.routes) {
    if (
      route.presentation !== "power-rail" ||
      visitedRailRoutes.has(route.id) ||
      internalRoutes.has(route.id)
    ) {
      continue;
    }
    const axis = resolveStraightPowerRailAxis(document, route.id);
    if (!axis) continue;
    for (const id of axis.component.routeIds) visitedRailRoutes.add(id);

    const alongDelta = axis.horizontal ? delta.x : delta.y;
    if (alongDelta === 0) continue;

    const { along, makePoint, railRouteSet, sortedJunctions: sorted } = axis;
    // Skip degenerate coincident rail junctions
    if (
      sorted.some((j, idx) => {
        const prev = idx > 0 ? sorted[idx - 1] : undefined;
        return prev !== undefined && along(prev.position) === along(j.position);
      })
    ) {
      continue;
    }

    const classifyJunctionTaps = (junctionId: string) => {
      let hasStationary = false;
      let hasMoving = false;
      for (const instanceId of pinInstancesByJunction.get(junctionId) ?? []) {
        if (movingInstances.has(instanceId)) hasMoving = true;
        else hasStationary = true;
      }
      for (const tap of document.routes) {
        if (railRouteSet.has(tap.id)) continue;
        const ends = [tap.start, routeEnd(tap)];
        if (
          !ends.some(
            (ep) => ep.kind === "junction" && ep.junctionId === junctionId,
          )
        ) {
          continue;
        }
        const other = ends.find(
          (ep) => !(ep.kind === "junction" && ep.junctionId === junctionId),
        );
        const moving =
          seedRoutes.has(tap.id) || Boolean(other && endpointMoving(other));
        if (moving) hasMoving = true;
        else hasStationary = true;
      }
      return { hasStationary, hasMoving };
    };

    const tapStates = sorted.map((j) => classifyJunctionTaps(j.id));
    const wantsSlide = sorted.map((j, idx) => {
      const state = tapStates[idx];
      if (!state || state.hasStationary) return false;
      return seedJunctions.has(j.id) || state.hasMoving;
    });
    if (!wantsSlide.some(Boolean)) continue;

    const originals = sorted.map((j) => along(j.position));
    const targets = originals.map((coord, idx) =>
      wantsSlide[idx] ? coord + alongDelta : coord,
    );

    const forward = alongDelta > 0;
    const outerIdx = forward ? sorted.length - 1 : 0;
    const outerOriginal = originals[outerIdx];
    const outerState = tapStates[outerIdx];
    if (
      outerOriginal !== undefined &&
      !wantsSlide[outerIdx] &&
      !outerState?.hasStationary &&
      targets.some((t, idx) =>
        forward
          ? idx < outerIdx && wantsSlide[idx] && t > outerOriginal - minStep
          : idx > 0 && wantsSlide[idx] && t < outerOriginal + minStep,
      )
    ) {
      targets[outerIdx] = outerOriginal + alongDelta;
    }

    if (forward) {
      for (let i = sorted.length - 2; i >= 0; i -= 1) {
        const nextTarget = targets[i + 1];
        const orig = originals[i];
        const cur = targets[i];
        if (
          nextTarget !== undefined &&
          orig !== undefined &&
          cur !== undefined &&
          cur > nextTarget - minStep
        ) {
          targets[i] = Math.max(orig, nextTarget - minStep);
        }
      }
    } else {
      for (let i = 1; i < sorted.length; i += 1) {
        const prevTarget = targets[i - 1];
        const orig = originals[i];
        const cur = targets[i];
        if (
          prevTarget !== undefined &&
          orig !== undefined &&
          cur !== undefined &&
          cur < prevTarget + minStep
        ) {
          targets[i] = Math.min(orig, prevTarget + minStep);
        }
      }
    }

    for (let i = 0; i < sorted.length; i += 1) {
      const junction = sorted[i];
      const target = targets[i];
      const orig = originals[i];
      if (junction && target !== undefined && target !== orig) {
        result.set(junction.id, makePoint(target));
      }
    }
  }
  return result;
}
/** What a wire would come to lie on, as the person sees it. */
function contactName(
  document: SchematicDocument,
  { endpoint }: PassiveTransformContact,
): string {
  if (endpoint.kind === "junction") return "a wire junction";
  const instance = document.instances.find(
    (item) => item.id === endpoint.instanceId,
  );
  return `pin ${instance?.reference ?? endpoint.instanceId}.${endpoint.pinName}`;
}

/**
 * Edits that turn, flip or move a selection with every Net kept as it was: a
 * stretched wire that would come to lie on another Net's pin or Junction is
 * drawn clear of it, and with no clear path the plan is refused, naming the
 * spot.
 */
export function planRoutingTransform(
  document: SchematicDocument,
  resolver: SymbolResolver,
  seed: RoutingSelectionSeed,
  operation: TransformOperation,
): RoutingOperationPlan {
  return prepareRoutingTransform(document, resolver, seed)(operation);
}

/** The existing planner with source closure/geometry retained for one gesture.
 * Callers discard this function when the source or selection changes. Nothing
 * is persisted, and each resulting typed plan still uses the strict commit gate.
 * With `joinsAtDrop` moved pins join what they land on, and a selection of
 * wires alone what it is dragged onto; parts' wires never join by following.
 */
export function prepareRoutingTransform(
  document: SchematicDocument,
  resolver: SymbolResolver,
  seed: RoutingSelectionSeed,
): (
  operation: TransformOperation,
  joinsAtDrop?: boolean,
) => RoutingOperationPlan {
  const affected = deriveRoutingAffectedClosure(document, seed, { resolver });
  const internalRouteSet = new Set(affected.internalRoutes);
  const partialRailRouteSet = new Set(
    document.routes
      .filter(
        (route) =>
          route.presentation === "power-rail" &&
          !internalRouteSet.has(route.id),
      )
      .map((route) => route.id),
  );
  const baseAffectedIds = new Set([
    ...affected.instances,
    ...affected.internalRoutes,
    ...affected.boundaryRoutes.filter((id) => !partialRailRouteSet.has(id)),
    ...affected.internalJunctions,
    ...affected.electricalAnnotationIds,
  ]);
  const baseProtectedIds = affected.protectedObjectIds.filter((id) =>
    baseAffectedIds.has(id),
  );
  let source: RoutingTranslationSource | undefined;
  let beforeGeometry: ResolvedDocumentRoutingGeometry | undefined;
  const transformPlan = (
    closure: RoutingOperationPlan["affected"],
    edits: readonly SchematicEdit[],
    joinsAtDrop: boolean,
  ): RoutingOperationPlan => {
    const passive =
      joinsAtDrop && affected.instances.length === 0
        ? { edits: [] }
        : clearPassiveTransformContacts(
            document,
            resolver,
            edits,
            (beforeGeometry ??=
              source?.routingGeometry ??
              resolveDocumentRoutingGeometry(document, resolver)),
            joinsAtDrop,
          );
    return createRoutingOperationPlan(document, {
      intent: "transform",
      affected: closure,
      edits: passive.blocked ? [] : [...edits, ...passive.edits],
      diagnostics: passive.blocked
        ? [
            {
              code: "ROUTING_TRANSFORM_JOINS_NETS",
              severity: "error",
              message: `A wire would come to lie on ${contactName(document, passive.blocked)} of another Net at (${passive.blocked.point.x}, ${passive.blocked.point.y}), and no path clears it; choose another place, or move that wire first`,
              objectIds: [
                passive.blocked.routeId,
                passive.blocked.endpoint.kind === "terminal"
                  ? passive.blocked.endpoint.instanceId
                  : passive.blocked.endpoint.junctionId,
              ],
            },
          ]
        : [],
    });
  };
  return (operation, joinsAtDrop = false) => {
    if (baseProtectedIds.length > 0) {
      return createRoutingOperationPlan(document, {
        intent: "transform",
        affected,
        edits: [],
        diagnostics: [
          {
            code: "ROUTING_TRANSFORM_PROTECTED",
            severity: "error",
            message:
              "The transform includes locked or protected routing objects",
            objectIds: baseProtectedIds,
          },
        ],
      });
    }

    let edits: readonly SchematicEdit[];
    if (operation.kind === "translate") {
      if (operation.delta.x === 0 && operation.delta.y === 0)
        return createRoutingOperationPlan(document, {
          intent: "transform",
          affected,
          edits: [],
          diagnostics: [],
        });
      source ??= {
        document,
        routingGeometry: resolveDocumentRoutingGeometry(document, resolver),
        internalSelection: {
          netIds: internalGroupNetIds(document, new Set(affected.instances)),
          routeIds: [...affected.internalRoutes],
          junctionIds: [...affected.internalJunctions],
        },
      };
      const moves = affected.instances.flatMap((instanceId) => {
        const instance = document.instances.find(
          (item) => item.id === instanceId,
        );
        return instance?.placement
          ? [
              {
                instanceId,
                position: {
                  x: instance.placement.position.x + operation.delta.x,
                  y: instance.placement.position.y + operation.delta.y,
                },
              },
            ]
          : [];
      });
      const railSlides = planPartialPowerRailSlides(
        document,
        resolver,
        seed,
        affected,
        operation.delta,
      );
      let effectiveAffected = affected;
      if (railSlides.size > 0) {
        const slidJunctionIds = new Set(railSlides.keys());
        const slidRailRouteIds = document.routes
          .filter(
            (route) =>
              route.presentation === "power-rail" &&
              [route.start, routeEnd(route)].some(
                (ep) =>
                  ep.kind === "junction" && slidJunctionIds.has(ep.junctionId),
              ),
          )
          .map((route) => route.id);
        const slidLabelIds = document.annotations
          .filter(
            (ann) =>
              ann.anchor.kind === "object" &&
              slidJunctionIds.has(ann.anchor.objectId),
          )
          .map((ann) => ann.id);
        const railAffectedIds = new Set([
          ...slidJunctionIds,
          ...slidRailRouteIds,
          ...slidLabelIds,
        ]);
        const railProtectedIds = affected.protectedObjectIds.filter((id) =>
          railAffectedIds.has(id),
        );
        if (railProtectedIds.length > 0) {
          return createRoutingOperationPlan(document, {
            intent: "transform",
            affected,
            edits: [],
            diagnostics: [
              {
                code: "ROUTING_TRANSFORM_PROTECTED",
                severity: "error",
                message:
                  "The transform includes locked or protected routing objects",
                objectIds: railProtectedIds,
              },
            ],
          });
        }
        const slidRouteSet = new Set(slidRailRouteIds);
        effectiveAffected = {
          ...affected,
          boundaryRoutes: [
            ...new Set([...affected.boundaryRoutes, ...slidRailRouteIds]),
          ].sort((a, b) => a.localeCompare(b, "en")),
          externalRoutes: affected.externalRoutes.filter(
            (id) => !slidRouteSet.has(id),
          ),
        };
      }
      edits =
        moves.length === 0
          ? proposeJunctionMoveEdits(
              document,
              resolver,
              [
                ...affected.internalJunctions.flatMap((junctionId) => {
                  const junction = document.junctions.find(
                    (item) => item.id === junctionId,
                  );
                  return junction
                    ? [
                        {
                          junctionId,
                          position: {
                            x: junction.position.x + operation.delta.x,
                            y: junction.position.y + operation.delta.y,
                          },
                        },
                      ]
                    : [];
                }),
                ...[...railSlides].map(([junctionId, position]) => ({
                  junctionId,
                  position,
                })),
              ],
              source,
            ).edits
          : proposeGroupMoveEdits(
              document,
              resolver,
              moves,
              affected.internalJunctions,
              operation.delta,
              source,
              railSlides.size > 0 ? railSlides : undefined,
            ).edits;
      return transformPlan(effectiveAffected, edits, joinsAtDrop);
    } else if (operation.kind === "rotate") {
      const delta = (
        operation.degrees > 180 ? operation.degrees - 360 : operation.degrees
      ) as 45 | -45 | 90 | -90 | 135 | -135 | 180;
      edits = proposeGroupRotationEdits(
        document,
        resolver,
        affected.instances,
        delta,
        operation.center,
        affected.internalJunctions,
      ).edits;
    } else {
      const direction: ScreenFlip =
        operation.axis === "y" ? "left-right" : "top-bottom";
      edits = proposeGroupReflectionEdits(
        document,
        resolver,
        affected.instances,
        direction,
        operation.center,
        affected.internalJunctions,
      ).edits;
    }

    return transformPlan(affected, edits, false);
  };
}
