import type { PointerEvent as ReactPointerEvent } from "react";

import {
  derivePowerRailComponent,
  type ResolvedRouteGeometry,
} from "@icm/derived";
import type { RouteBranch, SchematicDocument } from "@icm/model";

import type { RouteStretchPreview } from "../features/wiring/use-wire-interaction";
import { looseRouteAnchorIds } from "../features/wiring/route-interaction-geometry";
import type { EditorTool } from "../interaction/interaction-state";
import { centerOfBounds, polylineBounds } from "./canvas-geometry";

type RouteGeometryRecord = {
  route: RouteBranch;
  geometry: ResolvedRouteGeometry;
};

export function EditorRouteHandles({
  document,
  routeGeometryRecords,
  selectedRouteId,
  selectedRouteSegmentIndex,
  focusedSegmentIndex = null,
  routeStretchPreview,
  tool,
  onHandlePointerDown,
}: {
  document: SchematicDocument;
  routeGeometryRecords: readonly RouteGeometryRecord[];
  selectedRouteId: string | null;
  selectedRouteSegmentIndex: number | null;
  /** The segment Delete removes alone, drawn picked out (#2891). */
  focusedSegmentIndex?: number | null;
  routeStretchPreview: RouteStretchPreview | null;
  tool: EditorTool;
  onHandlePointerDown: (
    event: ReactPointerEvent<SVGCircleElement>,
    routeId: string,
    segmentIndex: number,
    intent: RouteStretchPreview["intent"],
  ) => void;
}) {
  return routeGeometryRecords
    .filter(({ route }) => route.id === selectedRouteId)
    .map(({ route, geometry }) => {
      const segmentIndex = Math.min(
        selectedRouteSegmentIndex ?? 0,
        geometry.centerline.length - 2,
      );
      const from = geometry.centerline[segmentIndex]!;
      const to = geometry.centerline[segmentIndex + 1]!;
      const translatesWholeRoute =
        looseRouteAnchorIds(document, route) !== null;
      const powerRail =
        route.presentation === "power-rail"
          ? derivePowerRailComponent(document, route.id)
          : null;
      const powerRailEnds = powerRail?.endpointJunctionIds
        .map((junctionId) =>
          document.junctions.find((junction) => junction.id === junctionId),
        )
        .filter((junction): junction is NonNullable<typeof junction> =>
          Boolean(junction),
        )
        .sort((left, right) =>
          left.position.x === right.position.x
            ? left.position.y - right.position.y
            : left.position.x - right.position.x,
        );
      // Both ends are draggable, including one anchored to a pin: re-pointing
      // an existing wire is an ordinary edit, and offering no handle there
      // left deleting the wire and drawing it again as the only way to do it.
      const ordinaryRouteEnds = powerRail
        ? []
        : [
            { side: "start" as const, point: geometry.centerline[0]! },
            { side: "end" as const, point: geometry.centerline.at(-1)! },
          ];
      const routeCenter = centerOfBounds(polylineBounds(geometry.centerline));
      const activePreview =
        routeStretchPreview?.routeId === route.id ? routeStretchPreview : null;
      const pointerEvents = tool === "wire" ? "none" : undefined;
      const focused =
        focusedSegmentIndex !== null && !powerRail
          ? geometry.centerline.slice(
              focusedSegmentIndex,
              focusedSegmentIndex + 2,
            )
          : [];
      const isOrdinaryWire =
        !powerRail &&
        (route.presentation ?? "wire") === "wire" &&
        !route.members;
      const isProtectedMode = (mode?: string) =>
        mode === "locked" || mode === "trunk";
      const isSegmentMovable = (idx: number) =>
        !isProtectedMode(geometry.segments[idx - 1]?.mode) &&
        !isProtectedMode(geometry.segments[idx]?.mode) &&
        !isProtectedMode(geometry.segments[idx + 1]?.mode);
      const segmentGripPoint = (
        segFrom: { x: number; y: number },
        segTo: { x: number; y: number },
        segPreview: { x: number; y: number } | null,
      ) => ({
        cx:
          segFrom.y === segTo.y
            ? (segFrom.x + segTo.x) / 2
            : (segPreview?.x ?? (segFrom.x + segTo.x) / 2),
        cy:
          segFrom.x === segTo.x
            ? (segFrom.y + segTo.y) / 2
            : (segPreview?.y ?? (segFrom.y + segTo.y) / 2),
      });
      const primaryPreview =
        activePreview &&
        (translatesWholeRoute ||
          (activePreview.intent === "stretch-segment" &&
            activePreview.segmentIndex === segmentIndex))
          ? activePreview.point
          : null;
      const primaryGrip = powerRail
        ? { cx: routeCenter.x, cy: routeCenter.y }
        : translatesWholeRoute
          ? {
              cx: primaryPreview?.x ?? routeCenter.x,
              cy: primaryPreview?.y ?? routeCenter.y,
            }
          : segmentGripPoint(from, to, primaryPreview);
      const showPrimaryGrip =
        Boolean(powerRail) ||
        translatesWholeRoute ||
        (isOrdinaryWire && isSegmentMovable(segmentIndex));
      const secondarySegmentGrips =
        isOrdinaryWire &&
        !translatesWholeRoute &&
        geometry.centerline.length > 2
          ? geometry.centerline.slice(0, -1).flatMap((segFrom, idx) => {
              const segTo = geometry.centerline[idx + 1];
              if (idx === segmentIndex || !segTo || !isSegmentMovable(idx)) {
                return [];
              }
              const segPreview =
                activePreview?.intent === "stretch-segment" &&
                activePreview.segmentIndex === idx
                  ? activePreview.point
                  : null;
              return [{ idx, ...segmentGripPoint(segFrom, segTo, segPreview) }];
            })
          : [];
      return (
        <g key={`handle-${route.id}`}>
          {focused.length === 2 ? (
            <line
              data-testid={`route-focused-segment-${route.id}`}
              className="route-focused-segment"
              x1={focused[0]!.x}
              y1={focused[0]!.y}
              x2={focused[1]!.x}
              y2={focused[1]!.y}
              pointerEvents="none"
            />
          ) : null}
          {secondarySegmentGrips.map(({ idx, cx, cy }) => (
            <circle
              key={`route-segment-handle-${route.id}-${idx}`}
              data-testid={`route-segment-handle-${route.id}-${idx}`}
              data-canvas-hit-kind="handle"
              data-canvas-hit-id={`route-segment-handle-${route.id}-${idx}`}
              aria-label={`Move wire segment ${idx + 1}`}
              className="route-handle route-segment-handle"
              cx={cx}
              cy={cy}
              r="5"
              onPointerDown={(event) =>
                onHandlePointerDown(event, route.id, idx, "stretch-segment")
              }
              pointerEvents={pointerEvents}
            />
          ))}
          {showPrimaryGrip ? (
            <circle
              data-testid={`route-handle-${route.id}`}
              data-canvas-hit-kind="handle"
              data-canvas-hit-id={`route-handle-${route.id}`}
              className="route-handle"
              cx={primaryGrip.cx}
              cy={primaryGrip.cy}
              r="6"
              onPointerDown={(event) =>
                onHandlePointerDown(
                  event,
                  route.id,
                  segmentIndex,
                  powerRail
                    ? "move-power-rail"
                    : translatesWholeRoute
                      ? "move-loose-route"
                      : "stretch-segment",
                )
              }
              pointerEvents={pointerEvents}
            />
          ) : null}
          {powerRailEnds?.map((junction, index) => {
            const side = index === 0 ? "start" : "end";
            const horizontal =
              powerRailEnds[0]!.position.y === powerRailEnds.at(-1)!.position.y;
            const onPointerDown = (
              event: ReactPointerEvent<SVGCircleElement>,
            ) =>
              onHandlePointerDown(
                event,
                route.id,
                segmentIndex,
                index === 0
                  ? "resize-power-rail-start"
                  : "resize-power-rail-end",
              );
            // The ring is a grab area wider than the dot at any zoom; both
            // carry the resize cursor of the rail's own axis (#2887).
            return (
              <g
                key={`power-rail-handle-${route.id}-${index}`}
                className={`power-rail-end ${horizontal ? "horizontal" : "vertical"}`}
              >
                <circle
                  data-testid={`power-rail-handle-hit-${route.id}-${side}`}
                  className="route-handle power-rail-end-hit"
                  cx={junction.position.x}
                  cy={junction.position.y}
                  r="6"
                  onPointerDown={onPointerDown}
                  pointerEvents={pointerEvents}
                />
                <circle
                  data-testid={`power-rail-handle-${route.id}-${side}`}
                  data-canvas-hit-kind="handle"
                  data-canvas-hit-id={`power-rail-handle-${route.id}-${side}`}
                  aria-label={`Resize power rail ${side}`}
                  className="route-handle"
                  cx={junction.position.x}
                  cy={junction.position.y}
                  r="6"
                  onPointerDown={onPointerDown}
                  pointerEvents={pointerEvents}
                />
              </g>
            );
          })}
          {ordinaryRouteEnds.map(({ side, point }) => (
            <circle
              key={`route-endpoint-handle-${route.id}-${side}`}
              data-testid={`route-endpoint-handle-${route.id}-${side}`}
              data-canvas-hit-kind="handle"
              data-canvas-hit-id={`route-endpoint-handle-${route.id}-${side}`}
              aria-label={`Resize wire ${side}`}
              className="route-handle route-endpoint-handle"
              cx={point.x}
              cy={point.y}
              r="5"
              onPointerDown={(event) =>
                onHandlePointerDown(
                  event,
                  route.id,
                  side === "start" ? 0 : geometry.centerline.length - 2,
                  side === "start" ? "resize-route-start" : "resize-route-end",
                )
              }
              pointerEvents={pointerEvents}
            />
          ))}
        </g>
      );
    });
}
