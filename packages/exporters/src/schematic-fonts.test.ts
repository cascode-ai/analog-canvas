import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import { describe, expect, it } from "vitest";

const BOLD = fileURLToPath(
  new URL("../fonts/ICMSchematic-Bold.ttf", import.meta.url),
);

/** The drawn width of one bold line in the shipped schematic face. */
function inkWidth(text: string): number {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="200"><text x="10" y="150" font-family="ICM Schematic" font-weight="bold" font-size="100">${text}</text></svg>`;
  const box = new Resvg(svg, {
    font: { fontFiles: [BOLD], loadSystemFonts: false },
  }).innerBBox();
  return box?.width ?? 0;
}

describe("the schematic face", () => {
  it("gives the underscore its own width, so CMD_P does not draw it under the P", () => {
    // Metropolis kerns the underscore by a third of an em on each side; the
    // shipped faces map it to an unkerned copy. Width: about 0.68 em.
    expect(inkWidth("CMD_P") - inkWidth("CMDP")).toBeGreaterThan(60);
  });
});

interface ShippedFace {
  file: string;
  weight: "normal" | "bold";
  style: "normal" | "italic";
}

const REGULAR: ShippedFace = {
  file: fileURLToPath(
    new URL("../fonts/ICMSchematic-Regular.ttf", import.meta.url),
  ),
  weight: "normal",
  style: "normal",
};
const BOLD_FACE: ShippedFace = {
  file: BOLD,
  weight: "bold",
  style: "normal",
};
const ITALIC: ShippedFace = {
  file: fileURLToPath(
    new URL("../fonts/ICMSchematic-RegularItalic.ttf", import.meta.url),
  ),
  weight: "normal",
  style: "italic",
};
const BOLD_ITALIC: ShippedFace = {
  file: fileURLToPath(
    new URL("../fonts/ICMSchematic-BoldItalic.ttf", import.meta.url),
  ),
  weight: "bold",
  style: "italic",
};
const FACES: readonly ShippedFace[] = [REGULAR, BOLD_FACE, ITALIC, BOLD_ITALIC];

function resvgGlyph(text: string, face: ShippedFace): Resvg {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><text x="50" y="200" font-family="ICM Schematic" font-weight="${face.weight}" font-style="${face.style}" font-size="100">${text}</text></svg>`;
  return new Resvg(svg, {
    font: { fontFiles: [face.file], loadSystemFonts: false },
  });
}

/** The ink box of `text` at 100 units in one shipped schematic face. */
function ink(text: string, face: ShippedFace) {
  const box = resvgGlyph(text, face).innerBBox();
  if (!box) throw new Error(`${text} draws nothing`);
  return {
    left: box.x - 50,
    right: box.x + box.width - 50,
    top: 200 - box.y,
    bottom: box.y + box.height - 200,
  };
}

/**
 * Horizontal ink runs and counter widths across row `y` of a glyph set on
 * baseline 200 at 100 units, measured from alpha >= 0.5 against a clear sheet.
 */
function scanlineRuns(
  text: string,
  face: ShippedFace,
  y: number,
): { strokes: number[]; gaps: number[] } {
  const rendered = resvgGlyph(text, face).render();
  // Resvg copies the entire image each time its pixels getter is read.
  const pixels = rendered.pixels;
  const strokes: number[] = [];
  const gaps: number[] = [];
  let run = 0;
  let inInk: boolean | null = null;
  for (let x = 0; x < rendered.width; x += 1) {
    const alpha = pixels[(y * rendered.width + x) * 4 + 3] ?? 0;
    const opaque = alpha >= 128;
    if (inInk === null) {
      if (opaque) {
        inInk = true;
        run = 1;
      }
      continue;
    }
    if (opaque === inInk) {
      run += 1;
    } else {
      (inInk ? strokes : gaps).push(run);
      inInk = opaque;
      run = 1;
    }
  }
  if (inInk === true) strokes.push(run);
  return { strokes, gaps: gaps.slice(0, Math.max(0, strokes.length - 1)) };
}

describe("Metropolis's Greek (#2619)", () => {
  it.each(FACES)("stands on Metropolis's lines in $file", (face) => {
    // Capitals at the cap height, lower case at the x height, a descender
    // no deeper than p's: within a unit at 100.
    const latin = (text: string) => ink(text, face);
    expect(ink("Φ", face).top).toBeCloseTo(latin("H").top, 0);
    expect(ink("κ", face).top).toBeCloseTo(latin("x").top, 0);
    expect(ink("φ", face).bottom).toBeLessThanOrEqual(latin("p").bottom + 1);
    expect(ink("ϕ", face).bottom).toBeLessThanOrEqual(latin("p").bottom + 1);
  });

  it("draws φ, ϕ and Φ upright and slender like Razavi's Symbol phi across weights and slants (#2701)", () => {
    const boldStem = scanlineRuns("H", BOLD_FACE, 180).strokes[0];
    if (boldStem === undefined) throw new Error("Expected bold H stem");

    for (const [glyph, midlineY, minTop] of [
      ["φ", 174, 71],
      ["ϕ", 174, 71],
      ["Φ", 166, 68],
    ] as const) {
      const plainBox = ink(glyph, REGULAR);
      expect(plainBox.top).toBeGreaterThanOrEqual(minTop);
      for (const face of FACES) {
        const box = ink(glyph, face);
        // Upright across italic/boldItalic schematic labels: horizontal bounds stay unslanted.
        expect(box.left).toBe(plainBox.left);
        expect(box.right).toBe(plainBox.right);
        expect(box.top).toBe(plainBox.top);

        // Closed oval pierced by a thin upright stem with two wide-open counters.
        const { strokes, gaps } = scanlineRuns(glyph, face, midlineY);
        expect(strokes).toHaveLength(3);
        expect(gaps).toHaveLength(2);
        const [leftBowl = 0, centerStem = 0, rightBowl = 0] = strokes;
        const [leftCounter = 0, rightCounter = 0] = gaps;
        expect(centerStem).toBeLessThan(boldStem * 0.5);
        expect(leftBowl).toBeLessThan(boldStem * 0.8);
        expect(rightBowl).toBeLessThan(boldStem * 0.8);
        expect(leftCounter).toBeGreaterThan(centerStem * 2);
        expect(rightCounter).toBeGreaterThan(centerStem * 2);
      }
    }
  });
});
