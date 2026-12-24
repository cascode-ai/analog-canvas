import {
  deriveRoutingAffectedClosure,
  type RoutingAffectedClosure,
} from "@icm/derived";
import type { SymbolResolver } from "@icm/symbols";
import { routeEndpoints } from "@icm/model";
import type { SchematicDocument, VisualAnchor } from "@icm/model";

import { looseRouteAnchorIds } from "../wiring/route-interaction-geometry";
import type { VisualSelection } from "./visual-selection";
import { canMoveDraftingIndependently } from "../drafting/drafting-move";
import { draftingPlacementGrid } from "../drafting/placement-grid";

/**
 * A transient, editor-only description of what moves in one direct-manipulation
 * gesture. It intentionally contains no geometry or persisted state: Route
 * geometry remains planned by the Edit Engine and the Document remains the
 * sole source of electrical truth.
 */
export interface SelectionMovePlan {
  intent: "move-selection";
  instanceIds: string[];
  translatedRouteIds: string[];
  translatedJunctionIds: string[];
  slidingRailJunctionIds?: string[];
  looseRouteIds: string[];
  previewObjectIds: string[];
  /** Explicitly selected labels whose anchor target is not moving with them. */
  independentAnnotationIds: string[];
  /** Selected drawings that own an independent placement edit, not followers. */
  draftingIds: string[];
  fixedObjectIds: string[];
}

/**
 * The step a selection moves by. Parts and wires keep the drawing's grid, so
 * every connection stays on it. Labels and drawing objects alone move on the
 * finer label grid, the step one of them takes when dragged by itself.
 */
export function selectionMovePitch(
  plan: SelectionMovePlan,
  document: SchematicDocument,
  annotationGrid: number,
): number {
  const grid = document.presentation.grid;
  if (
    plan.instanceIds.length ||
    plan.translatedRouteIds.length ||
    plan.translatedJunctionIds.length ||
    plan.slidingRailJunctionIds?.length ||
    plan.looseRouteIds.length
  )
    return grid;
  const drawingOnElectricalGrid = document.drafting?.objects.some(
    (object) =>
      plan.draftingIds.includes(object.id) &&
      draftingPlacementGrid(object.kind, annotationGrid, grid) !==
        annotationGrid,
  );
  return drawingOnElectricalGrid ? grid : annotationGrid;
}

function stable(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort((left, right) =>
    left.localeCompare(right, "en"),
  );
}

function firstById<T extends { id: string }>(
  items: readonly T[],
): Map<string, T> {
  const index = new Map<string, T>();
  for (const item of items) if (!index.has(item.id)) index.set(item.id, item);
  return index;
}

function followsTranslatedAnchor(
  anchor: VisualAnchor,
  objectIds: ReadonlySet<string>,
  routeIds: ReadonlySet<string>,
): boolean {
  return (
    (anchor.kind === "object" && objectIds.has(anchor.objectId)) ||
    (anchor.kind === "route" && routeIds.has(anchor.routeId))
  );
}

/**
 * Derive one movement closure from one visual selection. Instances determine
 * electrical closure: internal Routes/Junctions translate intact and boundary
 * Routes remain the Edit Engine's stretch responsibility. A separately
 * selected loose Route may translate only with both of its loose Junction
 * anchors. Other explicitly selected Routes remain fixed rather than silently
 * detaching or changing connectivity.
 */
export function planSelectionMove(
  document: SchematicDocument,
  selection: VisualSelection,
  resolver?: SymbolResolver,
  preparedClosure?: RoutingAffectedClosure,
): SelectionMovePlan {
  const placedIds = new Set(
    document.instances.filter((i) => i.placement).map((i) => i.id),
  );
  const instanceIds = stable(
    selection.instanceIds.filter((id) => placedIds.has(id)),
  );
  // The caller owns a current same-source closure. A visual selection can
  // include an unplaced Instance; its movement seed deliberately cannot.
  const closure =
    preparedClosure &&
    preparedClosure.instances.length === instanceIds.length &&
    preparedClosure.instances.every((id, index) => id === instanceIds[index])
      ? preparedClosure
      : deriveRoutingAffectedClosure(
          document,
          {
            instanceIds,
            routeIds: selection.routeIds,
            junctionIds: selection.junctionIds,
            annotationIds: selection.annotationIds,
          },
          { resolver },
        );
  const routesById = firstById(document.routes);
  const annotationsById = firstById(document.annotations);
  const draftingById = firstById(document.drafting?.objects ?? []);
  const junctionsById = firstById(document.junctions);
  const routeDegreeByJunctionId = new Map<string, number>();
  const railNeighbors = new Map<string, Set<string>>();
  const railRoutesByJunction = new Map<string, Set<string>>();
  for (const route of document.routes) {
    // One Route counts once even if an invalid/legacy path repeats an anchor.
    const ids = new Set(
      routeEndpoints(route).flatMap((e) =>
        e.kind === "junction" ? [e.junctionId] : [],
      ),
    );
    const idList = [...ids];
    for (const id of idList) {
      routeDegreeByJunctionId.set(
        id,
        (routeDegreeByJunctionId.get(id) ?? 0) + 1,
      );
      if (route.presentation === "power-rail") {
        const routesSet = railRoutesByJunction.get(id) ?? new Set<string>();
        routesSet.add(route.id);
        railRoutesByJunction.set(id, routesSet);
        const neigh = railNeighbors.get(id) ?? new Set<string>();
        for (const otherId of idList) {
          if (otherId !== id) neigh.add(otherId);
        }
        railNeighbors.set(id, neigh);
      }
    }
  }
  const translatedRouteIds = new Set(closure.internalRoutes);
  const boundaryRouteIds = new Set(closure.boundaryRoutes);
  // The engine closure decides which anchors travel and which arms stretch.
  // A second GUI filter would disagree with both preview and commit.
  const translatedJunctionIds = new Set(closure.internalJunctions);
  const slidingRailJunctionIds = new Set(closure.slidingRailJunctions ?? []);
  const selectedRouteSet = new Set(selection.routeIds);
  const selectedJunctionSet = new Set(selection.junctionIds);
  const participatingRailJunctionIds = new Set<string>();
  const visitedRailJunctions = new Set<string>();
  for (const startJunctionId of railNeighbors.keys()) {
    if (visitedRailJunctions.has(startJunctionId)) continue;
    const componentJunctions: string[] = [];
    const queue = [startJunctionId];
    visitedRailJunctions.add(startJunctionId);
    let participates = false;
    while (queue.length > 0) {
      const current = queue.pop();
      if (!current) continue;
      componentJunctions.push(current);
      if (
        selectedJunctionSet.has(current) ||
        translatedJunctionIds.has(current) ||
        slidingRailJunctionIds.has(current)
      ) {
        participates = true;
      }
      for (const railRouteId of railRoutesByJunction.get(current) ?? []) {
        if (
          selectedRouteSet.has(railRouteId) ||
          translatedRouteIds.has(railRouteId) ||
          boundaryRouteIds.has(railRouteId)
        ) {
          participates = true;
        }
      }
      for (const next of railNeighbors.get(current) ?? []) {
        if (!visitedRailJunctions.has(next)) {
          visitedRailJunctions.add(next);
          queue.push(next);
        }
      }
    }
    if (participates) {
      for (const jId of componentJunctions) {
        participatingRailJunctionIds.add(jId);
      }
    }
  }
  const looseRouteIds = new Set<string>();
  const fixedObjectIds = new Set<string>();

  for (const routeId of selection.routeIds) {
    const route = routesById.get(routeId);
    if (!route) continue;
    const anchors = looseRouteAnchorIds(document, route, {
      junctionsById,
      routeDegreeByJunctionId,
    });
    if (anchors && translatedRouteIds.has(routeId)) {
      looseRouteIds.add(routeId);
      continue;
    }
    if (
      !translatedRouteIds.has(routeId) &&
      !(route.presentation === "power-rail" && boundaryRouteIds.has(routeId))
    ) {
      fixedObjectIds.add(routeId);
    }
  }

  for (const junctionId of selection.junctionIds) {
    if (
      !translatedJunctionIds.has(junctionId) &&
      !slidingRailJunctionIds.has(junctionId)
    ) {
      fixedObjectIds.add(junctionId);
    }
  }

  const selectedDraftingIds = new Set(selection.draftingIds);
  const selectedDrafting = (document.drafting?.objects ?? []).filter((object) =>
    selectedDraftingIds.has(object.id),
  );
  const movingObjectIds = new Set([
    ...instanceIds,
    ...translatedJunctionIds,
    ...selectedDrafting
      .filter(
        (object) =>
          !object.locked &&
          (object.kind === "rectangle" || object.kind === "circle"),
      )
      .map((object) => object.id),
  ]);
  const followingDraftingIds = (document.drafting?.objects ?? [])
    .filter(
      (object) =>
        object.kind === "text" &&
        followsTranslatedAnchor(
          object.anchor,
          movingObjectIds,
          translatedRouteIds,
        ),
    )
    .map((object) => object.id);
  const followingDraftingIdSet = new Set(followingDraftingIds);
  const followingAnnotationIds = document.annotations
    .filter((annotation) =>
      followsTranslatedAnchor(
        annotation.anchor,
        movingObjectIds,
        translatedRouteIds,
      ),
    )
    .map((annotation) => annotation.id);
  const followingAnnotationIdSet = new Set(followingAnnotationIds);
  const independentAnnotationIds = selection.annotationIds.filter((id) => {
    const annotation = annotationsById.get(id);
    if (!annotation) return false;
    if (annotation.locked && !followingAnnotationIdSet.has(id)) {
      fixedObjectIds.add(id);
      return false;
    }
    // A selected label whose host is already in the routing transform is a
    // follower. Updating its anchor as a second operation would apply the
    // same gesture twice. Every other explicitly selected label owns one
    // independent anchor update, regardless of free/object/route anchoring.
    // A Power Rail's end label stays anchored to its rail Junction; moving it
    // independently off-axis or alongside an axis slide would corrupt or
    // double-apply its offset (#2809).
    if (
      annotation.anchor.kind === "object" &&
      participatingRailJunctionIds.has(annotation.anchor.objectId)
    ) {
      return false;
    }
    return !followingAnnotationIdSet.has(id);
  });
  const draftingIds = selection.draftingIds.filter((id) => {
    const object = draftingById.get(id);
    if (!object || followingDraftingIdSet.has(id)) return false;
    if (object.locked || !canMoveDraftingIndependently(object)) {
      fixedObjectIds.add(id);
      return false;
    }
    return true;
  });

  return {
    intent: "move-selection",
    instanceIds,
    translatedRouteIds: stable(translatedRouteIds),
    translatedJunctionIds: stable(translatedJunctionIds),
    ...(slidingRailJunctionIds.size > 0
      ? { slidingRailJunctionIds: stable(slidingRailJunctionIds) }
      : {}),
    looseRouteIds: stable(looseRouteIds),
    previewObjectIds: stable([
      ...instanceIds,
      ...translatedRouteIds,
      ...translatedJunctionIds,
      ...slidingRailJunctionIds,
      ...followingAnnotationIds,
      ...independentAnnotationIds,
      ...followingDraftingIds,
      ...draftingIds,
    ]),
    independentAnnotationIds: stable(independentAnnotationIds),
    draftingIds: stable(draftingIds),
    fixedObjectIds: stable(fixedObjectIds),
  };
}
