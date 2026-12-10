import { describe, expect, it } from "vitest";

import {
  createHierarchicalBlockGeometry,
  freeHierarchicalBlockOffsets,
  hierarchicalBlockBodySize,
  hierarchicalBlockLabelWarnings,
  type HierarchicalBlockTerminal,
} from "./hierarchical-block-geometry.js";

const terminal = (name: string): HierarchicalBlockTerminal => ({
  id: name,
  name,
  direction: "inout",
});

describe("top and bottom Pin names at a 20 pitch (#2888)", () => {
  const terminals = ["in", "out", "vss", "vbn_ztc"].map(terminal);
  const presentation = {
    pinPlacements: [
      { terminalId: "in", side: "west" as const, offset: 0 },
      { terminalId: "out", side: "east" as const, offset: 0 },
      { terminalId: "vss", side: "south" as const, offset: 0 },
      { terminalId: "vbn_ztc", side: "south" as const, offset: 20 },
    ],
  };

  it("reads crowded bottom names upward and sizes the body for them", () => {
    const block = createHierarchicalBlockGeometry(terminals, presentation, {
      fitNames: true,
    });
    const orientation = (name: string) =>
      block.pins.find((pin) => pin.name === name)!.presentation.nameOrientation;
    expect(orientation("vss")).toBe("along-pin");
    expect(orientation("vbn_ztc")).toBe("along-pin");
    expect(orientation("in")).toBeUndefined();
    const size = hierarchicalBlockBodySize(terminals, presentation, {
      fitNames: true,
    });
    // vbn_ztc (≈70 long) rises from the bottom edge clear of the side row.
    expect(size.height / 2).toBeGreaterThanOrEqual(4 + 70 + 4);
  });

  it("keeps a lone top or bottom name level, as before", () => {
    const lone = createHierarchicalBlockGeometry(["in", "vdd"].map(terminal), {
      pinPlacements: [
        { terminalId: "in", side: "west", offset: 0 },
        { terminalId: "vdd", side: "north", offset: 0 },
      ],
    });
    expect(
      lone.pins.find((pin) => pin.name === "vdd")!.presentation.nameOrientation,
    ).toBeUndefined();
  });

  it("warns when explicit edges leave an upward name over a side name", () => {
    expect(
      hierarchicalBlockLabelWarnings(terminals, {
        ...presentation,
        bodyBounds: { left: -40, right: 40, top: -20, bottom: 20 },
      }),
    ).toEqual([expect.stringContaining("vbn_ztc")]);
  });

  it("shrinks fitted block body height to keep 10 units from corners at 20 pitch (#2886)", () => {
    const fourBias = ["b0", "b1", "b2", "b3"].map((name) => ({
      id: name,
      name,
      direction: "input" as const,
    }));
    const fourPlaced = {
      pinPlacements: [
        { terminalId: "b0", side: "west" as const, offset: -30 },
        { terminalId: "b1", side: "west" as const, offset: -10 },
        { terminalId: "b2", side: "west" as const, offset: 10 },
        { terminalId: "b3", side: "west" as const, offset: 30 },
      ],
    };
    expect(
      hierarchicalBlockBodySize(fourBias, fourPlaced, { fitNames: true }),
    ).toEqual({ width: 80, height: 80 });

    const limiter14 = Array.from({ length: 14 }, (_, i) => ({
      id: `p${i}`,
      name: `p${i}`,
      direction: "input" as const,
    }));
    const limiterPlaced = {
      pinPlacements: limiter14.map((item, i) => ({
        terminalId: item.id,
        side: "west" as const,
        offset: -130 + i * 20,
      })),
    };
    expect(
      hierarchicalBlockBodySize(limiter14, limiterPlaced, { fitNames: true }),
    ).toEqual({ width: 80, height: 280 });

    expect(freeHierarchicalBlockOffsets([0], 40).slice(0, 3)).toEqual([
      -40, 40, -80,
    ]);
  });

  it("preserves 20-unit corner clearance for legacy undersized minimumBodySize while honoring 10-unit minimumBodySize (#2886)", () => {
    const eastTwo = ["e0", "e1"].map(terminal);
    const eastAt20 = [
      { terminalId: "e0", side: "east" as const, offset: 20 },
      { terminalId: "e1", side: "east" as const, offset: -20 },
    ];
    expect(
      hierarchicalBlockBodySize(eastTwo, {
        minimumBodySize: { width: 80, height: 50 },
        pinPlacements: eastAt20,
      }),
    ).toEqual({ width: 80, height: 80 });
    expect(
      hierarchicalBlockBodySize(eastTwo, {
        minimumBodySize: { width: 80, height: 60 },
        pinPlacements: eastAt20,
      }),
    ).toEqual({ width: 80, height: 60 });
  });
});
