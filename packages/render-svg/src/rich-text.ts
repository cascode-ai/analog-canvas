import type { SchematicStyleProfile } from "@icm/derived";
import {
  fractionGeometry,
  fractionPartBaselines,
  fractionPartScale,
  measureLabelText,
  overbarGlyphTopEm,
  overbarLine,
  overbarLineSvg,
  richTextLinePitches,
  richTextMetrics,
  schematicTextAdvanceEm,
  schematicTextInkEm,
} from "@icm/derived";
import { flattenRichText } from "@icm/model";
import type { RichTextDocument, RichTextRun } from "@icm/model";

interface RenderContext {
  profile: SchematicStyleProfile;
  italic: boolean;
  bold: boolean;
  lowercase: boolean;
  uppercase: boolean;
  lineOriginX: number;
  fontSize: number;
  baselineOffset: number;
  /** Bars are drawn as lines beside the text, not as a CSS overline. */
  overbarLines: boolean;
}

interface RenderState {
  currentBaselineOffset: number;
  /** Each line break's baseline-to-baseline distance, in document order. */
  linePitches?: readonly number[];
  lineBreaks?: number;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function styleAttribute(ctx: RenderContext): string {
  return `font-style:${ctx.italic ? "italic" : "normal"};font-weight:${ctx.bold ? ctx.profile.typography.mathWeight : ctx.profile.typography.plainWeight}`;
}

function number(value: number): string {
  return String(Number(value.toFixed(6)));
}

/** Render only canonical RichText AST runs. */
export function renderRichTextDocument(
  document: RichTextDocument,
  profile: SchematicStyleProfile,
  options: {
    lineOriginX?: number;
    fontSize?: number;
    defaultItalic?: boolean;
    defaultBold?: boolean;
    /**
     * The caller draws each bar from richTextOverbars, so a barred span
     * carries no CSS overline. Without it the font's own overline is drawn,
     * the fallback for bars richTextOverbars cannot place.
     */
    overbarLines?: boolean;
  } = {},
): string {
  const context: RenderContext = {
    profile,
    italic: options.defaultItalic ?? false,
    bold: options.defaultBold ?? false,
    lowercase: false,
    uppercase: false,
    lineOriginX: options.lineOriginX ?? 0,
    fontSize: options.fontSize ?? profile.typography.annotationFontSize,
    baselineOffset: 0,
    overbarLines: options.overbarLines ?? false,
  };
  const typography = profile.typography;
  return renderRuns(document.runs, context, {
    currentBaselineOffset: 0,
    linePitches: richTextLinePitches(document, {
      fontSize: context.fontSize,
      lineHeight: typography.lineHeight,
      subscriptScale: typography.subscriptScale,
      subscriptBaselineShiftEm: typography.subscriptBaselineShiftEm,
      subscriptHorizontalGapEm: typography.subscriptHorizontalGapEm,
    }),
    lineBreaks: 0,
  });
}

function renderRuns(
  runs: RichTextRun[],
  ctx: RenderContext,
  state: RenderState,
): string {
  let output = "";
  let lineOpen = false;
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index]!;
    const next = runs[index + 1];
    if (isScriptSpan(run) && isScriptSpan(next) && run.style !== next.style) {
      output += renderScriptStack(run, next, ctx, state);
      index += 1;
      continue;
    }
    if (run.kind === "line-break") {
      if (lineOpen) output += "</tspan>";
      const pitch =
        state.linePitches?.[state.lineBreaks ?? 0] ??
        ctx.fontSize * ctx.profile.typography.lineHeight;
      state.lineBreaks = (state.lineBreaks ?? 0) + 1;
      const dy = pitch + ctx.baselineOffset - state.currentBaselineOffset;
      state.currentBaselineOffset = ctx.baselineOffset;
      output += `<tspan data-text-run="line-break" x="${ctx.lineOriginX}" dy="${number(dy)}">`;
      lineOpen = true;
      continue;
    }
    output += renderRun(run, ctx, state);
  }
  if (lineOpen) output += "</tspan>";
  return output;
}

function renderRun(
  node: RichTextRun,
  ctx: RenderContext,
  state: RenderState,
): string {
  switch (node.kind) {
    case "text": {
      const text = escapeXml(
        ctx.uppercase
          ? node.value.toUpperCase()
          : ctx.lowercase
            ? node.value.toLowerCase()
            : node.value,
      );
      const dy = ctx.baselineOffset - state.currentBaselineOffset;
      if (Math.abs(dy) < 1e-9) return text;
      state.currentBaselineOffset = ctx.baselineOffset;
      return `<tspan data-text-run="baseline-reset" dy="${number(dy)}">${text}</tspan>`;
    }
    case "line-break":
      return "";
    case "math":
      throw new Error(
        "Atomic formulas must render through the positioned formula boundary.",
      );
    case "span":
      return renderSpan(node, ctx, state);
    case "fraction":
      return renderInlineFraction(node, ctx, state);
  }
}

/**
 * Inline stacked fraction for mixed rich text. The parts are centered on the
 * block through deterministic dx compensation (0.6 em per code point, the
 * same model as the shared layout). The fraction bar itself needs a line
 * element, which a <text> cannot host; annotation-level fractions render
 * through the structured bar path in annotation-render.ts instead.
 */
function renderInlineFraction(
  node: Extract<RichTextRun, { kind: "fraction" }>,
  ctx: RenderContext,
  state: RenderState,
): string {
  const typography = ctx.profile.typography;
  const scale = fractionPartScale(typography.subscriptScale);
  const partFontSize = ctx.fontSize * scale;
  const partContext = { ...ctx, fontSize: partFontSize, baselineOffset: 0 };
  const renderPart = (runs: RichTextRun[]): string => {
    const partState = { currentBaselineOffset: 0 };
    let rendered = renderRuns(runs, partContext, partState);
    const reset = -partState.currentBaselineOffset;
    if (Math.abs(reset) >= 1e-9) {
      rendered += `<tspan data-text-run="baseline-reset" dy="${number(reset)}">&#8203;</tspan>`;
    }
    return rendered;
  };
  const numerator = renderPart(node.numerator.runs);
  const denominator = renderPart(node.denominator.runs);
  // Part widths are measured in base em (char count × 0.6 × part scale); the
  // overhang is in em of the part font, so scale it back to base em too. The
  // dx compensation then converts base-em offsets to the part tspans' own em.
  const numeratorWidthEm =
    [...flattenRichText(node.numerator)].length * 0.6 * scale;
  const denominatorWidthEm =
    [...flattenRichText(node.denominator)].length * 0.6 * scale;
  const blockWidthEm =
    Math.max(numeratorWidthEm, denominatorWidthEm) +
    fractionGeometry.barOverhangEm * scale * 2;
  const numeratorDx = (blockWidthEm - numeratorWidthEm) / 2 / scale;
  const denominatorDx =
    ((blockWidthEm - denominatorWidthEm) / 2 - numeratorWidthEm) / scale;
  const resetDx = (blockWidthEm - denominatorWidthEm) / 2;
  const baselineReset = ctx.baselineOffset - state.currentBaselineOffset;
  state.currentBaselineOffset = ctx.baselineOffset;
  const fractionDy =
    Math.abs(baselineReset) < 1e-9 ? "" : ` dy="${number(baselineReset)}"`;
  const parts = fractionPartBaselines(node, typography);
  return `<tspan data-text-run="fraction"${fractionDy}><tspan data-text-run="numerator" font-size="${number(partFontSize)}px" dx="${number(numeratorDx * partFontSize)}" dy="${number(-parts.numeratorRiseEm * partFontSize)}">${numerator}</tspan><tspan data-text-run="denominator" font-size="${number(partFontSize)}px" dx="${number(denominatorDx * partFontSize)}" dy="${number((parts.numeratorRiseEm + parts.denominatorDropEm) * partFontSize)}">${denominator}</tspan><tspan data-text-run="fraction-reset" dx="${number(resetDx * ctx.fontSize)}" dy="${number(-parts.denominatorDropEm * partFontSize)}">&#8203;</tspan></tspan>`;
}

type ScriptSpan = Extract<RichTextRun, { kind: "span" }> & {
  style: "subscript" | "superscript";
};

function isScriptSpan(run: RichTextRun | undefined): run is ScriptSpan {
  return (
    run?.kind === "span" &&
    (run.style === "subscript" || run.style === "superscript")
  );
}

/**
 * A subscript and a superscript side by side share one attachment column,
 * as measurement lays them out: `V` with `in` below and `+` above, not `+`
 * and then `in` further along. SVG text flows, so the narrower script is
 * drawn first and the wider one starts back over it, by the narrower one's
 * advance in the schematic font's own widths; the line then continues
 * after the wider script.
 */
function renderScriptStack(
  first: ScriptSpan,
  second: ScriptSpan,
  ctx: RenderContext,
  state: RenderState,
): string {
  const typography = ctx.profile.typography;
  const scriptFontSize = ctx.fontSize * typography.subscriptScale;
  const advance = (script: ScriptSpan): number => {
    const content: RichTextDocument = { runs: script.children };
    if (ctx.uppercase || ctx.lowercase)
      content.runs = [
        {
          kind: "span",
          style: ctx.uppercase ? "uppercase" : "lowercase",
          children: content.runs,
        },
      ];
    return measureLabelText(content, {
      ...richTextMetrics(ctx.profile, "label"),
      fontSize: scriptFontSize,
      bold: ctx.bold,
      // Scripts start upright; a nested span can explicitly slant them.
      italic: false,
    }).width;
  };
  const [narrow, wide] =
    advance(first) <= advance(second) ? [first, second] : [second, first];
  const gap = scriptFontSize * typography.subscriptHorizontalGapEm;
  return (
    renderSpan(narrow, ctx, state, gap) +
    renderSpan(wide, ctx, state, -advance(narrow))
  );
}

function renderSpan(
  node: Extract<RichTextRun, { kind: "span" }>,
  ctx: RenderContext,
  state: RenderState,
  /** Where a script starts, when a script stack places it. */
  scriptDx?: number,
): string {
  if (
    node.style === "italic" ||
    node.style === "bold" ||
    node.style === "overbar" ||
    node.style === "lowercase" ||
    node.style === "uppercase"
  ) {
    const childCtx: RenderContext = {
      ...ctx,
      italic: ctx.italic || node.style === "italic",
      bold: ctx.bold || node.style === "bold",
      lowercase: ctx.lowercase || node.style === "lowercase",
      uppercase: ctx.uppercase || node.style === "uppercase",
    };
    const decoration =
      node.style === "overbar" && !ctx.overbarLines
        ? ";text-decoration:overline"
        : "";
    return `<tspan data-text-run="${node.style === "overbar" ? "overbar" : "span"}" style="${styleAttribute(childCtx)}${decoration}">${renderRuns(node.children, childCtx, state)}</tspan>`;
  }

  const typography = ctx.profile.typography;
  const scriptFontSize = ctx.fontSize * typography.subscriptScale;
  const targetOffset =
    ctx.baselineOffset +
    (node.style === "subscript"
      ? scriptFontSize * typography.subscriptBaselineShiftEm
      : -scriptFontSize * typography.subscriptBaselineShiftEm);
  const dy = targetOffset - state.currentBaselineOffset;
  state.currentBaselineOffset = targetOffset;
  const dx =
    scriptDx ??
    (node.style === "subscript"
      ? scriptFontSize * typography.subscriptHorizontalGapEm
      : 0);
  // Scripts in the Razavi profile are upright by default. They retain the
  // surrounding weight so a bold math base has a bold upright subscript; an
  // explicit nested italic span remains an intentional user override.
  const scriptCtx: RenderContext = {
    ...ctx,
    italic: false,
    fontSize: scriptFontSize,
    baselineOffset: targetOffset,
  };
  return `<tspan data-text-run="${node.style}" dx="${number(dx)}" dy="${number(dy)}" font-size="${number(scriptFontSize)}px" style="${styleAttribute(scriptCtx)}">${renderRuns(node.children, scriptCtx, state)}</tspan>`;
}

interface OverbarInk {
  left: number;
  right: number;
  top: number;
}

interface OverbarWalk {
  bold: boolean;
  italic: boolean;
  upper: boolean;
  lower: boolean;
  fontSize: number;
  /** The baseline's drop below the line's, as renderSpan sets it. */
  baseline: number;
}

/**
 * Where renderRichTextDocument sets each bar: every line's advance and the
 * ink of the barred glyphs on it, from where the line starts, in the same
 * advance tables, script gaps and script stacks the renderer and label
 * measurement use. Null for content holding a fraction or a formula, which
 * set their parts by other rules.
 */
function overbarLayout(
  document: RichTextDocument,
  profile: SchematicStyleProfile,
  fontSize: number,
  style: { bold: boolean; italic: boolean },
): { width: number; bars: OverbarInk[] }[] | null {
  const typography = profile.typography;
  const lines: { width: number; bars: OverbarInk[] }[] = [
    { width: 0, bars: [] },
  ];
  const open: OverbarInk[] = [];
  let x = 0;
  const closeSegment = (bar: OverbarInk) => {
    if (bar.left <= bar.right) lines.at(-1)!.bars.push({ ...bar });
    bar.left = Infinity;
    bar.right = -Infinity;
    bar.top = Infinity;
  };
  const visit = (runs: readonly RichTextRun[], at: OverbarWalk): boolean => {
    for (let index = 0; index < runs.length; index += 1) {
      const run = runs[index]!;
      const next = runs[index + 1];
      if (isScriptSpan(run) && isScriptSpan(next) && run.style !== next.style) {
        // A script stack: the narrower script first, the wider over it, the
        // line going on after the wider one (renderScriptStack).
        const start =
          x +
          at.fontSize *
            typography.subscriptScale *
            typography.subscriptHorizontalGapEm;
        x = start;
        if (!visitScript(run, at, 0)) return false;
        const firstEnd = x;
        x = start;
        if (!visitScript(next, at, 0)) return false;
        x = Math.max(firstEnd, x);
        index += 1;
        continue;
      }
      switch (run.kind) {
        case "line-break":
          open.forEach(closeSegment);
          lines.at(-1)!.width = x;
          lines.push({ width: 0, bars: [] });
          x = 0;
          break;
        case "text": {
          const value = at.upper
            ? run.value.toUpperCase()
            : at.lower
              ? run.value.toLowerCase()
              : run.value;
          const weight = at.bold ? "bold" : "plain";
          const face = typography.face;
          const ink = schematicTextInkEm(value, weight, at.italic, face);
          if (ink) {
            const top =
              at.baseline - overbarGlyphTopEm(value, face) * at.fontSize;
            for (const bar of open) {
              bar.left = Math.min(bar.left, x + ink.left * at.fontSize);
              bar.right = Math.max(bar.right, x + ink.right * at.fontSize);
              bar.top = Math.min(bar.top, top);
            }
          }
          x +=
            schematicTextAdvanceEm(value, weight, at.italic, face) *
            at.fontSize;
          break;
        }
        case "span": {
          if (run.style === "subscript" || run.style === "superscript") {
            if (
              !visitScript(
                run,
                at,
                run.style === "subscript"
                  ? at.fontSize *
                      typography.subscriptScale *
                      typography.subscriptHorizontalGapEm
                  : 0,
              )
            )
              return false;
            break;
          }
          const bar =
            run.style === "overbar"
              ? { left: Infinity, right: -Infinity, top: Infinity }
              : undefined;
          if (bar) open.push(bar);
          const nested = visit(run.children, {
            ...at,
            bold: at.bold || run.style === "bold",
            italic: at.italic || run.style === "italic",
            upper: at.upper || run.style === "uppercase",
            lower: at.lower || run.style === "lowercase",
          });
          if (!nested) return false;
          if (bar) {
            open.pop();
            closeSegment(bar);
          }
          break;
        }
        case "math":
        case "fraction":
          return false;
      }
    }
    return true;
  };
  const visitScript = (
    run: Extract<RichTextRun, { kind: "span" }>,
    at: OverbarWalk,
    gap: number,
  ): boolean => {
    const scriptSize = at.fontSize * typography.subscriptScale;
    const shift = scriptSize * typography.subscriptBaselineShiftEm;
    x += gap;
    return visit(run.children, {
      ...at,
      italic: false,
      fontSize: scriptSize,
      baseline: at.baseline + (run.style === "subscript" ? shift : -shift),
    });
  };
  const complete = visit(document.runs, {
    ...style,
    upper: false,
    lower: false,
    fontSize,
    baseline: 0,
  });
  if (!complete) return null;
  lines.at(-1)!.width = x;
  return lines;
}

/**
 * The bars of a document renderRichTextDocument sets in a <text> at (x, y)
 * with `alignment`, as SVG lines to draw after that <text>, each from the
 * shared overbar geometry. Empty when nothing is barred; null when a bar
 * stands in a fraction or beside a formula, which keep the CSS overline.
 */
export function richTextOverbars(
  document: RichTextDocument,
  profile: SchematicStyleProfile,
  options: {
    x: number;
    y: number;
    fontSize: number;
    alignment: "start" | "middle" | "end";
    /** The bars' paint; "inherit" fills them as the group fills its text. */
    color?: string;
    defaultBold?: boolean;
    defaultItalic?: boolean;
    /** Where line breaks return to; `x` when absent. */
    lineOriginX?: number;
  },
): string | null {
  if (!hasOverbar(document.runs)) return "";
  const lines = overbarLayout(document, profile, options.fontSize, {
    bold: options.defaultBold ?? false,
    italic: options.defaultItalic ?? false,
  });
  if (!lines) return null;
  const typography = profile.typography;
  const pitches = richTextLinePitches(document, {
    fontSize: options.fontSize,
    lineHeight: typography.lineHeight,
    subscriptScale: typography.subscriptScale,
    subscriptBaselineShiftEm: typography.subscriptBaselineShiftEm,
    subscriptHorizontalGapEm: typography.subscriptHorizontalGapEm,
  });
  let baseline = options.y;
  let output = "";
  lines.forEach((line, index) => {
    if (index > 0)
      baseline +=
        pitches[index - 1] ?? options.fontSize * typography.lineHeight;
    // SVG anchors each line, a text chunk of its own, by its own advance.
    const anchor = index > 0 ? (options.lineOriginX ?? options.x) : options.x;
    const start =
      options.alignment === "start"
        ? anchor
        : options.alignment === "end"
          ? anchor - line.width
          : anchor - line.width / 2;
    for (const bar of line.bars)
      output += overbarLineSvg(
        overbarLine({
          left: start + bar.left,
          right: start + bar.right,
          top: baseline + bar.top,
          fontSize: options.fontSize,
        }),
        options.color === "inherit"
          ? undefined
          : (options.color ?? profile.foreground),
      );
  });
  return output;
}

function hasOverbar(runs: readonly RichTextRun[]): boolean {
  return runs.some((run) =>
    run.kind === "span"
      ? run.style === "overbar" || hasOverbar(run.children)
      : run.kind === "fraction" &&
        (hasOverbar(run.numerator.runs) || hasOverbar(run.denominator.runs)),
  );
}

/**
 * Rich text for a <text> at (x, y) and the bars to draw after it: each bar a
 * line in the shared geometry where it can be placed, else the CSS overline.
 */
export function renderRichTextWithOverbars(
  document: RichTextDocument,
  profile: SchematicStyleProfile,
  options: {
    x: number;
    y: number;
    fontSize: number;
    alignment: "start" | "middle" | "end";
    color?: string;
    defaultBold?: boolean;
    defaultItalic?: boolean;
    /** Line breaks return here; `x` when absent. */
    lineOriginX?: number;
  },
): { tspans: string; decorations: string } {
  const decorations = richTextOverbars(document, profile, options);
  return {
    tspans: renderRichTextDocument(document, profile, {
      lineOriginX: options.lineOriginX ?? options.x,
      fontSize: options.fontSize,
      ...(options.defaultBold !== undefined
        ? { defaultBold: options.defaultBold }
        : {}),
      ...(options.defaultItalic !== undefined
        ? { defaultItalic: options.defaultItalic }
        : {}),
      overbarLines: decorations !== null,
    }),
    decorations: decorations ?? "",
  };
}
