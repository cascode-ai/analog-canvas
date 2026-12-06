import { describe, expect, it } from "vitest";

import {
  FIT,
  MOST_ZOOM,
  panBy,
  wheelZoom,
  zoomAbout,
  type DrawingView,
} from "./gallery-reading-zoom";

const BOX = { width: 600, height: 400 };

/** Where a point of the drawing at fit is shown under `view`. */
const shown = (view: DrawingView, x: number, y: number) => ({
  x: view.x + x * view.scale,
  y: view.y + y * view.scale,
});

describe("zoomAbout", () => {
  it("keeps the point under the pointer where it is", () => {
    const once = zoomAbout(FIT, 2, { x: 150, y: 100 }, BOX);
    expect(once.scale).toBe(2);
    expect(shown(once, 150, 100)).toEqual({ x: 150, y: 100 });
    // Zooming again about another point keeps that one, from where it is now.
    const under = { x: (450 - once.x) / 2, y: (300 - once.y) / 2 };
    const twice = zoomAbout(once, 1.5, { x: 450, y: 300 }, BOX);
    expect(shown(twice, under.x, under.y)).toEqual({ x: 450, y: 300 });
  });

  it("stays between fit and the closest look", () => {
    expect(zoomAbout(FIT, 0.5, { x: 10, y: 10 }, BOX)).toEqual(FIT);
    const close = zoomAbout(FIT, 100, { x: 600, y: 400 }, BOX);
    expect(close.scale).toBe(MOST_ZOOM);
    expect(shown(close, 600, 400)).toEqual({ x: 600, y: 400 });
    // Back out at fit, the drawing is where the card draws it.
    expect(zoomAbout(close, 1 / 100, { x: 37, y: 5 }, BOX)).toEqual(FIT);
  });

  it("never brings an edge inside the box", () => {
    const view = zoomAbout(FIT, 4, { x: 0, y: 0 }, BOX);
    const out = zoomAbout(view, 0.5, { x: 590, y: 390 }, BOX);
    expect(out.scale).toBe(2);
    expect(out.x).toBeLessThanOrEqual(0);
    expect(out.x).toBeGreaterThanOrEqual(BOX.width * (1 - out.scale));
    expect(out.y).toBeLessThanOrEqual(0);
    expect(out.y).toBeGreaterThanOrEqual(BOX.height * (1 - out.scale));
  });
});

describe("panBy", () => {
  it("moves a zoomed drawing as far as its edges allow", () => {
    const view = zoomAbout(FIT, 2, { x: 300, y: 200 }, BOX);
    expect(panBy(view, 40, -30, BOX)).toEqual({
      scale: 2,
      x: view.x + 40,
      y: view.y - 30,
    });
    expect(panBy(view, 10_000, 10_000, BOX)).toEqual({ scale: 2, x: 0, y: 0 });
    expect(panBy(view, -10_000, -10_000, BOX)).toEqual({
      scale: 2,
      x: -600,
      y: -400,
    });
  });

  it("does not move a drawing at fit", () => {
    expect(panBy(FIT, 50, 50, BOX)).toEqual(FIT);
  });
});

describe("wheelZoom", () => {
  it("zooms in about 1.15× a mouse notch up and out as much down", () => {
    const up = wheelZoom({ deltaY: -100, deltaMode: 0, ctrlKey: false });
    expect(up).toBeCloseTo(1.149, 3);
    expect(wheelZoom({ deltaY: 100, deltaMode: 0, ctrlKey: false })).toBe(
      1 / up,
    );
    // Firefox counts a notch in lines.
    expect(wheelZoom({ deltaY: -3, deltaMode: 1, ctrlKey: false })).toBeCloseTo(
      1.11,
      2,
    );
  });

  it("reads a trackpad pinch, Ctrl+wheel in small steps, ten times as eager", () => {
    expect(wheelZoom({ deltaY: -5, deltaMode: 0, ctrlKey: true })).toBeCloseTo(
      wheelZoom({ deltaY: -50, deltaMode: 0, ctrlKey: false }),
      10,
    );
  });
});
