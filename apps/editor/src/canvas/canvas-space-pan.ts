import type { Point } from "@icm/model";
import type { PointerEvent } from "react";
import type { CameraRuntime } from "./camera-runtime";
import { cameraDeltaFromScreen } from "./fit-view";

type CanvasPointer = PointerEvent<SVGSVGElement>;

/** Space keeps its own meaning in a field, on a control and in a dialog. */
const OWNS_SPACE =
  'input, textarea, select, button, a[href], summary, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="menuitem"], [role="option"], [role="tab"], [role="treeitem"], [role="dialog"], dialog';

/**
 * Space held turns the primary button into a hand: a drag moves the view from
 * anywhere on the canvas, over parts and in the middle of a tool, and leaves
 * the drawing and the tool alone.
 */
export function createCanvasSpacePan() {
  let held = false;
  let drag: { pointerId: number; at: Point } | null = null;
  let panned = false;

  return {
    held: () => held,
    suppressClick: () => panned,
    /** Answers whether the canvas takes this key press. */
    keyDown(event: KeyboardEvent): boolean {
      if (
        event.code !== "Space" ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        (event.target instanceof Element && event.target.closest(OWNS_SPACE))
      )
        return false;
      held = true;
      return true;
    },
    keyUp(event: KeyboardEvent): void {
      if (event.code === "Space") held = false;
    },
    clear() {
      held = false;
      drag = null;
      panned = false;
    },
    start(event: CanvasPointer): boolean {
      if (drag) return true;
      panned = held && event.button === 0 && event.pointerType !== "touch";
      if (!panned) return false;
      drag = {
        pointerId: event.pointerId,
        at: { x: event.clientX, y: event.clientY },
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      return true;
    },
    move(event: CanvasPointer, camera: CameraRuntime, grid: number): boolean {
      if (!drag || drag.pointerId !== event.pointerId) return false;
      const by = {
        x: event.clientX - drag.at.x,
        y: event.clientY - drag.at.y,
      };
      drag.at = { x: event.clientX, y: event.clientY };
      const { width, height } = camera.measureSurface(event.currentTarget);
      camera.schedule((current) => {
        const pan = cameraDeltaFromScreen(current, by, { width, height });
        return pan
          ? { ...current, x: current.x - pan.x, y: current.y - pan.y }
          : current;
      }, grid);
      return true;
    },
    end(event: CanvasPointer, camera: CameraRuntime): boolean {
      if (!drag || drag.pointerId !== event.pointerId) return false;
      drag = null;
      camera.flush();
      return true;
    },
  };
}
