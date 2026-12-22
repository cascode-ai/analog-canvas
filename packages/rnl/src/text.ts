import {
  RichTextDocumentSchema,
  flattenRichText,
  type RichTextDocument,
  type RichTextRun,
} from "@icm/model";
import type { Run, RunStyle } from "@rich-netlist/runtime";

export type MathDisplay = Extract<RichTextRun, { kind: "math" }>["display"];
export type RnlNamedTextRole =
  "part_label" | "part_value" | "power" | "label" | "free_label";

/** The atomic math run of a formula RichTextDocument, when it is one. */
export function mathFormulaOf(
  document: RichTextDocument | undefined,
): Extract<RichTextRun, { kind: "math" }> | null {
  if (!document || document.runs.length !== 1) return null;
  const [first] = document.runs;
  return first?.kind === "math" ? first : null;
}

export const FORMULA_DISPLAY_ROLES = [
  "formula_inline",
  "formula_block",
] as const;

/** Role stem for a standalone atomic math formula (`formula_inline` / `formula_block`). */
export function formulaDisplayStem(display: MathDisplay): string {
  return `formula_${display}`;
}

/** Name stem for an RNL `%` text or tag carrying an optional atomic math run. */
export function formulaRoleStem(
  base: string,
  formula: { display: MathDisplay } | null | undefined,
): string {
  if (!formula) return base;
  const stem = formulaDisplayStem(formula.display);
  return base ? `${base}_${stem}` : stem;
}

export function isCurrentArrowTextId(
  annotationId: string,
  textId: string,
): boolean {
  return (
    textId === `${annotationId}_label` ||
    FORMULA_DISPLAY_ROLES.some((role) => textId === `${annotationId}_${role}`)
  );
}

const NAMED_TEXT_ROLE_ID =
  /^%(part_label|part_value|power|label|free_label)(?:_formula_(?:inline|block))?\d+$/u;

export function namedTextRoleOf(id: string): RnlNamedTextRole | null {
  const match = NAMED_TEXT_ROLE_ID.exec(id);
  return (match?.[1] as RnlNamedTextRole | undefined) ?? null;
}

const FORMULA_TEXT_ID = /^%[a-z0-9_]*formula_(inline|block)\d*(?:::netname)?$/u;

/**
 * An RNL text's RichText content: in a level Analog Canvas wrote, a text named
 * as an atomic math formula reads back as that formula when valid; any other
 * text reads back from its styled runs.
 */
export function acTextContent(
  text: { id: string; lines: readonly (readonly Run[])[] },
  canvasWritten: boolean,
): RichTextDocument | null {
  const plain = acRichText(text.lines);
  if (!plain || !canvasWritten) return plain;
  const match = FORMULA_TEXT_ID.exec(text.id);
  const display = match?.[1];
  if (display !== "inline" && display !== "block") return plain;
  const parsed = RichTextDocumentSchema.safeParse({
    runs: [{ kind: "math", latex: flattenRichText(plain), display }],
  });
  return parsed.success ? parsed.data : plain;
}

const MAX_RICH_TEXT_DEPTH = 4;

const PLAIN: RunStyle = {
  level: 0,
  bold: false,
  italic: false,
  overline: false,
};

/** A plain one-line text as RNL lines of runs. */
export const plainLines = (text: string): Run[][] => [
  [{ kind: "text", text, style: PLAIN }],
];

type Casing = "lowercase" | "uppercase" | null;

/**
 * An Analog Canvas rich text as RNL lines of runs. rnl writes them as text
 * markup, so this side never spells markup. A formula has no structured RNL
 * form here: its LaTeX source becomes plain text and is counted.
 */
export function rnlTextLines(text: RichTextDocument): {
  lines: Run[][];
  formulas: number;
} {
  const lines: Run[][] = [[]];
  let formulas = 0;
  // Neighbouring runs of one style join, but not across two scripts:
  // Analog Canvas sets each script apart from the one before it, so two
  // stay two runs, which RNL writes as two scripts.
  let scripts = 0;
  const scriptOf = new WeakMap<Run, number>();
  const push = (line: Run[], run: Run, script: number) => {
    const last = line.at(-1);
    if (
      run.kind === "text" &&
      last?.kind === "text" &&
      sameStyle(last.style, run.style) &&
      scriptOf.get(last) === script
    ) {
      const joined = { ...last, text: last.text + run.text };
      scriptOf.set(joined, script);
      line[line.length - 1] = joined;
    } else {
      scriptOf.set(run, script);
      line.push(run);
    }
  };
  const walk = (
    runs: readonly RichTextRun[],
    style: RunStyle,
    casing: Casing,
    out: () => Run[],
    lineBreak: () => void,
    script = 0,
  ) => {
    for (const run of runs) {
      switch (run.kind) {
        case "text":
          push(
            out(),
            { kind: "text", text: cased(run.value, casing), style },
            script,
          );
          break;
        case "line-break":
          lineBreak();
          break;
        case "math":
          formulas += 1;
          push(out(), { kind: "text", text: run.latex, style }, script);
          break;
        case "span":
          walk(
            run.children,
            styled(style, run.style),
            run.style === "lowercase" || run.style === "uppercase"
              ? run.style
              : casing,
            out,
            lineBreak,
            run.style === "subscript" || run.style === "superscript"
              ? ++scripts
              : script,
          );
          break;
        case "fraction": {
          const part = (document: RichTextDocument) => {
            const runs: Run[] = [];
            walk(
              document.runs,
              PLAIN,
              casing,
              () => runs,
              () => undefined,
            );
            return runs;
          };
          out().push({
            kind: "frac",
            num: part(run.numerator),
            den: part(run.denominator),
            style,
          });
          break;
        }
      }
    }
  };
  walk(
    text.runs,
    PLAIN,
    null,
    () => lines.at(-1)!,
    () => lines.push([]),
  );
  while (lines.length > 1 && lines.at(-1)!.length === 0) lines.pop();
  while (lines.length > 1 && lines[0]!.length === 0) lines.shift();
  return { lines, formulas };
}

/**
 * RNL lines of runs as an Analog Canvas rich text, as `rnlTextLines` reads
 * one: each run in its spans, bold outside italic outside overbar outside
 * its scripts, and the lines broken where RNL breaks them. Null when there
 * is nothing to show.
 */
export function acRichText(
  lines: readonly (readonly Run[])[],
  depth = 0,
): RichTextDocument | null {
  const runs: RichTextRun[] = [];
  lines.forEach((line, index) => {
    if (index) runs.push({ kind: "line-break" });
    for (let at = 0; at < line.length; at += 1) {
      const run = line[at]!;
      // One bar over neighbouring runs is one overbar around them all, so it
      // runs unbroken over a letter and its script.
      let end = at;
      while (depth < MAX_RICH_TEXT_DEPTH && barred(line[end])) end += 1;
      if (end - at > 1) {
        const under = acRichText(
          [
            line.slice(at, end).map((item) => ({
              ...item,
              style: { ...item.style, overline: false },
            })) as Run[],
          ],
          depth + 1,
        );
        if (under)
          runs.push({ kind: "span", style: "overbar", children: under.runs });
        at = end - 1;
        continue;
      }
      if (run.kind === "text") {
        if (run.text)
          runs.push(
            spanned(
              { kind: "text", value: run.text },
              run.style,
              MAX_RICH_TEXT_DEPTH - depth,
            ),
          );
        continue;
      }
      // A square root (0.4) has no Analog Canvas form: its radicand stands.
      if (run.kind === "sqrt") {
        const radicand = acRichText([run.radicand], depth);
        if (radicand) runs.push(...radicand.runs);
        continue;
      }
      if (depth >= MAX_RICH_TEXT_DEPTH) {
        const numerator = acRichText([run.num], 0);
        const denominator = acRichText([run.den], 0);
        if (numerator && denominator)
          runs.push({
            kind: "text",
            value: `${flattenRichText(numerator)}/${flattenRichText(denominator)}`,
          });
        continue;
      }
      const children = [...run.num, ...run.den];
      const allCarry = (flag: "bold" | "italic" | "overline") =>
        children.length > 0 && children.every((child) => child.style[flag]);
      const outerStyle: RunStyle = {
        level: run.style.level,
        bold: run.style.bold && !allCarry("bold"),
        italic: run.style.italic && !allCarry("italic"),
        overline: run.style.overline && !allCarry("overline"),
      };
      const outerSpanCount =
        (outerStyle.italic ? 1 : 0) +
        (outerStyle.bold ? 1 : 0) +
        Math.abs(outerStyle.level) +
        (outerStyle.overline ? 1 : 0);
      const allowedOuter = Math.min(
        outerSpanCount,
        Math.max(0, MAX_RICH_TEXT_DEPTH - 1 - depth),
      );
      const childDepth = depth + allowedOuter + 1;
      const numerator = acRichText([run.num], childDepth);
      const denominator = acRichText([run.den], childDepth);
      if (numerator && denominator)
        runs.push(
          spanned(
            { kind: "fraction", numerator, denominator },
            outerStyle,
            allowedOuter,
          ),
        );
    }
  });
  return runs.some((run) => run.kind !== "line-break") ? { runs } : null;
}

const barred = (run: Run | undefined): boolean =>
  run?.kind === "text" && run.text !== "" && run.style.overline;

/**
 * A run in the spans its style names: italic innermost, then bold, then the
 * scripts, then the overbar. A script stands outside bold as the editor
 * keeps it, since a subscript wrapped in bold is no longer stacked with the
 * superscript after it.
 */
function spanned(
  run: RichTextRun,
  style: RunStyle,
  maxSpans = MAX_RICH_TEXT_DEPTH,
): RichTextRun {
  const wraps: ("italic" | "bold" | "subscript" | "superscript" | "overbar")[] =
    [];
  const script = style.level < 0 ? "subscript" : "superscript";
  const scriptSteps = Math.min(Math.abs(style.level), maxSpans);
  let budget = maxSpans - scriptSteps;
  let useOverbar = false;
  let useBold = false;
  let useItalic = false;
  if (style.overline && budget > 0) {
    useOverbar = true;
    budget -= 1;
  }
  if (style.bold && budget > 0) {
    useBold = true;
    budget -= 1;
  }
  if (style.italic && budget > 0) {
    useItalic = true;
  }
  if (useItalic) wraps.push("italic");
  if (useBold) wraps.push("bold");
  for (let step = 0; step < scriptSteps; step++) wraps.push(script);
  if (useOverbar) wraps.push("overbar");
  let out = run;
  for (const mark of wraps)
    out = { kind: "span", style: mark, children: [out] };
  return out;
}

function styled(style: RunStyle, mark: string): RunStyle {
  switch (mark) {
    case "italic":
      return { ...style, italic: true };
    case "bold":
      return { ...style, bold: true };
    // A script is upright inside italic, as Analog Canvas draws it: only an
    // italic span inside the script slants it.
    case "subscript":
      return { ...style, italic: false, level: style.level - 1 };
    case "superscript":
      return { ...style, italic: false, level: style.level + 1 };
    case "overbar":
      return { ...style, overline: true };
    default:
      return style;
  }
}

function cased(text: string, casing: Casing): string {
  if (casing === "lowercase") return text.toLowerCase();
  if (casing === "uppercase") return text.toUpperCase();
  return text;
}

function sameStyle(a: RunStyle, b: RunStyle): boolean {
  return (
    a.level === b.level &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.overline === b.overline
  );
}
