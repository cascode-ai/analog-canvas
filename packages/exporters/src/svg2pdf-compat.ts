import { overbarLine } from "@icm/derived";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

function renderedTextNode(root: Node): Text | undefined {
  if (root.nodeType === Node.TEXT_NODE) {
    const text = root as Text;
    return text.data.trim().length > 0 ? text : undefined;
  }
  for (const child of root.childNodes) {
    const match = renderedTextNode(child);
    if (match) return match;
  }
  return undefined;
}

function nextNodeAfterSubtree(node: Node, boundary: Node): Node | undefined {
  let cursor: Node | null = node;
  while (cursor && cursor !== boundary) {
    if (cursor.nextSibling) return cursor.nextSibling;
    cursor = cursor.parentNode;
  }
  return undefined;
}

function nextRenderedTextNode(
  node: Node,
  boundary: SVGTextElement,
): Text | undefined {
  let cursor: Node = node;
  while (true) {
    const candidate = nextNodeAfterSubtree(cursor, boundary);
    if (!candidate) return undefined;
    const match = renderedTextNode(candidate);
    if (match) return match;
    cursor = candidate;
  }
}

function cssLengthInPixels(value: string | null, element: Element): number {
  if (!value) return 0;
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) return 0;
  const fontSize = Number.parseFloat(getComputedStyle(element).fontSize) || 16;
  if (value.trim().endsWith("em")) return parsed * fontSize;
  if (value.trim().endsWith("%")) return (parsed / 100) * fontSize;
  return parsed;
}

function relativePositionCarrier(text: Text): SVGTSpanElement {
  const parent = text.parentElement;
  if (parent instanceof SVGTSpanElement && renderedTextNode(parent) === text) {
    return parent;
  }
  const wrapper = document.createElementNS(SVG_NAMESPACE, "tspan");
  text.before(wrapper);
  wrapper.append(text);
  return wrapper;
}

function addRelativePosition(
  text: Text,
  attribute: "dx" | "dy",
  delta: number,
): void {
  if (Math.abs(delta) < 1e-9) return;
  const carrier = relativePositionCarrier(text);
  const current = cssLengthInPixels(carrier.getAttribute(attribute), carrier);
  carrier.setAttribute(attribute, `${current + delta}px`);
}

/**
 * The CSS overlines left in a scene, for svg2pdf, which draws none: the bars
 * the renderer could not place itself (one inside a fraction or beside a
 * formula). Every other bar is already a line in the shared geometry; these
 * take its thickness and gap, over the span's glyph box.
 */
function materializeTextDecorations(svg: SVGSVGElement): void {
  for (const span of svg.querySelectorAll<SVGTSpanElement>(
    'tspan[data-text-run="overbar"][style*="text-decoration:overline"]',
  )) {
    const text = span.closest<SVGTextElement>("text");
    if (!text?.parentElement) continue;
    const bounds = span.getBBox();
    const style = getComputedStyle(span);
    const fontSize = Number.parseFloat(style.fontSize) || 16;
    const bar = overbarLine({
      left: bounds.x,
      right: bounds.x + bounds.width,
      top: bounds.y,
      fontSize,
    });
    const line = document.createElementNS(SVG_NAMESPACE, "line");
    line.setAttribute("data-text-decoration", "overbar");
    line.setAttribute("x1", String(bar.x1));
    line.setAttribute("x2", String(bar.x2));
    line.setAttribute("y1", String(bar.y));
    line.setAttribute("y2", String(bar.y));
    line.setAttribute("stroke", style.fill || "#111111");
    line.setAttribute("stroke-width", String(bar.thickness));
    const transform = text.getAttribute("transform");
    if (transform) line.setAttribute("transform", transform);
    text.after(line);
    span.style.textDecoration = "none";
  }

  // jsPDF's Base-14 font mapping turns U+2212 into an underscore. Formal
  // polarity marks have fixed geometry, so preserve the SVG mark as a path.
  for (const minus of svg.querySelectorAll<SVGTextElement>(
    'text[data-role="polarity-negative"]',
  )) {
    const x = Number(minus.getAttribute("x"));
    const y = Number(minus.getAttribute("y"));
    const style = getComputedStyle(minus);
    const fontSize = Number.parseFloat(style.fontSize) || 16;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const line = document.createElementNS(SVG_NAMESPACE, "line");
    line.setAttribute("data-role", "polarity-negative");
    line.setAttribute("x1", String(x - fontSize * 0.3));
    line.setAttribute("x2", String(x + fontSize * 0.3));
    line.setAttribute("y1", String(y - fontSize * 0.3));
    line.setAttribute("y2", String(y - fontSize * 0.3));
    line.setAttribute("stroke", style.fill || "#111111");
    line.setAttribute("stroke-width", String(Math.max(1, fontSize * 0.08)));
    minus.replaceWith(line);
  }
}

/** A jsPDF font style: the weight and slant a run of text is set in. */
export type PdfFontStyle = "normal" | "bold" | "italic" | "bolditalic";

/** Each text node of the scene's text, and the style it is set in. */
function styledTextNodes(
  svg: SVGSVGElement,
): { node: Text; style: PdfFontStyle }[] {
  const walker = document.createTreeWalker(svg, NodeFilter.SHOW_TEXT);
  const nodes: { node: Text; style: PdfFontStyle }[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    // Spaces too: their advance is the face's as well.
    if (!text.parentElement?.closest("text") || !text.data) continue;
    const computed = getComputedStyle(text.parentElement);
    const bold =
      computed.fontWeight === "bold" ||
      Number.parseInt(computed.fontWeight, 10) >= 600;
    const italic = /^(?:italic|oblique)/u.test(computed.fontStyle);
    const style = bold
      ? italic
        ? "bolditalic"
        : "bold"
      : italic
        ? "italic"
        : "normal";
    nodes.push({ node: text, style });
  }
  return nodes;
}

/**
 * The characters the scene's text sets in each style, for the caller to
 * find their faces before setTextInFamilies.
 */
export function textGlyphsByStyle(
  svg: SVGSVGElement,
): Map<PdfFontStyle, Set<string>> {
  const glyphs = new Map<PdfFontStyle, Set<string>>();
  for (const { node, style } of styledTextNodes(svg)) {
    const set = glyphs.get(style) ?? new Set<string>();
    glyphs.set(style, set);
    for (const glyph of node.data) set.add(glyph);
  }
  return glyphs;
}

/** Where a character goes in the PDF: its face, and the text written. */
export interface PdfGlyph {
  family: string;
  /** The character itself, or a blank of its width that the face holds. */
  text: string;
}

export type PdfFontRuns = ReadonlyMap<
  string,
  ReadonlyMap<PdfFontStyle, readonly string[]>
>;

/**
 * Resolve each glyph to an embedded face, preserving contiguous runs of
 * that face. PDF has no CSS font fallback: Greek/math and the round period
 * must explicitly name the face the browser selects for them. Return only
 * the text written with each used family and style, for font subsetting.
 */
export function setTextInFamilies(
  svg: SVGSVGElement,
  place: (glyph: string, style: PdfFontStyle) => PdfGlyph,
): PdfFontRuns {
  const families = new Map<string, Map<PdfFontStyle, string[]>>();
  for (const { node, style } of styledTextNodes(svg)) {
    const fragment = document.createDocumentFragment();
    let span: SVGTSpanElement | undefined;
    for (const glyph of node.data) {
      const { family, text } = place(glyph, style);
      if (!text) continue;
      if (span?.getAttribute("font-family") !== family) {
        span = document.createElementNS(SVG_NAMESPACE, "tspan");
        span.setAttribute("font-family", family);
        fragment.append(span);
      }
      span.textContent += text;
    }
    for (const run of fragment.children) {
      const family = run.getAttribute("font-family")!;
      const styles = families.get(family) ?? new Map<PdfFontStyle, string[]>();
      const text = styles.get(style) ?? [];
      text.push(run.textContent!);
      styles.set(style, text);
      families.set(family, styles);
    }
    node.replaceWith(fragment);
  }
  return families;
}

/**
 * Expand renderer constructs that svg2pdf does not implement. This mutates
 * only the temporary, live-DOM clone used for PDF conversion; canonical SVG
 * bytes remain unchanged.
 */
export function normalizeFormalSvgForSvg2Pdf(svg: SVGSVGElement): void {
  materializeTextDecorations(svg);

  // svg2pdf accepts px/em font sizes but resolves percentages to zero. Capture
  // the browser-computed size before translating baseline offsets.
  for (const span of svg.querySelectorAll<SVGTSpanElement>(
    'tspan[font-size$="%"]',
  )) {
    const fontSize = Number.parseFloat(getComputedStyle(span).fontSize);
    if (!Number.isFinite(fontSize) || fontSize <= 0) {
      throw new Error("Vector PDF could not resolve a rich-text font size");
    }
    span.setAttribute("font-size", `${fontSize}px`);
  }

  for (const script of svg.querySelectorAll<SVGTSpanElement>(
    "tspan[baseline-shift]",
  )) {
    const text = script.closest<SVGTextElement>("text");
    const first = renderedTextNode(script);
    if (!text || !first) continue;
    const shift = cssLengthInPixels(
      script.getAttribute("baseline-shift"),
      script,
    );
    // SVG baseline-shift raises positive values; SVG dy lowers them.
    addRelativePosition(first, "dy", -shift);
    const next = nextRenderedTextNode(script, text);
    if (next) addRelativePosition(next, "dy", shift);
    script.removeAttribute("baseline-shift");
  }

  const emptyPositioningSpans = [
    ...svg.querySelectorAll<SVGTSpanElement>("tspan[dx], tspan[dy]"),
  ].filter((span) => !renderedTextNode(span));
  for (const reset of emptyPositioningSpans) {
    const text = reset.closest<SVGTextElement>("text");
    if (text) {
      const next = nextRenderedTextNode(reset, text);
      if (next) {
        addRelativePosition(
          next,
          "dx",
          cssLengthInPixels(reset.getAttribute("dx"), reset),
        );
        addRelativePosition(
          next,
          "dy",
          cssLengthInPixels(reset.getAttribute("dy"), reset),
        );
      }
    }
    reset.remove();
  }

  if (svg.querySelector('tspan[font-size$="%"], tspan[baseline-shift]')) {
    throw new Error("Vector PDF contains unsupported rich-text positioning");
  }
}
