import type { RichTextDocument, RichTextRun } from "@icm/model";
import {
  ANALOG_CANVAS_MATH_PROFILE_ID,
  CANONICAL_FORMULA_FONT_SIZE,
  cachedFormulaResult,
} from "@icm/math-typesetting/cache";

import type { SchematicStyleProfile } from "./style-profile.js";
import {
  schematicTextAdvanceEm,
  schematicTextInkEm,
  type SchematicTextFace,
} from "./fraction-text-metrics.js";
import {
  layoutLabelFormula,
  type LabelFormulaLayout,
} from "./label-formula.js";

/** A formula set in label type at these metrics, when its LaTeX allows. */
export function labelFormulaLayout(
  latex: string,
  display: "inline" | "block",
  metrics: RichTextMetrics,
): LabelFormulaLayout | null {
  return layoutLabelFormula(latex, {
    fontSize: metrics.fontSize,
    bold: metrics.bold ?? true,
    italic: metrics.italic ?? false,
    display,
    subscriptScale: metrics.subscriptScale,
    subscriptBaselineShiftEm: metrics.subscriptBaselineShiftEm,
    subscriptHorizontalGapEm: metrics.subscriptHorizontalGapEm,
    ...(metrics.face ? { face: metrics.face } : {}),
  });
}

/**
 * The extent of a formula-only document about its baseline: set in label
 * type when it can be, else as MathJax typeset it. Null for other content,
 * or a formula not typeset yet.
 */
export function formulaExtents(
  document: RichTextDocument,
  metrics: RichTextMetrics,
): { width: number; ascent: number; descent: number } | null {
  const run = document.runs.length === 1 ? document.runs[0] : undefined;
  if (run?.kind !== "math") return null;
  const label = labelFormulaLayout(run.latex, run.display, metrics);
  if (label)
    return { width: label.width, ascent: label.ascent, descent: label.descent };
  const result = cachedFormulaResult({
    latex: run.latex,
    display: run.display,
    profileId: ANALOG_CANVAS_MATH_PROFILE_ID,
    bold: metrics.bold ?? true,
    italic: metrics.italic ?? false,
  });
  if (!result?.ok) return null;
  const scale = metrics.fontSize / CANONICAL_FORMULA_FONT_SIZE;
  const ascent = result.artifact.baseline * scale;
  return {
    width: result.artifact.width * scale,
    ascent,
    descent: result.artifact.height * scale - ascent,
  };
}

export interface RichTextMetrics {
  fontSize: number;
  lineHeight: number;
  subscriptScale: number;
  subscriptBaselineShiftEm: number;
  subscriptHorizontalGapEm: number;
  /** Shared proportional geometry for a fraction and all its companions. */
  fractionText?: boolean;
  bold?: boolean;
  italic?: boolean;
  /** The face text is measured in; Metropolis when absent (#1725). */
  face?: SchematicTextFace;
}

export interface RichTextLayout {
  width: number;
  height: number;
  lineWidths: number[];
  lineHeights: number[];
}

/** Where a line's glyphs put ink across, from where the line starts. */
export interface TextInk {
  readonly left: number;
  readonly right: number;
}

/** One line of label text, as measureLabelText sets it. */
export interface LabelTextLine {
  /** The line's advance: what start, middle and end alignment place. */
  readonly width: number;
  /** Null for a line that draws nothing. */
  readonly ink: TextInk | null;
}

/** How the renderer sets a run of label text: its face, and any forced case. */
interface LabelTextStyle {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly upper: boolean;
  readonly lower: boolean;
}

/** One measurement's metrics; `label` sets text as the renderer draws it. */
interface RunMetrics extends RichTextMetrics {
  readonly label?: LabelTextStyle;
}

/**
 * Deterministic proportional advance used by explicitly positioned rich text.
 * Matching export bounds reserve at least the same width, so wide glyph runs
 * cannot outgrow their automatic crop.
 */
function richTextGlyphAdvanceEm(glyph: string): number {
  if (/\s/u.test(glyph)) return 0.32;
  if (/[ilI1|!.,:;'`]/u.test(glyph)) return 0.36;
  if (/[MW@%&Ω]/u.test(glyph)) return 0.9;
  if (/[mw]/u.test(glyph)) return 0.78;
  if (/[A-Z]/u.test(glyph)) return 0.67;
  if (/[a-zα-ω]/u.test(glyph)) return 0.56;
  if (/[0-9x]/u.test(glyph)) return 0.5;
  if (/[+≈≠≤≥=<>]/u.test(glyph)) return 0.57;
  if (/[-−]/u.test(glyph)) return 0.33;
  return 0.6;
}

export function richTextAdvanceEm(value: string): number {
  return [...value].reduce(
    (sum, glyph) => sum + richTextGlyphAdvanceEm(glyph),
    0,
  );
}

/**
 * Shared geometry of an inline stacked fraction. All offsets are in em of
 * the PART font (the fraction parts render at `fractionPartScale`), so the
 * block grows with the parts and the bar always lands where the metrics say.
 * At the reference subscript scale (0.76) these reproduce the original
 * base-font offsets (bar 0.3, numerator rise 0.6, denominator drop 0.42,
 * overhang 0.08, gap 0.26, ascent 0.12).
 */
export const fractionGeometry = {
  /** Fraction parts render one A+ level (10%) above the profile subscript scale. */
  partScaleMultiplier: 1.1,
  /** Fraction bar height above the anchor baseline, em of the part font. */
  barRiseEm: 0.395,
  /** Numerator baseline above the anchor baseline, em of the part font. */
  numeratorBaselineRiseEm: 0.789,
  /** Denominator baseline below the anchor baseline, em of the part font. */
  denominatorBaselineDropEm: 0.553,
  /** Fraction bar overhang beyond the widest part, per side, em of the part font. */
  barOverhangEm: 0.105,
  /** Vertical allowance between the two part lines, em of the part font. */
  barGapEm: 0.342,
  /** Ascent a fraction adds beyond the plain first-line ascent heuristic, em of the part font. */
  extraAscentEm: 0.52,
  /** Capitals and digits of the part face (DejaVu Sans Bold, 1493/2048 em). */
  capHeightEm: 0.729,
} as const;

/** Whether a fraction part holds a subscript or superscript anywhere inside. */
function holdsScript(
  runs: readonly RichTextRun[],
  style: "subscript" | "superscript",
): boolean {
  return runs.some(
    (run) =>
      run.kind === "span" &&
      (run.style === style || holdsScript(run.children, style)),
  );
}

/**
 * Baselines of a fraction's two parts, in em of the part font. A subscript
 * hangs below the numerator's baseline and a superscript rises above the
 * denominator's capitals, both toward the bar. Such a part moves away from the
 * bar just far enough that its script keeps the clearance a plain
 * denominator's capitals keep below it, so the bar stays centered between the
 * two parts' nearest ink.
 */
export function fractionPartBaselines(
  fraction: Extract<RichTextRun, { kind: "fraction" }>,
  typography: { subscriptScale: number; subscriptBaselineShiftEm: number },
): { numeratorRiseEm: number; denominatorDropEm: number } {
  const geometry = fractionGeometry;
  const clearance =
    geometry.barRiseEm +
    geometry.denominatorBaselineDropEm -
    geometry.capHeightEm;
  // Scripts are set at the script scale of the part font and shifted by
  // their own size, exactly as every renderer places them.
  const scriptShift =
    typography.subscriptScale * typography.subscriptBaselineShiftEm;
  const numeratorLift = holdsScript(fraction.numerator.runs, "subscript")
    ? Math.max(
        0,
        scriptShift -
          (geometry.numeratorBaselineRiseEm - geometry.barRiseEm - clearance),
      )
    : 0;
  const denominatorLowering = holdsScript(
    fraction.denominator.runs,
    "superscript",
  )
    ? Math.max(
        0,
        scriptShift +
          typography.subscriptScale * geometry.capHeightEm -
          geometry.capHeightEm,
      )
    : 0;
  return {
    numeratorRiseEm: geometry.numeratorBaselineRiseEm + numeratorLift,
    denominatorDropEm: geometry.denominatorBaselineDropEm + denominatorLowering,
  };
}

/**
 * Ascent a document's fractions add beyond the plain first-line ascent
 * heuristic, em of the part font: the plain allowance plus the most any
 * numerator is lifted for its subscript. Zero without a fraction.
 */
export function fractionExtraAscentEm(
  document: RichTextDocument,
  typography: { subscriptScale: number; subscriptBaselineShiftEm: number },
): number {
  let lift: number | null = null;
  const visit = (runs: readonly RichTextRun[]): void => {
    for (const run of runs) {
      if (run.kind === "fraction") {
        lift = Math.max(
          lift ?? 0,
          fractionPartBaselines(run, typography).numeratorRiseEm -
            fractionGeometry.numeratorBaselineRiseEm,
        );
      } else if (run.kind === "span") visit(run.children);
    }
  };
  visit(document.runs);
  return lift === null ? 0 : fractionGeometry.extraAscentEm + lift;
}

/**
 * Fraction part font scale relative to the base font: one A+ level above the
 * profile subscript scale. The single knob behind every fraction render and
 * measure keeps labels, hit bounds, and exported SVG in agreement.
 */
export function fractionPartScale(subscriptScale: number): number {
  return subscriptScale * fractionGeometry.partScaleMultiplier;
}

export function containsFractionRun(document: RichTextDocument): boolean {
  const visit = (runs: readonly RichTextRun[]): boolean =>
    runs.some(
      (run) =>
        run.kind === "fraction" || (run.kind === "span" && visit(run.children)),
    );
  return visit(document.runs);
}

type Line = { width: number; height: number; ink?: TextInk };
export function typographyFontSize(
  token: "caption" | "body" | "label",
  profile: SchematicStyleProfile,
): number {
  return token === "caption"
    ? profile.typography.captionFontSize
    : profile.typography.annotationFontSize;
}

export function richTextMetrics(
  profile: SchematicStyleProfile,
  token: "caption" | "body" | "label" = "body",
  sizeScale = 1,
  style: { bold?: boolean; italic?: boolean } = {},
): RichTextMetrics {
  return {
    ...style,
    fontSize: typographyFontSize(token, profile) * sizeScale,
    lineHeight: profile.typography.lineHeight,
    subscriptScale: profile.typography.subscriptScale,
    subscriptBaselineShiftEm: profile.typography.subscriptBaselineShiftEm,
    subscriptHorizontalGapEm: profile.typography.subscriptHorizontalGapEm,
    ...(profile.typography.face ? { face: profile.typography.face } : {}),
  };
}

/** Deterministic layout shared by editor hits, export bounds, and snapshots. */
export function measureRichTextDocument(
  document: RichTextDocument,
  metrics: RichTextMetrics,
): RichTextLayout {
  const lines = measureRuns(document.runs, {
    ...metrics,
    fractionText: metrics.fractionText || containsFractionRun(document),
  });
  // A line spaced further from the one above it takes that room as well.
  const spacing = richTextLinePitches(document, metrics).reduce(
    (sum, pitch, index) =>
      sum + Math.max(0, pitch - (lines[index]?.height ?? 0)),
    0,
  );
  return {
    width: Math.max(0, ...lines.map((line) => line.width)),
    height: lines.reduce((sum, line) => sum + line.height, 0) + spacing,
    lineWidths: lines.map((line) => line.width),
    lineHeights: lines.map((line) => line.height),
  };
}

/** Space left between one line's ink and the next one's, in em. */
const LINE_INK_GAP_EM = 0.2;
const CJK_TEXT =
  /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/u;
const DESCENDING_TEXT = /[gjpqyQ(),;[\]{}|/_@$βγζημξρφϕχψ]/u;

/** How far a line's ink reaches above and below its baseline, in em. */
interface LineReach {
  ascent: number;
  descent: number;
  /** Holds a script, a CJK character or a formula. */
  tall: boolean;
}

function lineReaches(
  runs: readonly RichTextRun[],
  metrics: RichTextMetrics,
): LineReach[] {
  const lines: LineReach[] = [{ ascent: 0, descent: 0, tall: false }];
  const reach = (ascent: number, descent: number, tall: boolean) => {
    const line = lines[lines.length - 1] as LineReach;
    line.ascent = Math.max(line.ascent, ascent);
    line.descent = Math.max(line.descent, descent);
    line.tall ||= tall;
  };
  /** `scale` of the base size, its baseline `drop` em below the line's. */
  const visit = (
    children: readonly RichTextRun[],
    scale: number,
    drop: number,
  ): void => {
    for (const run of children) {
      if (run.kind === "line-break") {
        lines.push({ ascent: 0, descent: 0, tall: false });
      } else if (run.kind === "text") {
        if (!run.value.trim()) continue;
        const cjk = CJK_TEXT.test(run.value);
        reach(
          scale * (cjk ? 0.88 : 0.72) - drop,
          scale * (DESCENDING_TEXT.test(run.value) ? 0.21 : cjk ? 0.12 : 0.02) +
            drop,
          cjk || scale < 1,
        );
      } else if (run.kind === "span") {
        const script = run.style === "subscript" || run.style === "superscript";
        const childScale = script ? scale * metrics.subscriptScale : scale;
        const shift = script
          ? childScale * metrics.subscriptBaselineShiftEm
          : 0;
        visit(
          run.children,
          childScale,
          run.style === "subscript" ? drop + shift : drop - shift,
        );
      } else {
        // A fraction or a formula stands about the baseline by the room it
        // takes beyond one line.
        const height =
          measureRun(run, {
            ...metrics,
            fontSize: metrics.fontSize * scale,
          })[0]?.height ?? 0;
        const extra = Math.max(
          0,
          height / metrics.fontSize - scale * metrics.lineHeight,
        );
        reach(scale * 0.72 + extra / 2 - drop, extra / 2 + drop, true);
      }
    }
  };
  visit(runs, 1, 0);
  return lines;
}

/**
 * The distance from each line's baseline to the next one's, one per line
 * break in document order (2026-10-15). Plain lines keep the profile's line
 * height, so drawings of plain text stay as they were. A line with a script,
 * a CJK character or a formula, or one under such a line, moves down until
 * its ink clears the ink above: a subscript no longer runs into the line
 * below it.
 */
export function richTextLinePitches(
  document: RichTextDocument,
  metrics: RichTextMetrics,
): number[] {
  const lines = lineReaches(document.runs, metrics);
  const plain = metrics.fontSize * metrics.lineHeight;
  return lines.slice(1).map((next, index) => {
    const above = lines[index] ?? next;
    if (!above.tall && !next.tall) return plain;
    return Math.max(
      plain,
      metrics.fontSize * (above.descent + next.ascent + LINE_INK_GAP_EM),
    );
  });
}

/**
 * Label text in Metropolis with DejaVu symbol fallback: each run advances
 * by the label advance tables
 * (schematicTextAdvanceEm) in its own weight, a script after its gap at the
 * script scale, and each line's ink runs from its first glyph's outline to
 * its last one's, side bearings included. A bar, a fraction or a formula
 * inks its whole box. Label clearance measures with it, and so can anything
 * that needs a label's extent before it is drawn. Standalone SVG viewers
 * without these fonts may use another face.
 */
export function measureLabelText(
  document: RichTextDocument,
  metrics: RichTextMetrics,
): { width: number; lines: LabelTextLine[] } {
  const lines = measureRuns(document.runs, {
    ...metrics,
    fractionText: metrics.fractionText || containsFractionRun(document),
    label: {
      bold: metrics.bold === true,
      italic: metrics.italic === true,
      upper: false,
      lower: false,
    },
  });
  return {
    width: Math.max(0, ...lines.map((line) => line.width)),
    lines: lines.map((line) => ({ width: line.width, ink: line.ink ?? null })),
  };
}

/**
 * Break a document's lines so none is wider than `maxWidth`.
 *
 * The result is an ordinary RichTextDocument with `line-break` runs inserted,
 * which is why this is the whole of the feature: every consumer — measurement,
 * bounds, the SVG renderer, export — already lays out explicit line breaks, so
 * a wrapped document draws and measures the same everywhere by construction
 * rather than by two implementations agreeing.
 *
 * Wrapping is by word. A single word wider than the box overflows rather than
 * being cut mid-glyph, because a broken identifier reads as a different one.
 * A script stack is indivisible, so `V` never comes apart from its subscript,
 * while an ordinary styling span is descended into and reopened on each line —
 * the house text style wraps a whole sentence in one italic span, so a wrapper
 * that only split bare text runs would never break anything a person typed.
 * Authored breaks are kept as they are.
 */
export function wrapRichTextDocument(
  document: RichTextDocument,
  metrics: RichTextMetrics,
  maxWidth: number,
): RichTextDocument {
  if (!Number.isFinite(maxWidth) || maxWidth <= 0) return document;
  const lines = wrapRunsIntoLines(
    document.runs,
    {
      ...metrics,
      fractionText: metrics.fractionText || containsFractionRun(document),
    },
    maxWidth,
    {
      width: 0,
    },
  );
  const runs: RichTextRun[] = [];
  lines.forEach((line, index) => {
    if (index > 0) runs.push({ kind: "line-break" });
    runs.push(...line);
  });
  return { ...document, runs };
}

/** A line never ends in the space that pushed it over; that space is the break. */
function trimLineEnd(line: RichTextRun[]): void {
  const last = line.at(-1);
  if (last?.kind !== "text") return;
  const trimmed = last.value.replace(/\s+$/u, "");
  if (trimmed) last.value = trimmed;
  else line.pop();
}

function wrapRunsIntoLines(
  runs: RichTextRun[],
  metrics: RichTextMetrics,
  maxWidth: number,
  state: { width: number },
): RichTextRun[][] {
  const lines: RichTextRun[][] = [[]];
  const breakLine = (): void => {
    trimLineEnd(lines.at(-1)!);
    lines.push([]);
    state.width = 0;
  };
  const place = (run: RichTextRun, width: number): void => {
    const line = lines.at(-1)!;
    const last = line.at(-1);
    if (run.kind === "text" && last?.kind === "text") last.value += run.value;
    else line.push(run);
    state.width += width;
  };
  const widthOf = (run: RichTextRun): number =>
    measureRun(run, metrics)[0]?.width ?? 0;

  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index]!;
    if (run.kind === "line-break") {
      lines.push([]);
      state.width = 0;
      continue;
    }
    const next = runs[index + 1];
    if (
      next &&
      isScriptRun(run) &&
      isScriptRun(next) &&
      run.style !== next.style
    ) {
      const width = measureScriptStack(run, next, metrics)[0]?.width ?? 0;
      if (state.width > 0 && state.width + width > maxWidth) breakLine();
      place(run, width);
      place(next, 0);
      index += 1;
      continue;
    }
    if (run.kind === "text") {
      // Keep the separators so a rebuilt line reads exactly as authored.
      for (const piece of run.value.split(/(\s+)/u)) {
        if (!piece) continue;
        const width = widthOf({ kind: "text", value: piece });
        if (/^\s+$/u.test(piece)) {
          if (state.width === 0) continue;
          if (state.width + width > maxWidth) {
            breakLine();
            continue;
          }
        } else if (state.width > 0 && state.width + width > maxWidth) {
          breakLine();
        }
        place({ kind: "text", value: piece }, width);
      }
      continue;
    }
    if (
      run.kind === "span" &&
      run.style !== "subscript" &&
      run.style !== "superscript"
    ) {
      // Styling only: wrap the children, then reopen the same span per line.
      const childLines = wrapRunsIntoLines(
        run.children,
        metrics,
        maxWidth,
        state,
      );
      childLines.forEach((children, childIndex) => {
        if (childIndex > 0) {
          trimLineEnd(lines.at(-1)!);
          lines.push([]);
        }
        if (children.length > 0) lines.at(-1)!.push({ ...run, children });
      });
      continue;
    }
    const width = widthOf(run);
    if (state.width > 0 && state.width + width > maxWidth) breakLine();
    place(run, width);
  }
  return lines;
}

function measureRuns(runs: RichTextRun[], metrics: RunMetrics): Line[] {
  const baseHeight = metrics.fontSize * metrics.lineHeight;
  const lines: Line[] = [{ width: 0, height: baseHeight }];
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index]!;
    if (run.kind === "line-break") {
      lines.push({ width: 0, height: baseHeight });
      continue;
    }
    const next = runs[index + 1];
    if (
      next &&
      isScriptRun(run) &&
      isScriptRun(next) &&
      run.style !== next.style
    ) {
      appendInline(lines, measureScriptStack(run, next, metrics));
      index += 1;
      continue;
    }
    const measured = measureRun(run, metrics);
    // Label text sets a subscript off its base by the script gap, as the
    // renderer draws it.
    appendInline(
      lines,
      metrics.label && isScriptRun(run) && run.style === "subscript"
        ? startAfter(measured, scriptGap(metrics))
        : measured,
    );
  }
  return lines;
}

/** The gap the renderer leaves before a script, at the script's size. */
function scriptGap(metrics: RichTextMetrics): number {
  return (
    metrics.fontSize * metrics.subscriptScale * metrics.subscriptHorizontalGapEm
  );
}

function shiftInk(ink: TextInk, offset: number): TextInk {
  return { left: ink.left + offset, right: ink.right + offset };
}

function unionInk(left: TextInk | undefined, right: TextInk): TextInk {
  return left
    ? {
        left: Math.min(left.left, right.left),
        right: Math.max(left.right, right.right),
      }
    : right;
}

/** Lines whose first one starts `offset` further along. */
function startAfter(lines: Line[], offset: number): Line[] {
  const [first, ...rest] = lines;
  if (!first) return lines;
  return [
    {
      ...first,
      width: first.width + offset,
      ...(first.ink ? { ink: shiftInk(first.ink, offset) } : {}),
    },
    ...rest,
  ];
}

/** A box that is all ink: a formula, a fraction under its bar. */
function inked(line: Line): Line {
  return { ...line, ink: { left: 0, right: line.width } };
}

type ScriptRun = Extract<RichTextRun, { kind: "span" }> & {
  style: "subscript" | "superscript";
};

function isScriptRun(run: RichTextRun | undefined): run is ScriptRun {
  return (
    run?.kind === "span" &&
    (run.style === "subscript" || run.style === "superscript")
  );
}

function unwrapWholeTextStyleRuns(initialRuns: RichTextRun[]): RichTextRun[] {
  let runs = initialRuns;
  while (
    runs.length === 1 &&
    runs[0]!.kind === "span" &&
    (runs[0]!.style === "italic" || runs[0]!.style === "bold")
  ) {
    runs = runs[0]!.children;
  }
  return runs;
}

function plainStyledText(runs: RichTextRun[]): string | null {
  let text = "";
  const visit = (run: RichTextRun): boolean => {
    if (run.kind === "text") {
      text += run.value;
      return true;
    }
    if (
      run.kind === "span" &&
      (run.style === "italic" || run.style === "bold")
    ) {
      return run.children.every(visit);
    }
    return false;
  };
  return runs.every(visit) && text.length > 0 ? text : null;
}

function positionedOverbarScriptWidth(
  initialRuns: RichTextRun[],
  metrics: RichTextMetrics,
): number | null {
  const runs = unwrapWholeTextStyleRuns(initialRuns);
  if (runs.length < 3) return null;
  const firstScript = runs.at(-2);
  const secondScript = runs.at(-1);
  if (
    !isScriptRun(firstScript) ||
    !isScriptRun(secondScript) ||
    firstScript.style === secondScript.style
  ) {
    return null;
  }
  const base = plainStyledText(runs.slice(0, -2));
  const firstText = plainStyledText(firstScript.children);
  const secondText = plainStyledText(secondScript.children);
  if (!base || !firstText || !secondText) return null;
  return (
    metrics.fontSize *
    (richTextAdvanceEm(base) +
      metrics.subscriptHorizontalGapEm +
      metrics.subscriptScale *
        Math.max(richTextAdvanceEm(firstText), richTextAdvanceEm(secondText)))
  );
}

/** Adjacent complementary scripts share one attachment column. */
function measureScriptStack(
  first: ScriptRun,
  second: ScriptRun,
  metrics: RunMetrics,
): Line[] {
  const firstLines = measureRun(first, metrics);
  const secondLines = measureRun(second, metrics);
  const lineCount = Math.max(firstLines.length, secondLines.length);
  const lines: Line[] = [];
  for (let index = 0; index < lineCount; index += 1) {
    const firstLine = firstLines[index];
    const secondLine = secondLines[index];
    const ink = secondLine?.ink
      ? unionInk(firstLine?.ink, secondLine.ink)
      : firstLine?.ink;
    lines.push({
      width: Math.max(firstLine?.width ?? 0, secondLine?.width ?? 0),
      height: Math.max(firstLine?.height ?? 0, secondLine?.height ?? 0),
      ...(ink ? { ink } : {}),
    });
  }
  if (lines[0]) {
    // Both scripts start after the gap: the renderer draws the narrower one,
    // then steps back over it to draw the wider.
    const gap = metrics.label
      ? scriptGap(metrics)
      : metrics.fontSize * metrics.subscriptHorizontalGapEm;
    lines[0].width += gap;
    if (lines[0].ink) lines[0].ink = shiftInk(lines[0].ink, gap);
    lines[0].height = Math.max(
      lines[0].height,
      metrics.fontSize *
        (metrics.subscriptScale * metrics.lineHeight +
          2 * metrics.subscriptBaselineShiftEm),
    );
  }
  return lines;
}

function measureRun(run: RichTextRun, metrics: RunMetrics): Line[] {
  if (run.kind === "text") {
    const { label } = metrics;
    if (label) {
      const weight = label.bold ? "bold" : "plain";
      const value = label.upper
        ? run.value.toUpperCase()
        : label.lower
          ? run.value.toLowerCase()
          : run.value;
      const ink = schematicTextInkEm(value, weight, label.italic, metrics.face);
      return [
        {
          width:
            metrics.fontSize *
            schematicTextAdvanceEm(value, weight, label.italic, metrics.face),
          height: metrics.fontSize * metrics.lineHeight,
          ...(ink
            ? {
                ink: {
                  left: metrics.fontSize * ink.left,
                  right: metrics.fontSize * ink.right,
                },
              }
            : {}),
        },
      ];
    }
    return [
      {
        width:
          metrics.fontSize *
          (metrics.fractionText
            ? schematicTextAdvanceEm(
                run.value,
                metrics.bold === false ? "plain" : "bold",
                metrics.italic,
                metrics.face,
              )
            : [...run.value].length * 0.6),
        height: metrics.fontSize * metrics.lineHeight,
      },
    ];
  }
  if (run.kind === "line-break") {
    return [
      { width: 0, height: metrics.fontSize * metrics.lineHeight },
      { width: 0, height: metrics.fontSize * metrics.lineHeight },
    ];
  }
  if (run.kind === "math") {
    const lines = measureFormulaRun(run, metrics);
    return metrics.label ? lines.map(inked) : lines;
  }
  if (run.kind === "span") {
    const script = run.style === "subscript" || run.style === "superscript";
    const scale = script ? metrics.subscriptScale : 1;
    const { label } = metrics;
    const child = measureRuns(run.children, {
      ...metrics,
      fontSize: metrics.fontSize * scale,
      ...(run.style === "bold" ? { bold: true } : {}),
      italic: !script && (metrics.italic === true || run.style === "italic"),
      ...(label
        ? {
            // Scripts stand upright in the weight around them, as the
            // renderer sets them; a span inside may slant them again.
            label: {
              bold: label.bold || run.style === "bold",
              italic: !script && (label.italic || run.style === "italic"),
              upper: label.upper || run.style === "uppercase",
              lower: label.lower || run.style === "lowercase",
            },
          }
        : {}),
    });
    if (run.style === "overbar" && child[0]) {
      if (label) {
        // The bar is ink from where the span starts to where it ends.
        child[0].ink = unionInk(child[0].ink, {
          left: 0,
          right: child[0].width,
        });
      } else {
        const positionedWidth = positionedOverbarScriptWidth(
          run.children,
          metrics,
        );
        if (positionedWidth !== null) {
          child[0].width = Math.max(child[0].width, positionedWidth);
        }
      }
    }
    if (scale < 1) {
      const shift = metrics.fontSize * metrics.subscriptBaselineShiftEm;
      child.forEach((line) => {
        line.height += shift;
      });
    }
    return child;
  }
  if (run.kind === "fraction") {
    // The parts straddle the anchor baseline, so the whole block is one
    // taller inline line: both part stacks plus the bar allowance. Geometry
    // offsets are in em of the part font, so the spacing scales with them.
    const partScale = fractionPartScale(metrics.subscriptScale);
    // The renderer places a fraction by this shared measure, in label text
    // too, and its bar inks the whole block.
    const { label: _label, ...shared } = metrics;
    const partMetrics = {
      ...shared,
      fontSize: metrics.fontSize * partScale,
    };
    const numerator = measureRuns(run.numerator.runs, partMetrics);
    const denominator = measureRuns(run.denominator.runs, partMetrics);
    const numeratorHeight = numerator.reduce(
      (sum, line) => sum + line.height,
      0,
    );
    const denominatorHeight = denominator.reduce(
      (sum, line) => sum + line.height,
      0,
    );
    const block = {
      width:
        Math.max(
          ...numerator.map((line) => line.width),
          ...denominator.map((line) => line.width),
        ) +
        metrics.fontSize * partScale * fractionGeometry.barOverhangEm * 2,
      height:
        numeratorHeight +
        denominatorHeight +
        metrics.fontSize * partScale * fractionGeometry.barGapEm,
    };
    return [metrics.label ? inked(block) : block];
  }
  const exhaustive: never = run;
  return exhaustive;
}

function measureFormulaRun(
  run: Extract<RichTextRun, { kind: "math" }>,
  metrics: RichTextMetrics,
): Line[] {
  const label = labelFormulaLayout(run.latex, run.display, metrics);
  if (label)
    return [{ width: label.width, height: label.ascent + label.descent }];
  const result = cachedFormulaResult({
    latex: run.latex,
    display: run.display,
    profileId: ANALOG_CANVAS_MATH_PROFILE_ID,
    bold: metrics.bold ?? true,
    italic: metrics.italic ?? false,
  });
  if (!result) {
    return [
      {
        width: Math.max(1, run.latex.length * metrics.fontSize * 0.6),
        height: metrics.fontSize * metrics.lineHeight,
      },
    ];
  }
  if (!result.ok) {
    throw new Error(`Cannot measure formula: ${result.diagnostic.message}`);
  }
  const scale = metrics.fontSize / CANONICAL_FORMULA_FONT_SIZE;
  return [
    {
      width: result.artifact.width * scale,
      height: result.artifact.height * scale,
    },
  ];
}

function appendInline(target: Line[], addition: Line[]): void {
  const current = target.at(-1)!;
  const first = addition[0];
  if (first?.ink)
    current.ink = unionInk(current.ink, shiftInk(first.ink, current.width));
  current.width += first?.width ?? 0;
  current.height = Math.max(current.height, first?.height ?? 0);
  for (const line of addition.slice(1)) target.push({ ...line });
}
