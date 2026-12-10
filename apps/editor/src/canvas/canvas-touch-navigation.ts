import type { Point } from "@icm/model";
import type { PointerEvent } from "react";
import type { CameraRuntime } from "./camera-runtime";
import {
  cameraAnchorFromScreen,
  cameraDeltaFromScreen,
  zoomCameraAtAnchor,
} from "./fit-view";

type CanvasTouch = PointerEvent<SVGSVGElement>;

function touchPair(points: Iterable<Point>) {
  const [a, b] = points;
  if (!a || !b) return null;
  return {
    center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    distance: Math.hypot(a.x - b.x, a.y - b.y),
  };
}

/** Track a touch sequence before the canvas dispatches to any drawing tool. */
export function createCanvasTouchNavigation() {
  const touches = new Map<number, Point>();
  let navigated = false;

  return {
    active: () => touches.size > 0 && navigated,
    suppressClick: () => navigated,
    clear() {
      touches.clear();
      navigated = false;
    },
    start(event: CanvasTouch, cancelToolDrag: () => void): boolean {
      if (touches.size === 0) navigated = false;
      if (event.pointerType !== "touch") return false;
      touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (!navigated && touches.size === 2) {
        navigated = true;
        cancelToolDrag();
        for (const id of touches.keys())
          event.currentTarget.setPointerCapture(id);
      } else if (navigated) {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      return navigated;
    },
    move(event: CanvasTouch, camera: CameraRuntime, grid: number): boolean {
      if (!touches.has(event.pointerId)) return false;
      const previous = navigated ? touchPair(touches.values()) : null;
      touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (!navigated) return false;
      const next = touchPair(touches.values());
      if (!previous || !next || previous.distance === 0 || next.distance === 0)
        return true;
      const { left, top, width, height } = camera.measureSurface(
        event.currentTarget,
      );
      const viewport = { width, height };
      const point = { x: previous.center.x - left, y: previous.center.y - top };
      camera.schedule((current) => {
        const anchor = cameraAnchorFromScreen(current, point, viewport);
        if (!anchor) return current;
        const zoomed = zoomCameraAtAnchor(
          current,
          previous.distance / next.distance,
          anchor,
          viewport,
        );
        const pan = cameraDeltaFromScreen(
          zoomed,
          {
            x: next.center.x - previous.center.x,
            y: next.center.y - previous.center.y,
          },
          viewport,
        );
        return pan
          ? { ...zoomed, x: zoomed.x - pan.x, y: zoomed.y - pan.y }
          : zoomed;
      }, grid);
      return true;
    },
    end(event: CanvasTouch, camera: CameraRuntime): boolean {
      if (!touches.delete(event.pointerId) || !navigated) return false;
      if (touches.size === 0) camera.flush();
      // The remaining contact never starts or completes a one-finger gesture.
      return true;
    },
  };
}
