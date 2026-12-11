import { createRoutePath } from "@icm/model";
import { describe, expect, it } from "vitest";

import { createEmptyDocument } from "@icm/model";

import { planSelectionMove, selectionMovePitch } from "./selection-move-plan";

describe("the step a selection moves by", () => {
  const plan = (
    overrides: Partial<ReturnType<typeof planSelectionMove>> = {},
  ): ReturnType<typeof planSelectionMove> => ({
    intent: "move-selection",
    instanceIds: [],
    translatedRouteIds: [],
    translatedJunctionIds: [],
    looseRouteIds: [],
    previewObjectIds: [],
    independentAnnotationIds: ["label-a", "label-b"],
    draftingIds: ["note-1"],
    fixedObjectIds: [],
    ...overrides,
  });

  it("moves labels and drawing objects together on the label grid", () => {
    // One label dragged alone takes the label grid's step; several dragged
    // together take the same step.
    expect(
      selectionMovePitch(plan(), createEmptyDocument("cell", "Cell"), 5),
    ).toBe(5);
  });

  it("keeps parts and wires on the drawing grid", () => {
    for (const overrides of [
      { instanceIds: ["R1"] },
      { translatedRouteIds: ["w1"] },
      { translatedJunctionIds: ["j1"] },
      { looseRouteIds: ["w2"] },
    ])
      expect(
        selectionMovePitch(
          plan(overrides),
          createEmptyDocument("cell", "Cell"),
          5,
        ),
      ).toBe(10);
  });

  it("keeps a rectangle on the electrical grid alongside fine-pitch labels", () => {
    const document = createEmptyDocument("cell", "Cell");
    const center = { x: 100, y: 100 };
    document.drafting = {
      objects: [
        {
          id: "box",
          kind: "rectangle",
          center,
          width: 100,
          height: 60,
          anchor: { kind: "free", position: center },
          rotation: 0,
          zIndex: 0,
          locked: false,
          lineStyle: "solid",
        },
      ],
    };
    expect(
      selectionMovePitch(plan({ draftingIds: ["box"] }), document, 5),
    ).toBe(10);
  });
});

describe("selection move plan", () => {
  it("plans selected loose wires without searching every Route per endpoint", () => {
    const document = createEmptyDocument("loose", "Loose");
    document.nets.push({ id: "net", terminals: [] });
    for (let index = 0; index < 3; index++) {
      document.junctions.push(
        { id: `a${index}`, netId: "net", position: { x: 0, y: index * 100 } },
        { id: `b${index}`, netId: "net", position: { x: 100, y: index * 100 } },
      );
      document.routes.push(
        createRoutePath({
          id: `wire-${index}`,
          netId: "net",
          start: { kind: "junction", junctionId: `a${index}` },
          end: { kind: "junction", junctionId: `b${index}` },
          bends: [],
          modes: ["manual"],
        }),
      );
    }
    const originalFind = Array.prototype.find;
    const originalFilter = Array.prototype.filter;
    let routeSearches = 0;
    Array.prototype.find = function (
      this: unknown[],
      ...args: Parameters<typeof originalFind>
    ) {
      if (this === document.routes) routeSearches++;
      return originalFind.apply(this, args);
    };
    Array.prototype.filter = function (
      this: unknown[],
      ...args: Parameters<typeof originalFilter>
    ) {
      if (this === document.routes) routeSearches++;
      return originalFilter.apply(this, args);
    };
    let result: ReturnType<typeof planSelectionMove>;
    try {
      result = planSelectionMove(document, {
        instanceIds: [],
        routeIds: ["wire-0", "wire-1", "wire-2"],
        junctionIds: [],
        annotationIds: [],
        draftingIds: [],
      });
    } finally {
      Array.prototype.find = originalFind;
      Array.prototype.filter = originalFilter;
    }
    expect(result).toEqual({
      intent: "move-selection",
      instanceIds: [],
      translatedRouteIds: ["wire-0", "wire-1", "wire-2"],
      translatedJunctionIds: ["a0", "a1", "a2", "b0", "b1", "b2"],
      looseRouteIds: ["wire-0", "wire-1", "wire-2"],
      previewObjectIds: [
        "a0",
        "a1",
        "a2",
        "b0",
        "b1",
        "b2",
        "wire-0",
        "wire-1",
        "wire-2",
      ],
      independentAnnotationIds: [],
      draftingIds: [],
      fixedObjectIds: [],
    });
    expect(routeSearches).toBe(0);
  });
  it("keeps an internal wire, its Junction, and anchored labels in one visual closure", () => {
    const document = createEmptyDocument("doc", "Doc");
    document.instances.push(
      {
        id: "R1",
        symbolId: "resistor",
        placement: {
          position: { x: 100, y: 100 },
          rotation: 0,
          mirror: "none",
        },
      },
      {
        id: "R2",
        symbolId: "resistor",
        placement: {
          position: { x: 300, y: 100 },
          rotation: 0,
          mirror: "none",
        },
      },
    );
    document.nets.push({
      id: "n1",

      terminals: [
        { instanceId: "R1", pinName: "1" },
        { instanceId: "R2", pinName: "1" },
      ],
    });
    document.junctions.push({
      id: "J1",
      netId: "n1",
      position: { x: 200, y: 100 },
    });
    document.routes.push(
      createRoutePath({
        id: "wire-left",
        netId: "n1",
        start: { kind: "terminal", instanceId: "R1", pinName: "1" },
        end: { kind: "junction", junctionId: "J1" },
        bends: [],
        modes: ["manual"],
      }),
      createRoutePath({
        id: "wire-right",
        netId: "n1",
        start: { kind: "junction", junctionId: "J1" },
        end: { kind: "terminal", instanceId: "R2", pinName: "1" },
        bends: [],
        modes: ["manual"],
      }),
    );
    document.annotations.push({
      id: "label-r1",
      kind: "instance-label",
      content: { runs: [{ kind: "text", value: "R1" }] },
      alignment: "start",
      rotation: 0,
      locked: false,
      anchor: {
        kind: "object",
        objectId: "R1",
        localOffset: { x: 10, y: 10 },
        fallbackPosition: { x: 110, y: 110 },
      },
    });

    const plan = planSelectionMove(document, {
      instanceIds: ["R1", "R2"],
      routeIds: [],
      junctionIds: [],
      annotationIds: [],
      draftingIds: [],
    });

    expect(plan.intent).toBe("move-selection");
    expect(plan.translatedRouteIds).toEqual(["wire-left", "wire-right"]);
    expect(plan.translatedJunctionIds).toEqual(["J1"]);
    expect(plan.previewObjectIds).toEqual(
      expect.arrayContaining([
        "R1",
        "R2",
        "J1",
        "wire-left",
        "wire-right",
        "label-r1",
      ]),
    );
  });

  it("carries an explicitly selected Junction using the same closure as the engine", () => {
    const document = createEmptyDocument("doc", "Doc");
    document.junctions.push({
      id: "J1",
      netId: "n1",
      position: { x: 100, y: 100 },
    });
    const plan = planSelectionMove(document, {
      instanceIds: [],
      routeIds: [],
      junctionIds: ["J1"],
      annotationIds: [],
      draftingIds: [],
    });
    expect(plan.intent).toBe("move-selection");
    expect(plan.translatedJunctionIds).toEqual(["J1"]);
    expect(plan.fixedObjectIds).toEqual([]);
  });

  it("moves an explicitly selected anchored label independently but not twice with its host", () => {
    const document = createEmptyDocument("doc", "Doc");
    document.instances.push({
      id: "R1",
      symbolId: "resistor",
      placement: {
        position: { x: 100, y: 100 },
        rotation: 0,
        mirror: "none",
      },
    });
    document.annotations.push({
      id: "label-r1",
      kind: "instance-label",
      binding: { kind: "instance-reference", instanceId: "R1" },
      anchor: {
        kind: "object",
        objectId: "R1",
        localOffset: { x: 10, y: -20 },
        fallbackPosition: { x: 110, y: 80 },
      },
      alignment: "start",
      rotation: 0,
      locked: false,
    });

    const labelOnly = planSelectionMove(document, {
      instanceIds: [],
      routeIds: [],
      junctionIds: [],
      annotationIds: ["label-r1"],
      draftingIds: [],
    });
    expect(labelOnly.independentAnnotationIds).toEqual(["label-r1"]);
    expect(labelOnly.previewObjectIds).toContain("label-r1");

    const withHost = planSelectionMove(document, {
      instanceIds: ["R1"],
      routeIds: [],
      junctionIds: [],
      annotationIds: ["label-r1"],
      draftingIds: [],
    });
    expect(withHost.independentAnnotationIds).toEqual([]);
    expect(withHost.previewObjectIds).toEqual(
      expect.arrayContaining(["R1", "label-r1"]),
    );
  });

  it("allows moving a lone selected power-rail label while suppressing independent drift during partial rail moves (#2809)", () => {
    const document = createEmptyDocument("cell", "Cell");
    document.nets.push({ id: "VDD", terminals: [] });
    document.junctions.push(
      { id: "j1", netId: "VDD", position: { x: 0, y: 0 } },
      { id: "j2", netId: "VDD", position: { x: 200, y: 0 } },
    );
    document.routes.push({
      ...createRoutePath({
        id: "rail-1",
        netId: "VDD",
        start: { kind: "junction", junctionId: "j1" },
        end: { kind: "junction", junctionId: "j2" },
        bends: [],
        modes: ["manual"],
      }),
      presentation: "power-rail",
    });
    document.annotations.push({
      id: "vdd-label",
      kind: "power-label",
      netId: "VDD",
      anchor: {
        kind: "object",
        objectId: "j2",
        localOffset: { x: 10, y: 0 },
        fallbackPosition: { x: 210, y: 0 },
      },
      alignment: "start",
      rotation: 0,
      locked: false,
    });

    const loneLabel = planSelectionMove(document, {
      instanceIds: [],
      routeIds: [],
      junctionIds: [],
      annotationIds: ["vdd-label"],
      draftingIds: [],
    });
    expect(loneLabel.independentAnnotationIds).toEqual(["vdd-label"]);
    expect(loneLabel.previewObjectIds).toContain("vdd-label");

    const partialRail = planSelectionMove(document, {
      instanceIds: [],
      routeIds: [],
      junctionIds: ["j2"],
      annotationIds: ["vdd-label"],
      draftingIds: [],
    });
    expect(partialRail.independentAnnotationIds).toEqual([]);
    expect(partialRail.slidingRailJunctionIds).toEqual(["j2"]);
  });
});
