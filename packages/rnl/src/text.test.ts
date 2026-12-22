import { RichTextDocumentSchema, type RichTextRun } from "@icm/model";
import { describe, expect, it } from "vitest";

import {
  acRichText,
  acTextContent,
  mathFormulaOf,
  rnlTextLines,
} from "./text.js";

const plain = { level: 0, bold: false, italic: false, overline: false };

describe("rich text as RNL runs", () => {
  it("keeps an italic first letter and an upright subscript apart", () => {
    expect(
      rnlTextLines({
        runs: [
          {
            kind: "span",
            style: "italic",
            children: [{ kind: "text", value: "M" }],
          },
          {
            kind: "span",
            style: "subscript",
            children: [{ kind: "text", value: "1" }],
          },
        ],
      }),
    ).toEqual({
      lines: [
        [
          { kind: "text", text: "M", style: { ...plain, italic: true } },
          { kind: "text", text: "1", style: { ...plain, level: -1 } },
        ],
      ],
      formulas: 0,
    });
  });

  it("draws one bar over a letter and its script (#2826)", () => {
    const barred: RichTextRun[] = [
      {
        kind: "span",
        style: "overbar",
        children: [
          {
            kind: "span",
            style: "italic",
            children: [{ kind: "text", value: "Φ" }],
          },
          {
            kind: "span",
            style: "subscript",
            children: [{ kind: "text", value: "1" }],
          },
        ],
      },
      { kind: "text", value: "x" },
    ];
    expect(acRichText(rnlTextLines({ runs: barred }).lines)).toEqual({
      runs: barred,
    });
  });

  it("nests scripts, bold and overbars, and folds case", () => {
    const { lines } = rnlTextLines({
      runs: [
        {
          kind: "span",
          style: "bold",
          children: [
            {
              kind: "span",
              style: "superscript",
              children: [
                {
                  kind: "span",
                  style: "superscript",
                  children: [{ kind: "text", value: "z" }],
                },
              ],
            },
          ],
        },
        {
          kind: "span",
          style: "overbar",
          children: [
            {
              kind: "span",
              style: "uppercase",
              children: [{ kind: "text", value: "rst" }],
            },
          ],
        },
      ],
    });
    expect(lines).toEqual([
      [
        { kind: "text", text: "z", style: { ...plain, bold: true, level: 2 } },
        { kind: "text", text: "RST", style: { ...plain, overline: true } },
      ],
    ]);
  });

  it("joins neighbouring runs of one style and breaks lines", () => {
    expect(
      rnlTextLines({
        runs: [
          { kind: "text", value: "VDD" },
          { kind: "text", value: " = 1.8 V" },
          { kind: "line-break" },
          { kind: "text", value: "second" },
          { kind: "line-break" },
        ],
      }).lines,
    ).toEqual([
      [{ kind: "text", text: "VDD = 1.8 V", style: plain }],
      [{ kind: "text", text: "second", style: plain }],
    ]);
  });

  it("keeps two neighbouring scripts two, as Analog Canvas sets each apart", () => {
    const script = (value: string): RichTextRun => ({
      kind: "span",
      style: "subscript",
      children: [
        {
          kind: "span",
          style: "bold",
          children: [{ kind: "text", value }],
        },
      ],
    });
    const sub = { ...plain, bold: true, level: -1 };
    expect(rnlTextLines({ runs: [script("5"), script("B")] }).lines).toEqual([
      [
        { kind: "text", text: "5", style: sub },
        { kind: "text", text: "B", style: sub },
      ],
    ]);
    // One script holding two runs is one run.
    expect(
      rnlTextLines({
        runs: [
          {
            kind: "span",
            style: "subscript",
            children: [
              { kind: "text", value: "5" },
              { kind: "text", value: "B" },
            ],
          },
        ],
      }).lines,
    ).toEqual([[{ kind: "text", text: "5B", style: { ...plain, level: -1 } }]]);
  });

  it("writes a fraction's parts as runs", () => {
    expect(
      rnlTextLines({
        runs: [
          {
            kind: "fraction",
            numerator: { runs: [{ kind: "text", value: "W" }] },
            denominator: { runs: [{ kind: "text", value: "L" }] },
          },
        ],
      }).lines,
    ).toEqual([
      [
        {
          kind: "frac",
          num: [{ kind: "text", text: "W", style: plain }],
          den: [{ kind: "text", text: "L", style: plain }],
          style: plain,
        },
      ],
    ]);
  });

  it("counts a formula, written as its LaTeX source", () => {
    expect(
      rnlTextLines({
        runs: [{ kind: "math", latex: "\\omega_0", display: "inline" }],
      }),
    ).toEqual({
      lines: [[{ kind: "text", text: "\\omega_0", style: plain }]],
      formulas: 1,
    });
  });
});

describe("RNL runs as rich text", () => {
  it("reads back what it writes: styles, scripts, fractions and lines", () => {
    const lines = [
      [
        {
          kind: "text" as const,
          text: "V",
          style: { ...plain, bold: true, italic: true },
        },
        {
          kind: "text" as const,
          text: "DD",
          style: { ...plain, level: -1, overline: true },
        },
      ],
      [
        {
          kind: "frac" as const,
          num: [{ kind: "text" as const, text: "1", style: plain }],
          den: [{ kind: "text" as const, text: "sC", style: plain }],
          style: plain,
        },
      ],
    ];
    const text = acRichText(lines)!;
    expect(text.runs[0]).toEqual({
      kind: "span",
      style: "bold",
      children: [
        {
          kind: "span",
          style: "italic",
          children: [{ kind: "text", value: "V" }],
        },
      ],
    });
    expect(text.runs[2]).toEqual({ kind: "line-break" });
    expect(rnlTextLines(text).lines).toEqual(lines);
  });

  it("leaves a script upright inside italic, as Analog Canvas draws it", () => {
    const within = (style: "subscript" | "superscript", inner: RichTextRun) =>
      rnlTextLines({
        runs: [
          {
            kind: "span",
            style: "italic",
            children: [
              { kind: "text", value: "V" },
              { kind: "span", style, children: [inner] },
            ],
          },
        ],
      }).lines[0];
    const text = { kind: "text", value: "out" } as const;
    expect(within("subscript", text)).toEqual([
      { kind: "text", text: "V", style: { ...plain, italic: true } },
      { kind: "text", text: "out", style: { ...plain, level: -1 } },
    ]);
    expect(within("superscript", text)?.[1]).toEqual({
      kind: "text",
      text: "out",
      style: { ...plain, level: 1 },
    });
    // Its own italic span still slants it.
    expect(
      within("subscript", {
        kind: "span",
        style: "italic",
        children: [text],
      })?.[1],
    ).toEqual({
      kind: "text",
      text: "out",
      style: { ...plain, level: -1, italic: true },
    });
  });

  it("is nothing for text with nothing to show", () => {
    expect(acRichText([[{ kind: "text", text: "", style: plain }]])).toBeNull();
  });

  it("restores atomic inline and block math formulas in Canvas-written levels", () => {
    const formula = {
      runs: [
        {
          kind: "math" as const,
          latex: "v_i(n) = v_{ci}(nT) - V_T \\ln n",
          display: "block" as const,
        },
      ],
    };
    expect(mathFormulaOf(formula)).toEqual(formula.runs[0]);
    const { lines } = rnlTextLines(formula);
    expect(acTextContent({ id: "%formula_block1", lines }, true)).toEqual(
      formula,
    );
    expect(
      acTextContent({ id: "%formula_block1", lines }, false)?.runs[0]?.kind,
    ).toBe("text");
  });

  it("bounds nested fraction span depth within RichTextDocumentSchema limits", () => {
    const styled = { ...plain, bold: true, italic: true, overline: true };
    const frac = acRichText([
      [
        {
          kind: "frac",
          num: [
            {
              kind: "text",
              text: "V",
              style: { ...styled, level: -1 },
            },
          ],
          den: [
            {
              kind: "text",
              text: "R",
              style: { ...styled, level: -1 },
            },
          ],
          style: styled,
        },
      ],
    ]);
    expect(RichTextDocumentSchema.safeParse(frac).success).toBe(true);
  });
});
