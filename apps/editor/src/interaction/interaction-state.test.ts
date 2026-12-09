import { describe, expect, it } from "vitest";

import {
  activateInteractionTool,
  freeWireDraftTarget,
  interactionReducer,
  interactionTool,
} from "./interaction-state";

describe("editor interaction state", () => {
  it("keeps identical hover targets render-free without merging different electrical targets", () => {
    const target = {
      kind: "route" as const,
      routeId: "r1",
      segmentIndex: 0,
      point: { x: 10, y: 20 },
    };
    const state = interactionReducer(activateInteractionTool("wire"), {
      type: "set-wire-preview",
      target,
    });
    expect(
      interactionReducer(state, {
        type: "set-wire-preview",
        target: { ...target, point: { x: 10, y: 20 } },
      }),
    ).toBe(state);
    expect(
      interactionReducer(state, {
        type: "set-wire-preview",
        target: { ...target, routeId: "r2" },
      }),
    ).not.toBe(state);
    expect(
      interactionReducer(state, {
        type: "set-wire-preview",
        target: { ...target, segmentIndex: 1 },
      }),
    ).not.toBe(state);
    const drawing = interactionReducer(activateInteractionTool("rectangle"), {
      type: "set-drawing-hover",
      point: { x: 10, y: 20 },
    });
    expect(
      interactionReducer(drawing, {
        type: "set-drawing-hover",
        point: { x: 10, y: 20 },
      }),
    ).toBe(drawing);
    const snapped = interactionReducer(drawing, {
      type: "set-drawing-snap",
      point: { x: 10, y: 20 },
    });
    expect(
      interactionReducer(snapped, {
        type: "set-drawing-snap",
        point: { x: 10, y: 20 },
      }),
    ).toBe(snapped);
    expect(
      interactionReducer(snapped, { type: "set-drawing-hover", point: null }),
    ).not.toBe(snapped);
  });
  it("makes creation modes mutually exclusive", () => {
    const drawing = activateInteractionTool("arrow");
    expect(drawing.kind).toBe("drawing");

    const wiring = interactionReducer(drawing, {
      type: "activate-tool",
      tool: "wire",
    });
    expect(wiring).toEqual({
      kind: "wire",
      source: null,
      sourceRevision: null,
      preview: null,
      steps: [],
      routingMode: "orthogonal",
      cornerOrder: "auto",
    });
    expect(interactionTool(wiring)).toBe("wire");
  });

  it("keeps an in-progress wire when Wire is activated again", () => {
    const source = {
      endpoint: { kind: "junction" as const, junctionId: "J1" },
      netId: "n1",
      connection: {
        endpoint: { kind: "junction" as const, junctionId: "J1" },
        contactPoint: { x: 10, y: 20 },
        gridLanding: { x: 10, y: 20 },
        escapePath: [],
        outward: null,
      },
      preludeEdits: [],
    };
    let state = activateInteractionTool("wire");
    state = interactionReducer(state, {
      type: "set-wire-source",
      source,
      sourceRevision: 7,
    });
    state = interactionReducer(state, {
      type: "set-wire-steps",
      update: [
        {
          point: { x: 30, y: 20 },
          routingMode: "orthogonal",
          cornerOrder: "auto",
        },
      ],
    });

    expect(
      interactionReducer(state, { type: "activate-tool", tool: "wire" }),
    ).toBe(state);
  });

  it("switches only the active Wire constraint and preserves authored steps", () => {
    let state = activateInteractionTool("wire");
    state = interactionReducer(state, {
      type: "set-wire-steps",
      update: [
        {
          point: { x: 30, y: 20 },
          routingMode: "orthogonal",
          cornerOrder: "auto",
        },
      ],
    });
    // The corner cycle now names the mode it wants; a two-way toggle could
    // not reach the third shape.
    state = interactionReducer(state, {
      type: "set-wire-routing-mode",
      mode: "octilinear",
    });
    expect(state).toMatchObject({
      kind: "wire",
      routingMode: "octilinear",
      steps: [{ routingMode: "orthogonal" }],
    });
  });

  it("keeps in-progress drawing geometry when the same tool is activated", () => {
    let state = activateInteractionTool("arrow");
    state = interactionReducer(state, {
      type: "set-drawing-source",
      point: { x: 10, y: 20 },
    });
    state = interactionReducer(state, {
      type: "set-drawing-hover",
      point: { x: 80, y: 20 },
    });

    expect(
      interactionReducer(state, { type: "activate-tool", tool: "arrow" }),
    ).toBe(state);
  });

  it("cancels every creation mode to one idle state", () => {
    for (const tool of [
      "wire",
      "construction-line",
      "arrow",
      "rectangle",
    ] as const) {
      expect(
        interactionReducer(activateInteractionTool(tool), { type: "cancel" }),
      ).toEqual({ kind: "idle" });
    }
  });

  it("clears drawing geometry without leaving the active drawing tool", () => {
    let state = activateInteractionTool("construction-line");
    state = interactionReducer(state, {
      type: "set-drawing-source",
      point: { x: 10, y: 20 },
    });
    state = interactionReducer(state, {
      type: "set-drawing-waypoints",
      update: [{ x: 30, y: 20 }],
    });
    state = interactionReducer(state, { type: "clear-drawing" });

    expect(state).toEqual({
      kind: "drawing",
      tool: "construction-line",
      source: null,
      hover: null,
      waypoints: [],
      snapPoint: null,
    });
  });

  it("clears committed Wire geometry without leaving Wire mode", () => {
    let state = activateInteractionTool("wire");
    state = interactionReducer(state, {
      type: "set-wire-source",
      source: {
        endpoint: { kind: "junction", junctionId: "j1" },
        netId: "n1",
        connection: {
          endpoint: { kind: "junction", junctionId: "j1" },
          contactPoint: { x: 10, y: 20 },
          gridLanding: { x: 10, y: 20 },
          escapePath: [],
          outward: null,
        },
        preludeEdits: [],
      },
      sourceRevision: 7,
    });
    state = interactionReducer(state, {
      type: "set-wire-preview",
      target: freeWireDraftTarget({ x: 30, y: 20 }),
    });
    state = interactionReducer(state, {
      type: "set-wire-steps",
      update: [
        {
          point: { x: 20, y: 20 },
          routingMode: "orthogonal",
          cornerOrder: "auto",
        },
      ],
    });

    expect(interactionReducer(state, { type: "complete-wire" })).toEqual({
      kind: "wire",
      source: null,
      sourceRevision: null,
      preview: null,
      steps: [],
      routingMode: "orthogonal",
      cornerOrder: "auto",
    });
  });

  it("carries component parameters and annotation choices only while placing", () => {
    const state = interactionReducer(
      { kind: "idle" },
      {
        type: "place-component",
        placement: {
          kind: "symbol",
          symbolId: "nmos",
          parameters: { w: "2u", l: "150n", m: "2" },
          initialRotation: 90,
          showReference: false,
          referenceText: "MIN",
          showValue: true,
        },
      },
    );
    expect(state).toEqual({
      kind: "placing-component",
      placement: {
        kind: "symbol",
        symbolId: "nmos",
        parameters: { w: "2u", l: "150n", m: "2" },
        initialRotation: 90,
        showReference: false,
        referenceText: "MIN",
        showValue: true,
      },
      rotation: 90,
      mirror: "none",
      previewPoint: null,
    });
    expect(interactionReducer(state, { type: "cancel" })).toEqual({
      kind: "idle",
    });
  });

  it("keeps repeated Copy idempotent and replaces it atomically with a tool", () => {
    const clipboard = { ids: ["M1"] };
    const copying = interactionReducer<{ ids: string[] }>(
      { kind: "idle" },
      {
        type: "begin-copy-placement",
        clipboard,
        anchor: { x: 10, y: 20 },
      },
    );
    const previewing = interactionReducer(copying, {
      type: "set-copy-preview",
      point: { x: 40, y: 50 },
    });
    const rotated = interactionReducer(previewing, {
      type: "rotate-copy",
      deltaDegrees: 90,
    });
    const mirrored = interactionReducer(rotated, {
      type: "mirror-copy",
      direction: "left-right",
    });
    expect(mirrored).toMatchObject({
      kind: "copy-placement",
      copy: {
        previewPoint: { x: 40, y: 50 },
        orientationOperations: [
          { kind: "rotate", deltaDegrees: 90 },
          { kind: "reflect", direction: "left-right" },
        ],
      },
    });

    expect(
      interactionReducer(mirrored, {
        type: "begin-copy-placement",
        clipboard: { ids: ["M2"] },
        anchor: { x: 0, y: 0 },
      }),
    ).toBe(mirrored);
    expect(
      interactionReducer(mirrored, {
        type: "activate-tool",
        tool: "wire",
      }),
    ).toEqual({
      kind: "wire",
      source: null,
      sourceRevision: null,
      preview: null,
      steps: [],
      routingMode: "orthogonal",
      cornerOrder: "auto",
    });
  });

  it("resumes a copy carried from another tab with its turns and flips", () => {
    const operations = [
      { kind: "rotate", deltaDegrees: 90 },
      { kind: "reflect", direction: "top-bottom" },
    ] as const;
    const resumed = interactionReducer<{ ids: string[] }>(
      { kind: "idle" },
      {
        type: "begin-copy-placement",
        clipboard: { ids: ["M1"] },
        anchor: { x: 10, y: 20 },
        orientationOperations: operations,
      },
    );
    expect(resumed).toMatchObject({
      kind: "copy-placement",
      copy: {
        sequence: 1,
        previewPoint: null,
        orientationOperations: operations,
      },
    });
    const rotated = interactionReducer(resumed, {
      type: "rotate-copy",
      deltaDegrees: -90,
    });
    // The carried list is copied, never shared with the tab it came from.
    expect(operations).toHaveLength(2);
    expect(
      rotated.kind === "copy-placement" && rotated.copy.orientationOperations,
    ).toHaveLength(3);
  });

  it("does not republish an unchanged snapped copy preview point", () => {
    const copying = interactionReducer<{ ids: string[] }>(
      { kind: "idle" },
      {
        type: "begin-copy-placement",
        clipboard: { ids: ["M1"] },
        anchor: { x: 10, y: 20 },
      },
    );
    const previewing = interactionReducer(copying, {
      type: "set-copy-preview",
      point: { x: 40, y: 50 },
    });

    expect(
      interactionReducer(previewing, {
        type: "set-copy-preview",
        point: { x: 40, y: 50 },
      }),
    ).toBe(previewing);
  });

  it("owns the complete VDD rail gesture and exits after commit", () => {
    let state = interactionReducer(
      { kind: "idle" },
      { type: "begin-vdd-rail", netName: "VDD" },
    );
    state = interactionReducer(state, {
      type: "set-vdd-rail-preview",
      point: { x: 20, y: 30 },
    });
    state = interactionReducer(state, {
      type: "set-vdd-rail-start",
      point: { x: 20, y: 30 },
    });
    state = interactionReducer(state, {
      type: "set-vdd-rail-preview",
      point: { x: 120, y: 30 },
    });

    expect(state).toEqual({
      kind: "placing-vdd-rail",
      netName: "VDD",
      start: { x: 20, y: 30 },
      previewPoint: { x: 120, y: 30 },
    });
    expect(interactionReducer(state, { type: "complete-vdd-rail" })).toEqual({
      kind: "idle",
    });
  });

  it("owns keyboard selection move as one cancellable pointer-mode interaction", () => {
    const moving = interactionReducer(
      { kind: "idle" },
      { type: "begin-selection-move" },
    );
    expect(moving).toEqual({ kind: "moving-selection" });
    expect(interactionTool(moving)).toBe("pointer");
    expect(interactionReducer(moving, { type: "begin-selection-move" })).toBe(
      moving,
    );
    expect(interactionReducer(moving, { type: "cancel" })).toEqual({
      kind: "idle",
    });
  });
});
