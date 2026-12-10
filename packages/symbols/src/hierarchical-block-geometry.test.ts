import { describe, expect, it } from "vitest";

import {
  createHierarchicalBlockGeometry,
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
});
