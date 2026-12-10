import {
  buildDocumentDerivedContext,
  resolveVisualAnchor,
  visibleSymbolInkBounds,
} from "@icm/derived";
import { isFrozenSnapshot, transformPoint } from "@icm/model";
import type { Instance, Point, Rect, SchematicDocument } from "@icm/model";
import {
  resolveInstanceSymbol,
  withShownSupplies,
  type SymbolResolver,
} from "@icm/symbols";

export function rectsOverlap(left: Rect, right: Rect): boolean {
  return (
    left.x < right.x + right.width &&
    left.x + left.width > right.x &&
    left.y < right.y + right.height &&
    left.y + left.height > right.y
  );
}

export function pointsEnvelope(
  points: readonly Point[],
  pad: number,
): Rect | undefined {
  if (!points.length) return undefined;
  const xs = points.map((pt) => pt.x);
  const ys = points.map((pt) => pt.y);
  const minX = Math.min(...xs) - pad;
  const minY = Math.min(...ys) - pad;
  return {
    x: minX,
    y: minY,
    width: Math.max(...xs) + pad - minX,
    height: Math.max(...ys) + pad - minY,
  };
}

/**
 * World-space bounding envelope of a placed Instance, including adaptive
 * signal-flow body growth and optional shown supply leads (#2892).
 */
export function placedInstanceEnvelope(
  instance: Instance,
  resolver: SymbolResolver,
  pad: number,
): Rect | undefined {
  const placement = instance.placement;
  if (!placement) return undefined;
  const resolved = resolveInstanceSymbol(resolver, instance);
  if (!resolved) return undefined;
  const localBox = withShownSupplies(
    visibleSymbolInkBounds(resolved, instance.signalFlowParameters),
    resolved,
  );
  const corners = [
    { x: localBox.x, y: localBox.y },
    { x: localBox.x + localBox.width, y: localBox.y },
    { x: localBox.x, y: localBox.y + localBox.height },
    { x: localBox.x + localBox.width, y: localBox.y + localBox.height },
  ].map((pt) => transformPoint(pt, placement.position, placement));
  return pointsEnvelope(corners, pad);
}

/**
 * Conservative fast check for whether `probes` around `ignoreInstanceId` sit in
 * free space on a frozen Document (no junctions, route segments, other placed
 * symbols, or annotation/drafting text anchors nearby).
 */
export function isIsolatedInstanceNeighborhood(
  document: SchematicDocument,
  resolver: SymbolResolver,
  ignoreInstanceId: string,
  probes: readonly Rect[],
): boolean {
  if (!isFrozenSnapshot(document) || probes.length === 0) return false;
  const derived = buildDocumentDerivedContext(document, resolver);
  for (const probe of probes) {
    for (const junction of document.junctions) {
      const p = junction.position;
      if (
        p.x >= probe.x &&
        p.x <= probe.x + probe.width &&
        p.y >= probe.y &&
        p.y <= probe.y + probe.height
      ) {
        return false;
      }
    }
    for (const other of document.instances) {
      if (other.id === ignoreInstanceId || !other.placement) continue;
      const otherBox = placedInstanceEnvelope(other, resolver, 10);
      if (!otherBox || rectsOverlap(probe, otherBox)) return false;
    }
    if (derived.spatialIndex.routeSegments.queryBounds(probe).length > 0) {
      return false;
    }
  }
  for (const ann of document.annotations) {
    if (ann.visible === false) continue;
    if (
      ann.anchor.kind === "object" &&
      ann.anchor.objectId === ignoreInstanceId
    )
      continue;
    const pt = resolveVisualAnchor(
      document,
      resolver,
      ann.anchor,
      derived.routingGeometry,
    ).position;
    if (
      probes.some(
        (probe) =>
          pt.x >= probe.x - 160 &&
          pt.x <= probe.x + probe.width + 160 &&
          pt.y >= probe.y - 160 &&
          pt.y <= probe.y + probe.height + 160,
      )
    ) {
      return false;
    }
  }
  for (const obj of document.drafting?.objects ?? []) {
    if (obj.kind !== "text") continue;
    const pt = resolveVisualAnchor(
      document,
      resolver,
      obj.anchor,
      derived.routingGeometry,
    ).position;
    if (
      probes.some(
        (probe) =>
          pt.x >= probe.x - 160 &&
          pt.x <= probe.x + probe.width + 160 &&
          pt.y >= probe.y - 160 &&
          pt.y <= probe.y + probe.height + 160,
      )
    ) {
      return false;
    }
  }
  return true;
}
