import {
  DOMParser,
  XMLSerializer,
  type Element,
  type Node,
} from "@xmldom/xmldom";
import svgToPdf from "@pdfmake/svg-to-pdfkit";
import PDFDocument from "pdfkit";

import type { VectorPdfExport } from "./browser-pdf.js";
import { cjkFaceForGlyph, cjkPdfFontFile } from "./cjk-pdf-faces.js";
import {
  blankFor,
  omittedGlyphsNotice,
  WIDE_BLANK,
  writableCodePoints,
} from "./font-coverage.js";
import { loadHeadlessFont } from "./headless-raster-assets.js";
import { headlessPdfFontPlan, type HeadlessFontFile } from "./headless-text.js";
import { EXPORT_VERSION, type FormalExportSource } from "./index.js";
import type { PdfFontStyle } from "./svg2pdf-compat.js";
import { formalPdfPageSize } from "./pdf-page.js";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const fontStyleIndex: Readonly<Record<PdfFontStyle, number>> = {
  normal: 0,
  bold: 1,
  italic: 2,
  bolditalic: 3,
};

function styleOf(element: Element, inherited: PdfFontStyle): PdfFontStyle {
  const css = element.getAttribute("style") ?? "";
  const weight =
    /(?:^|;)\s*font-weight:\s*([^;]+)/u.exec(css)?.[1]?.trim() ??
    element.getAttribute("font-weight");
  const slant =
    /(?:^|;)\s*font-style:\s*([^;]+)/u.exec(css)?.[1]?.trim() ??
    element.getAttribute("font-style");
  const bold = weight
    ? weight === "bold" || Number(weight) >= 600
    : inherited.startsWith("bold");
  const italic = slant
    ? /^(?:italic|oblique)/u.test(slant)
    : inherited.endsWith("italic");
  return bold ? (italic ? "bolditalic" : "bold") : italic ? "italic" : "normal";
}

function textLeaves(root: Element) {
  const result: { node: Node; text: string; style: PdfFontStyle }[] = [];
  function visit(element: Element, inherited: PdfFontStyle, inText: boolean) {
    const style = styleOf(element, inherited);
    const isText = inText || element.localName === "text";
    for (const child of Array.from(element.childNodes)) {
      if (child.nodeType === 1) visit(child as Element, style, isText);
      else if (isText && child.nodeType === 3 && child.nodeValue)
        result.push({ node: child, text: child.nodeValue, style });
    }
  }
  visit(root, "normal", false);
  return result;
}

interface PdfFace {
  bytes: Buffer;
  glyphs: ReadonlySet<number>;
}

const faceCache = new Map<string, Promise<PdfFace>>();

function readFace(file: HeadlessFontFile): Promise<PdfFace> {
  const key = `${file.source}/${file.file}`;
  let found = faceCache.get(key);
  if (!found) {
    found = loadHeadlessFont(file).then((bytes) => ({
      bytes: Buffer.from(bytes),
      glyphs: writableCodePoints(bytes),
    }));
    faceCache.set(key, found);
    void found.catch(() => faceCache.delete(key));
  }
  return found;
}

const cjkFile = (index: number, style: PdfFontStyle): HeadlessFontFile => ({
  source: "exporters",
  file: cjkPdfFontFile(index, style),
});

async function preparePdfScene(svg: string) {
  const document = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = document.documentElement;
  if (root?.localName !== "svg")
    throw new Error("Formal drawing has no SVG root");
  const leaves = textLeaves(root);
  const fonts = headlessPdfFontPlan(svg);
  const filesByStyle = new Map<PdfFontStyle, Map<string, HeadlessFontFile>>();
  for (const { text, style } of leaves) {
    let files = filesByStyle.get(style);
    if (!files) {
      const index = fontStyleIndex[style];
      const base = [fonts.primary[index]!, fonts.fallback[index]!];
      files = new Map(base.map((file) => [file.file, file]));
      filesByStyle.set(style, files);
    }
    for (const glyph of text) {
      const cjk = cjkFaceForGlyph(glyph);
      if (cjk === undefined) continue;
      const file = cjkFile(cjk, style);
      files.set(file.file, file);
    }
  }
  const files = new Map<string, HeadlessFontFile>();
  for (const group of filesByStyle.values())
    for (const [key, file] of group) files.set(key, file);
  const initial = fonts.primary[0]!;
  files.set(initial.file, initial);
  const faces = new Map(
    await Promise.all(
      [...files].map(
        async ([key, file], index) =>
          [
            key,
            { ...(await readFace(file)), family: `CanvasPdfFace${index}` },
          ] as const,
      ),
    ),
  );

  const omitted = new Set<string>();
  for (const { node, text, style } of leaves) {
    const styleIndex = fontStyleIndex[style];
    const primary = faces.get(fonts.primary[styleIndex]!.file)!;
    const fallback = faces.get(fonts.fallback[styleIndex]!.file)!;
    const fragment = document.createDocumentFragment();
    let span: Element | undefined;
    for (const glyph of text) {
      const code = glyph.codePointAt(0)!;
      const cjk = cjkFaceForGlyph(glyph);
      const choice =
        cjk === undefined ? undefined : faces.get(cjkPdfFontFile(cjk, style));
      const face = primary.glyphs.has(code)
        ? primary
        : fallback.glyphs.has(code)
          ? fallback
          : choice?.glyphs.has(code)
            ? choice
            : undefined;
      let value = glyph;
      if (!face) {
        value = blankFor(glyph);
        if (!value) continue;
        omitted.add(glyph);
        if (value === WIDE_BLANK) value = "\u2003";
      }
      const family = (face ?? fallback).family;
      if (span?.getAttribute("font-family") !== family) {
        span = document.createElementNS(SVG_NAMESPACE, "tspan");
        span.setAttribute("font-family", family);
        fragment.appendChild(span);
      }
      span.textContent += value;
    }
    node.parentNode?.replaceChild(fragment, node);
  }
  return {
    svg: new XMLSerializer().serializeToString(document),
    faces: [...faces.values()],
    initial: faces.get(initial.file)!,
    omitted: [...omitted],
  };
}

/** Write the formal SVG as PDF drawing commands and selectable text in Node. */
export async function vectorizeFormalSvgHeadless(
  source: FormalExportSource,
): Promise<VectorPdfExport> {
  const { width, height } = formalPdfPageSize(source.bounds);
  const scene = await preparePdfScene(source.svg);
  const fixedDate = new Date("2000-01-01T00:00:00.000Z");
  // PDFKit also accepts a Buffer for its initial face. Supply it so the
  // standalone MCP bundle does not try to read PDFKit's Helvetica data file.
  const options = {
    size: [width, height] as [number, number],
    margin: 0,
    font: scene.initial.bytes as unknown as string,
    info: {
      Title: "Analog Canvas schematic",
      Author: "Analog Canvas",
      Creator: `Analog Canvas exporter ${EXPORT_VERSION}`,
      CreationDate: fixedDate,
      ModDate: fixedDate,
    },
  };
  const pdf = new PDFDocument(options);
  for (const face of scene.faces) pdf.registerFont(face.family, face.bytes);
  const defaultFace = scene.initial.family;
  const families = new Set<string>(scene.faces.map((face) => face.family));
  // The package declaration names the constructor; SVGtoPDF takes the document instance.
  svgToPdf(pdf as unknown as Parameters<typeof svgToPdf>[0], scene.svg, 0, 0, {
    fontCallback: (family) => (families.has(family) ? family : defaultFace),
    imageCallback: (link) => {
      if (!link.startsWith("data:image/"))
        throw new Error("Formal PDF images must be embedded");
      return link;
    },
    documentCallback: () => {
      throw new Error("Formal PDF references must be local");
    },
    warningCallback: (message) => {
      throw new Error(message);
    },
  });
  const bytes = await new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Buffer[] = [];
    pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
    pdf.once("error", reject);
    pdf.once("end", () => resolve(Buffer.concat(chunks)));
    pdf.end();
  });
  return {
    bytes,
    omitted: scene.omitted,
    ...(scene.omitted.length
      ? { notice: omittedGlyphsNotice(scene.omitted) }
      : {}),
  };
}
