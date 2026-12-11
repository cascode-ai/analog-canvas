import { describe, expect, it } from "vitest";

import { schematicLatinModernTextMetrics } from "../packages/derived/src/schematic-latin-modern-text-metrics.generated.ts";
import { schematicSansTextMetrics } from "../packages/derived/src/schematic-sans-text-metrics.generated.ts";
import { schematicSerifTextMetrics } from "../packages/derived/src/schematic-serif-text-metrics.generated.ts";
import { schematicTextMetrics } from "../packages/derived/src/schematic-text-metrics.generated.ts";
import { SCHEMATIC_FONT_UNICODE_RANGE } from "../packages/exporters/src/browser-fonts.ts";
import { SCHEMATIC_FONT_UNICODES } from "./generate-schematic-fonts.mjs";
import { greekGlyphs } from "../packages/exporters/src/greek-coverage.generated.ts";

/** The [first, last] code points of a CSS unicode-range list. */
function ranges(list) {
  return list.split(",").map((range) => {
    const [first, last = first] = range.trim().slice(2).split("-");
    return [Number.parseInt(first, 16), Number.parseInt(last, 16)];
  });
}

describe("the served schematic font (#1413)", () => {
  it("declares the characters its generator subsets", () => {
    expect(SCHEMATIC_FONT_UNICODE_RANGE).toBe(
      SCHEMATIC_FONT_UNICODES.join(","),
    );
  });

  it.each([
    ["Metropolis", schematicTextMetrics],
    ["the serif", schematicSerifTextMetrics],
    ["the sans", schematicSansTextMetrics],
    ["Latin Modern", schematicLatinModernTextMetrics],
  ])("holds every character %s label measurement measures", (_, table) => {
    const served = ranges(SCHEMATIC_FONT_UNICODE_RANGE);
    const missing = [...table.glyphs].filter((glyph) => {
      const point = glyph.codePointAt(0);
      return !served.some(([first, last]) => point >= first && point <= last);
    });
    expect(missing).toEqual([]);
  });
});

describe("Metropolis's Greek in the label tables (#2619)", () => {
  const advance = (glyph, style) =>
    schematicTextMetrics[style].advances[
      [...schematicTextMetrics.glyphs].indexOf(glyph)
    ];

  it("measures the variant letterforms a label may set, the variant phi among them", () => {
    for (const glyph of "ϑϕϖϰϱϵ") {
      expect(schematicTextMetrics.glyphs).toContain(glyph);
      expect(greekGlyphs).toContain(glyph);
    }
  });

  it("measures Greek in ICM Greek, drawn to Metropolis's size with Razavi's slender upright Phi", () => {
    // DejaVu Sans Bold sets Η 0.837 em wide and BoldOblique κ 0.710; ICM Greek
    // scales non-Phi Greek to Metropolis's cap and x heights, while Φ, φ and ϕ
    // keep Razavi's slender upright Symbol width across all four styles (#2701).
    expect(advance("Η", "bold")).toBeCloseTo(0.789, 3);
    expect(advance("κ", "boldItalic")).toBeCloseTo(0.671, 3);
    for (const style of ["plain", "bold", "italic", "boldItalic"]) {
      expect(advance("Φ", style)).toBeCloseTo(0.732, 3);
      expect(advance("φ", style)).toBeCloseTo(0.624, 3);
      expect(advance("ϕ", style)).toBeCloseTo(0.624, 3);
    }
    // Latin stays Metropolis's own.
    expect(advance("P", "bold")).toBeCloseTo(0.672, 3);
  });
});
