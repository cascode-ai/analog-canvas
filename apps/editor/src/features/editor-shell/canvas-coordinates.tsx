import { useEffect, useState } from "react";
import type { Point } from "@icm/model";
import type { CameraRuntime } from "../../canvas/camera-runtime";
import { canvasPointFromClient } from "../../canvas/canvas-viewport";

function formatPoint(point: Point): string {
  return `(${Math.round(point.x)}, ${Math.round(point.y)})`;
}

/** Refresh just the readout, once per frame, without re-rendering the canvas. */
export function CanvasCoordinates({ camera }: { camera: CameraRuntime }) {
  const [readout, setReadout] = useState<{
    point: string;
    delta?: string;
  } | null>(null);
  useEffect(() => {
    const svg = document.querySelector<SVGSVGElement>("svg.schematic-canvas");
    if (!svg) return;
    let client: Point | null = null;
    let drag: { id: number; start: Point } | null = null;
    let frame: number | null = null;
    const world = ({ x, y }: Point) =>
      canvasPointFromClient(x, y, svg, camera.current(), 1, false);
    const schedule = () => {
      frame ??= window.requestAnimationFrame(() => {
        frame = null;
        if (!client) {
          setReadout(null);
          return;
        }
        const point = world(client);
        const delta = drag
          ? formatPoint({
              x: point.x - drag.start.x,
              y: point.y - drag.start.y,
            })
          : undefined;
        const value = formatPoint(point);
        setReadout((previous) =>
          previous?.point === value && previous.delta === delta
            ? previous
            : { point: value, ...(delta ? { delta } : {}) },
        );
      });
    };
    const move = (event: PointerEvent) => {
      if (
        !event.isPrimary ||
        (event.target as Element).closest("foreignObject")
      )
        return;
      client = { x: event.clientX, y: event.clientY };
      schedule();
    };
    const down = (event: PointerEvent) => {
      if (!event.isPrimary) {
        drag = null;
        schedule();
        return;
      }
      if (
        event.button < 0 ||
        event.button > 2 ||
        (event.target as Element).closest("foreignObject")
      )
        return;
      client = { x: event.clientX, y: event.clientY };
      drag = { id: event.pointerId, start: world(client) };
      schedule();
    };
    const end = (event: PointerEvent) => {
      if (drag?.id !== event.pointerId) return;
      drag = null;
      schedule();
    };
    const clear = () => {
      client = null;
      drag = null;
      schedule();
    };
    const lifetime = new AbortController();
    const options = { capture: true, signal: lifetime.signal };
    svg.addEventListener("pointermove", move, options);
    svg.addEventListener("pointerdown", down, options);
    svg.addEventListener("pointerleave", clear, { signal: lifetime.signal });
    window.addEventListener("pointerup", end, options);
    window.addEventListener("pointercancel", end, options);
    window.addEventListener("blur", clear, options);
    const unobserve = camera.observeViewport(schedule);
    return () => {
      lifetime.abort();
      unobserve();
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [camera]);

  if (!readout) return null;
  return (
    <span className="statusbar-coordinates">
      <span data-testid="canvas-position" title="Drawing coordinates">
        {readout.point}
      </span>
      {readout.delta ? (
        <span data-testid="canvas-drag-delta" title="Pointer displacement">
          Δ {readout.delta}
        </span>
      ) : null}
    </span>
  );
}
