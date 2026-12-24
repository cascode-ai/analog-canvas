import { routeEnd } from "@icm/model";
import type { RouteEndpoint, SchematicDocument } from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";
import { carriedContactJunctionIds } from "./junction-style.js";

import {
  deriveInternalGroupSelection,
  derivePowerRailComponent,
} from "./routing-components.js";

export interface RoutingSelectionSeed {
  readonly instanceIds: readonly string[];
  readonly routeIds: readonly string[];
  readonly junctionIds: readonly string[];
  readonly annotationIds?: readonly string[];
}

export interface RoutingAffectedClosure {
  readonly instances: readonly string[];
  readonly internalRoutes: readonly string[];
  readonly boundaryRoutes: readonly string[];
  readonly externalRoutes: readonly string[];
  readonly internalJunctions: readonly string[];
  readonly boundaryJunctions: readonly string[];
  readonly slidingRailJunctions?: readonly string[];
  readonly electricalAnnotationIds: readonly string[];
  readonly protectedObjectIds: readonly string[];
}

export interface RoutingAffectedClosureOptions {
  readonly resolver?: SymbolResolver | undefined;
  /**
   * Expand selected Instances to Route components whose terminal endpoints
   * are all selected. Move/delete use that connected-subgraph behavior. An
   * explicit clipboard selection disables it so unselected Wire never enters
   * a copy merely because it ends at a selected part.
   */
  readonly includeImplicitInstanceRoutes?: boolean;
}

function stable(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((left, right) =>
    left.localeCompare(right, "en"),
  );
}

function isInside(
  endpoint: RouteEndpoint,
  instanceIds: ReadonlySet<string>,
  junctionIds: ReadonlySet<string>,
): boolean {
  return endpoint.kind === "terminal"
    ? instanceIds.has(endpoint.instanceId)
    : junctionIds.has(endpoint.junctionId);
}

/**
 * Derive the electrical closure of one visual selection without inspecting
 * pointer geometry. A marquee may seed stable object IDs, but a Route merely
 * passing through it never becomes selected by this read model.
 */
export function deriveRoutingAffectedClosure(
  document: SchematicDocument,
  seed: RoutingSelectionSeed,
  options: RoutingAffectedClosureOptions = {},
): RoutingAffectedClosure {
  const knownInstances = new Set(document.instances.map((item) => item.id));
  const knownJunctions = new Set(document.junctions.map((item) => item.id));
  const routesById = new Map<string, SchematicDocument["routes"][number]>();
  for (const route of document.routes)
    if (!routesById.has(route.id)) routesById.set(route.id, route);
  const instances = stable(
    seed.instanceIds.filter((id) => knownInstances.has(id)),
  );
  const instanceIds = new Set(instances);
  const internal =
    options.includeImplicitInstanceRoutes === false
      ? undefined
      : deriveInternalGroupSelection(document, instances, options.resolver);
  const stationaryJunctions = new Set(internal?.stationaryJunctionIds);
  const internalRouteIds = new Set(internal?.routeIds);
  const internalJunctionIds = new Set(internal?.junctionIds);

  const selectedRouteIdSet = new Set(seed.routeIds);
  const selectedJunctionIdSet = new Set(seed.junctionIds);
  const partialPowerRailRouteIds = new Set<string>();
  const partialPowerRailJunctionIds = new Set<string>();
  const partialPowerRailComponents: {
    readonly routeIds: readonly string[];
    readonly junctionIds: readonly string[];
  }[] = [];
  const seededPartialRailJunctionIds = new Set<string>();
  const visitedRailRoutes = new Set<string>();
  for (const route of document.routes) {
    if (route.presentation !== "power-rail" || visitedRailRoutes.has(route.id))
      continue;
    const component = derivePowerRailComponent(document, route.id);
    if (!component) continue;
    for (const id of component.routeIds) visitedRailRoutes.add(id);
    const hasPartialJunctionSelection =
      selectedJunctionIdSet.size > 0 &&
      component.junctionIds.some((id) => selectedJunctionIdSet.has(id)) &&
      component.junctionIds.some(
        (id) => !internalJunctionIds.has(id) && !selectedJunctionIdSet.has(id),
      );
    const wholeByRoutes =
      !hasPartialJunctionSelection &&
      component.routeIds.every(
        (id) => internalRouteIds.has(id) || selectedRouteIdSet.has(id),
      );
    const wholeByJunctions =
      component.junctionIds.length > 0 &&
      component.junctionIds.every(
        (id) => internalJunctionIds.has(id) || selectedJunctionIdSet.has(id),
      );
    if (wholeByRoutes || wholeByJunctions) continue;
    partialPowerRailComponents.push(component);
    for (const id of component.routeIds) {
      partialPowerRailRouteIds.add(id);
      internalRouteIds.delete(id);
    }
    for (const id of component.junctionIds) {
      if (internalJunctionIds.has(id) || selectedJunctionIdSet.has(id)) {
        seededPartialRailJunctionIds.add(id);
      }
      partialPowerRailJunctionIds.add(id);
      internalJunctionIds.delete(id);
    }
  }

  for (const junctionId of seed.junctionIds) {
    if (
      knownJunctions.has(junctionId) &&
      !partialPowerRailJunctionIds.has(junctionId)
    ) {
      internalJunctionIds.add(junctionId);
    }
  }
  if (options.resolver)
    for (const id of carriedContactJunctionIds(
      document,
      options.resolver,
      instanceIds,
    )) {
      if (partialPowerRailJunctionIds.has(id)) {
        seededPartialRailJunctionIds.add(id);
      } else {
        internalJunctionIds.add(id);
      }
    }

  // A crossing marquee can touch a long lead without reaching the branch
  // where it ends. Keep an unselected branch with the wires left behind.
  // An explicitly selected Junction still travels with its column (#323),
  // and a wire-only selection still carries its free anchors.
  if (
    instanceIds.size &&
    selectedRouteIdSet.size &&
    options.includeImplicitInstanceRoutes !== false
  ) {
    for (const route of document.routes) {
      if (selectedRouteIdSet.has(route.id) || internalRouteIds.has(route.id))
        continue;
      for (const endpoint of [route.start, routeEnd(route)]) {
        if (
          endpoint.kind === "junction" &&
          !internalJunctionIds.has(endpoint.junctionId)
        )
          stationaryJunctions.add(endpoint.junctionId);
      }
    }
  }

  for (const routeId of seed.routeIds) {
    if (
      internalRouteIds.has(routeId) ||
      partialPowerRailRouteIds.has(routeId)
    ) {
      continue;
    }
    const route = routesById.get(routeId);
    if (!route) continue;
    const ends = [route.start, routeEnd(route)];
    const heldByStationaryEnd = ends.some((endpoint) =>
      endpoint.kind === "terminal"
        ? !instanceIds.has(endpoint.instanceId)
        : route.presentation !== "power-rail" &&
          stationaryJunctions.has(endpoint.junctionId) &&
          !internalJunctionIds.has(endpoint.junctionId),
    );
    if (heldByStationaryEnd) continue;
    internalRouteIds.add(route.id);
    for (const endpoint of ends) {
      if (endpoint.kind === "junction") {
        if (partialPowerRailJunctionIds.has(endpoint.junctionId)) {
          seededPartialRailJunctionIds.add(endpoint.junctionId);
        } else {
          internalJunctionIds.add(endpoint.junctionId);
        }
      }
    }
  }

  const boundaryRouteIds = new Set<string>();
  const externalRouteIds = new Set<string>();
  const boundaryJunctionIds = new Set<string>();
  for (const route of document.routes) {
    if (internalRouteIds.has(route.id)) continue;
    const end = routeEnd(route);
    const startInside = isInside(route.start, instanceIds, internalJunctionIds);
    const endInside = isInside(end, instanceIds, internalJunctionIds);
    if (
      options.includeImplicitInstanceRoutes !== false &&
      startInside &&
      endInside
    ) {
      internalRouteIds.add(route.id);
    } else if (startInside !== endInside) {
      boundaryRouteIds.add(route.id);
      for (const endpoint of [route.start, end]) {
        if (
          endpoint.kind === "junction" &&
          !internalJunctionIds.has(endpoint.junctionId)
        ) {
          boundaryJunctionIds.add(endpoint.junctionId);
        }
      }
    } else {
      externalRouteIds.add(route.id);
    }
  }

  const slidingRailJunctionIds = new Set<string>();
  if (options.includeImplicitInstanceRoutes !== false) {
    for (const id of seededPartialRailJunctionIds) {
      slidingRailJunctionIds.add(id);
    }
    for (const junction of document.junctions) {
      if (!partialPowerRailJunctionIds.has(junction.id)) continue;
      if (
        junction.contactAnchor &&
        instanceIds.has(junction.contactAnchor.instanceId)
      ) {
        slidingRailJunctionIds.add(junction.id);
      }
    }
    for (const routeId of [...internalRouteIds, ...boundaryRouteIds]) {
      if (partialPowerRailRouteIds.has(routeId)) continue;
      const route = routesById.get(routeId);
      if (!route) continue;
      for (const endpoint of [route.start, routeEnd(route)]) {
        if (
          endpoint.kind === "junction" &&
          partialPowerRailJunctionIds.has(endpoint.junctionId)
        ) {
          slidingRailJunctionIds.add(endpoint.junctionId);
        }
      }
    }
    for (const component of partialPowerRailComponents) {
      if (!component.junctionIds.some((id) => slidingRailJunctionIds.has(id))) {
        continue;
      }
      for (const routeId of component.routeIds) {
        const railSeg = routesById.get(routeId);
        if (!railSeg) continue;
        const touchesSliding = [railSeg.start, routeEnd(railSeg)].some(
          (ep) =>
            ep.kind === "junction" && slidingRailJunctionIds.has(ep.junctionId),
        );
        if (touchesSliding) {
          externalRouteIds.delete(routeId);
          boundaryRouteIds.add(routeId);
        }
      }
      for (const junctionId of component.junctionIds) {
        if (slidingRailJunctionIds.has(junctionId)) {
          boundaryJunctionIds.add(junctionId);
        }
      }
    }
  }

  const explicitlySelectedAnnotations = new Set(seed.annotationIds ?? []);
  const electricalAnnotationIds = stable(
    document.annotations.flatMap((annotation) => {
      const electricalKind =
        annotation.kind === "net-label" ||
        annotation.kind === "power-label" ||
        annotation.kind === "route-marker";
      const followsObject =
        annotation.anchor.kind === "object" &&
        (instanceIds.has(annotation.anchor.objectId) ||
          internalJunctionIds.has(annotation.anchor.objectId));
      const followsRoute =
        annotation.anchor.kind === "route" &&
        internalRouteIds.has(annotation.anchor.routeId);
      return electricalKind &&
        (followsObject ||
          followsRoute ||
          explicitlySelectedAnnotations.has(annotation.id))
        ? [annotation.id]
        : [];
    }),
  );

  const protectedObjectIds = new Set<string>();
  for (const route of document.routes) {
    if (
      route.legs.some((leg) => leg.mode === "locked" || leg.mode === "trunk")
    ) {
      protectedObjectIds.add(route.id);
    }
  }
  for (const annotation of document.annotations) {
    if (annotation.locked) protectedObjectIds.add(annotation.id);
  }
  for (const owner of [...document.layoutGroups, ...document.constraints]) {
    if (!owner.locked) continue;
    for (const objectId of owner.objectIds) protectedObjectIds.add(objectId);
  }

  return {
    instances,
    internalRoutes: stable(internalRouteIds),
    boundaryRoutes: stable(boundaryRouteIds),
    externalRoutes: stable(externalRouteIds),
    internalJunctions: stable(internalJunctionIds),
    boundaryJunctions: stable(boundaryJunctionIds),
    slidingRailJunctions: stable(slidingRailJunctionIds),
    electricalAnnotationIds,
    protectedObjectIds: stable(protectedObjectIds),
  };
}
