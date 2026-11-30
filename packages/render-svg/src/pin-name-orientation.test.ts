import { razaviTextbookProfile } from "@icm/derived";
import type { SymbolDefinition } from "@icm/symbols";
import { describe, expect, it } from "vitest";

import { renderVisiblePinNames } from "./symbol-render.js";

type Orientation = "horizontal" | "along-pin" | undefined;

function block(orientation: Orientation, role = "passive"): SymbolDefinition {
  const pin = (
    name: string,
    x: number,
    y: number,
    direction: "north" | "south",
  ) => ({
    name,
    role,
    at: { x, y },
    direction,
    presentation: {
      visibility: "visible" as const,
      leadLength: 10,
      showName: true,
      ...(orientation ? { nameOrientation: orientation } : {}),
    },
  });
  return {
    schemaVersion: 1,
    id: "probe-block",
    name: "Probe block",
    viewBox: { x: -40, y: -60, width: 80, height: 120 },
    pins: [pin("REFP", -10, -50, "north"), pin("CLK", 10, 50, "south")],
    primitives: [],
    variants: [],
  } as SymbolDefinition;
}

const render = (symbol: SymbolDefinition, rotation: 0 | 90 = 0) =>
  renderVisiblePinNames(
    symbol,
    [],
    {
      id: "X1",
      symbolId: symbol.id,
      placement: { position: { x: 200, y: 200 }, rotation, mirror: "none" },
    },
    razaviTextbookProfile,
  );

describe("rendered pin name orientation (#2731)", () => {
  it("turns a north or south name about its anchor to read up the pin", () => {
    const svg = render(block("along-pin"));
    expect(svg).toContain(
      '<g transform="rotate(-90 194 164)"><text data-pin-name="REFP" x="194" y="164" text-anchor="end"',
    );
    expect(svg).toContain(
      '<g transform="rotate(-90 214 236)"><text data-pin-name="CLK" x="214" y="236" text-anchor="start"',
    );
  });

  it("turns a complement bar with its name", () => {
    const symbol = block("along-pin", "output-complement");
    for (const pin of symbol.pins) pin.presentation.textStyle = "math-symbol";
    const svg = render(symbol);
    const group = svg.slice(0, svg.indexOf("</g>"));
    expect(group.startsWith('<g transform="rotate(-90 194 164)">')).toBe(true);
    // The bar follows its text inside the same rotated group.
    expect(group.slice(group.indexOf("</text>") + 7)).not.toBe("");
  });

  it("writes a quarter-turned block's names upright", () => {
    expect(render(block("along-pin"), 90)).not.toContain("rotate(");
  });

  it("writes an absent or horizontal orientation byte-identically", () => {
    const absent = render(block(undefined));
    expect(render(block("horizontal"))).toBe(absent);
    expect(absent).not.toContain("rotate(");
    expect(absent).toContain('text-anchor="middle"');
  });
});
