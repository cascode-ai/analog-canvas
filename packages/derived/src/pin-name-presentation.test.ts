import { createEmptyDocument } from "@icm/model";
import type { Rect, SchematicDocument } from "@icm/model";
import {
  InMemorySymbolResolver,
  builtInSymbols,
  type SymbolDefinition,
} from "@icm/symbols";
import { describe, expect, it } from "vitest";

import { resolvePinNamePresentations } from "./pin-name-presentation.js";
import { razaviTextbookProfile } from "./style-profile.js";
import { diagnoseVisualQuality } from "./visual.js";

type Orientation = "horizontal" | "along-pin" | undefined;

/** A made-up block: four names 20 apart on top, two on the bottom. */
function block(orientation: Orientation): SymbolDefinition {
  const pin = (
    name: string,
    x: number,
    y: number,
    direction: "north" | "south" | "west",
  ) => ({
    name,
    role: "passive",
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
    id: `probe-block-${orientation ?? "absent"}`,
    name: "Probe block",
    viewBox: { x: -70, y: -60, width: 140, height: 120 },
    pins: [
      pin("AVDD", -30, -50, "north"),
      pin("REFP", -10, -50, "north"),
      pin("REFN", 10, -50, "north"),
      pin("AVSS", 30, -50, "north"),
      pin("RDY", -10, 50, "south"),
      pin("CLK", 10, 50, "south"),
      pin("IN", -70, 0, "west"),
    ],
    primitives: [
      {
        kind: "rectangle",
        bounds: { x: -60, y: -40, width: 120, height: 80 },
        fill: "none",
      },
    ],
    variants: [],
  } as SymbolDefinition;
}

const placed = (
  rotation: 0 | 90 = 0,
): SchematicDocument["instances"][number] => ({
  id: "X1",
  symbolId: "probe",
  reference: "X1",
  placement: { position: { x: 200, y: 200 }, rotation, mirror: "none" },
});

const overlap = (a: Rect, b: Rect) =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;

function names(orientation: Orientation, rotation: 0 | 90 = 0) {
  return resolvePinNamePresentations(
    block(orientation),
    [],
    placed(rotation),
    razaviTextbookProfile,
  );
}

describe("pin name orientation (#2731)", () => {
  it("stands a north or south pin's name along the pin, inside the body", () => {
    const byName = new Map(names("along-pin").map((n) => [n.pin.name, n]));
    // Edge-side end leadLength + 4 inside the pin; baseline 4 off the pin line.
    expect(byName.get("REFP")).toMatchObject({
      position: { x: 194, y: 164 },
      alignment: "end",
      rotation: -90,
    });
    expect(byName.get("CLK")).toMatchObject({
      position: { x: 214, y: 236 },
      alignment: "start",
      rotation: -90,
    });
    // A west pin's lead is horizontal, so its name already runs along it.
    expect(byName.get("IN")).toMatchObject({ rotation: 0, alignment: "start" });
    const body = { x: 140, y: 160, width: 120, height: 80 };
    for (const name of ["AVDD", "REFP", "REFN", "AVSS", "RDY", "CLK"]) {
      const ink = byName.get(name)!.inkBounds;
      expect(ink.height).toBeGreaterThan(ink.width);
      expect(ink.x).toBeGreaterThanOrEqual(body.x);
      expect(ink.y).toBeGreaterThanOrEqual(body.y);
      expect(ink.x + ink.width).toBeLessThanOrEqual(body.x + body.width);
      expect(ink.y + ink.height).toBeLessThanOrEqual(body.y + body.height);
    }
  });

  it("keeps names on pins 20 apart clear of each other only when vertical", () => {
    const top = (orientation: Orientation) =>
      names(orientation)
        .filter((n) => n.pin.direction === "north")
        .map((n) => n.inkBounds);
    const pairs = (boxes: Rect[]) =>
      boxes.slice(1).map((box, index) => overlap(boxes[index]!, box));
    expect(pairs(top("along-pin"))).toEqual([false, false, false]);
    expect(pairs(top(undefined))).toEqual([true, true, true]);
  });

  it("turns with a quarter-turned block and never reads upside down", () => {
    for (const name of names("along-pin", 90))
      expect(name.rotation).toBe(name.pin.direction === "west" ? -90 : 0);
  });

  it("draws an absent or horizontal orientation as before", () => {
    const strip = (orientation: Orientation) =>
      names(orientation).map(({ pin, ...rest }) => ({
        name: pin.name,
        ...rest,
      }));
    expect(strip("horizontal")).toEqual(strip(undefined));
    expect(names(undefined).every((n) => n.rotation === 0)).toBe(true);
  });
});

describe("VISUAL_LABEL_OVERLAP measures pin names (#2731)", () => {
  function diagnose(
    orientation: Orientation,
    edit?: (document: SchematicDocument) => void,
  ) {
    const resolver = new InMemorySymbolResolver([
      ...builtInSymbols,
      { ...block(orientation), id: "probe" },
    ]);
    const document = createEmptyDocument("pin-names", "Pin names");
    document.instances.push(placed());
    edit?.(document);
    return diagnoseVisualQuality(document, resolver).filter(
      ({ code }) => code === "VISUAL_LABEL_OVERLAP",
    );
  }

  it("reports a block's horizontal names running together, edge by edge", () => {
    const findings = diagnose(undefined);
    expect(findings.map(({ parameters }) => parameters?.pinNames)).toEqual([
      "X1.AVDD, X1.REFP, X1.REFN, X1.AVSS",
      "X1.RDY, X1.CLK",
    ]);
    for (const finding of findings)
      expect(finding).toMatchObject({
        objectIds: ["X1"],
        severity: "warning",
        confidence: "low",
        gateEligible: false,
        parameters: { clusteredObjectCount: 1 },
      });
  });

  it("reports nothing once the names stand along their pins", () => {
    expect(diagnose("along-pin")).toEqual([]);
  });

  it("reports a label drawn over a pin name", () => {
    const findings = diagnose("along-pin", (document) => {
      document.annotations.push({
        id: "note",
        kind: "instance-label",
        content: { runs: [{ kind: "text", value: "BIAS" }] },
        anchor: { kind: "free", position: { x: 200, y: 232 } },
        alignment: "middle",
        rotation: 0,
        locked: false,
      } as SchematicDocument["annotations"][number]);
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.objectIds).toEqual(
      expect.arrayContaining(["note", "X1"]),
    );
    expect(findings[0]!.parameters?.pinNames).toMatch(/X1\.(RDY|CLK)/);
  });
});
