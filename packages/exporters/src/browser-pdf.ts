import dejaVuSansUrl from "dejavu-fonts-ttf/ttf/DejaVuSans.ttf?url";
import dejaVuSansBoldUrl from "dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf?url";
import dejaVuSansBoldObliqueUrl from "dejavu-fonts-ttf/ttf/DejaVuSans-BoldOblique.ttf?url";
import dejaVuSansObliqueUrl from "dejavu-fonts-ttf/ttf/DejaVuSans-Oblique.ttf?url";
import { jsPDF } from "jspdf";
import {
  schematicRoundPeriodFontBase64,
  type SchematicTextFace,
} from "@icm/derived";
import metropolisUrl from "../fonts/metropolis/Metropolis-Regular.ttf?url";
import metropolisBoldUrl from "../fonts/metropolis/Metropolis-Bold.ttf?url";
import metropolisItalicUrl from "../fonts/metropolis/Metropolis-RegularItalic.ttf?url";
import metropolisBoldItalicUrl from "../fonts/metropolis/Metropolis-BoldItalic.ttf?url";
import greekUrl from "../fonts/ICMGreek-Regular.ttf?url";
import greekBoldUrl from "../fonts/ICMGreek-Bold.ttf?url";
import greekItalicUrl from "../fonts/ICMGreek-Italic.ttf?url";
import greekBoldItalicUrl from "../fonts/ICMGreek-BoldItalic.ttf?url";
import serifUrl from "../fonts/liberation-serif/LiberationSerif-Regular.ttf?url";
import serifBoldUrl from "../fonts/liberation-serif/LiberationSerif-Bold.ttf?url";
import serifItalicUrl from "../fonts/liberation-serif/LiberationSerif-Italic.ttf?url";
import serifBoldItalicUrl from "../fonts/liberation-serif/LiberationSerif-BoldItalic.ttf?url";
import chosenSansUrl from "../fonts/liberation-sans/LiberationSans-Regular.ttf?url";
import chosenSansBoldUrl from "../fonts/liberation-sans/LiberationSans-Bold.ttf?url";
import chosenSansItalicUrl from "../fonts/liberation-sans/LiberationSans-Italic.ttf?url";
import chosenSansBoldItalicUrl from "../fonts/liberation-sans/LiberationSans-BoldItalic.ttf?url";
import modernUrl from "../fonts/ICMModern-Regular.ttf?url";
import modernBoldUrl from "../fonts/ICMModern-Bold.ttf?url";
import modernItalicUrl from "../fonts/ICMModern-Italic.ttf?url";
import modernBoldItalicUrl from "../fonts/ICMModern-BoldItalic.ttf?url";
import { latinModernGlyphs } from "./latin-modern-coverage.generated.js";
import { greekGlyphs } from "./greek-coverage.generated.js";
import { metropolisGlyphs } from "./metropolis-coverage.generated.js";
import { sansGlyphs } from "./sans-coverage.generated.js";
import { serifGlyphs } from "./serif-coverage.generated.js";

import type { FormalExportSource, RasterExport } from "./index.js";
import { EXPORT_VERSION } from "./index.js";
import { rasterizeFormalSvgInBrowser } from "./browser-raster.js";
import { formalPdfPageSize } from "./pdf-page.js";
import { formalSvgTextFace } from "./browser-fonts.js";
import { readBrowserSubsetWasm } from "./browser-font-subset.js";
import { subsetTrueTypeFont } from "./truetype-subset.js";
import {
  CJK_PDF_FACE_COUNT,
  cjkFaceForGlyph,
  cjkPdfFontFile,
} from "./cjk-pdf-faces.js";
import {
  blankFor,
  omittedGlyphsNotice,
  unwritableGlyphs,
  WIDE_BLANK,
  writableCodePoints,
} from "./font-coverage.js";
import {
  normalizeFormalSvgForSvg2Pdf,
  setTextInFamilies,
  textGlyphsByStyle,
  type PdfFontRuns,
  type PdfFontStyle,
  type PdfGlyph,
} from "./svg2pdf-compat.js";

/**
 * Embed the same stack the canvas draws: Metropolis, ICM Greek for its Greek,
 * DejaVu for other glyphs it lacks, and the round period; or, for a Document set in a face of its
 * choosing, that face and DejaVu: unmodified Liberation Serif or Liberation
 * Sans, or Latin Modern Roman as the TrueType ICM Modern (jsPDF embeds no
 * CFF outlines). CJK text, which the canvas draws in a system face, takes
 * the CJK faces in every case, with the requested weight and slant.
 */
const SCHEMATIC_FAMILY = "ICM Schematic";
const SERIF_FAMILY = "ICM Schematic Serif";
const SANS_FAMILY = "ICM Schematic Sans";
const MODERN_FAMILY = "ICM Schematic Modern";
const GREEK_FAMILY = "ICM Greek";
const SYMBOL_FAMILY = "ICM Symbols";
const PERIOD_FAMILY = "ICM Round Period";
// Letters, not digits: a family name token may not start with a digit.
const CJK_FAMILIES = Array.from(
  { length: CJK_PDF_FACE_COUNT },
  (_, index) => `ICM CJK ${String.fromCharCode(65 + index)}`,
);
const CJK_URLS = import.meta.glob<string>("../fonts/cjk/*.ttf", {
  eager: true,
  query: "?url",
  import: "default",
});
const cjkUrl = (index: number, style: PdfFontStyle) =>
  CJK_URLS[`../fonts/${cjkPdfFontFile(index, style)}`]!;
/** The face holding WIDE_BLANK: the first. */
const CJK_WIDE_BLANK_FAMILY = "ICM CJK A";
const periodUrl = `data:font/ttf;base64,${schematicRoundPeriodFontBase64}`;
function everyStyle(url: string): Record<PdfFontStyle, string> {
  return { normal: url, bold: url, italic: url, bolditalic: url };
}
const SCHEMATIC_FACES: Record<string, Record<PdfFontStyle, string>> = {
  [SCHEMATIC_FAMILY]: {
    normal: metropolisUrl,
    bold: metropolisBoldUrl,
    italic: metropolisItalicUrl,
    bolditalic: metropolisBoldItalicUrl,
  },
  [SERIF_FAMILY]: {
    normal: serifUrl,
    bold: serifBoldUrl,
    italic: serifItalicUrl,
    bolditalic: serifBoldItalicUrl,
  },
  [SANS_FAMILY]: {
    normal: chosenSansUrl,
    bold: chosenSansBoldUrl,
    italic: chosenSansItalicUrl,
    bolditalic: chosenSansBoldItalicUrl,
  },
  [MODERN_FAMILY]: {
    normal: modernUrl,
    bold: modernBoldUrl,
    italic: modernItalicUrl,
    bolditalic: modernBoldItalicUrl,
  },
  [GREEK_FAMILY]: {
    normal: greekUrl,
    bold: greekBoldUrl,
    italic: greekItalicUrl,
    bolditalic: greekBoldItalicUrl,
  },
  [SYMBOL_FAMILY]: {
    normal: dejaVuSansUrl,
    bold: dejaVuSansBoldUrl,
    italic: dejaVuSansObliqueUrl,
    bolditalic: dejaVuSansBoldObliqueUrl,
  },
  [PERIOD_FAMILY]: everyStyle(periodUrl),
  ...Object.fromEntries(
    CJK_FAMILIES.map((family, index) => [
      family,
      {
        normal: cjkUrl(index, "normal"),
        bold: cjkUrl(index, "bold"),
        italic: cjkUrl(index, "italic"),
        bolditalic: cjkUrl(index, "bolditalic"),
      },
    ]),
  ),
};
/** The family for a glyph neither primary face holds. */
function fallbackFamily(glyph: string): string {
  const face = cjkFaceForGlyph(glyph);
  return (face === undefined ? undefined : CJK_FAMILIES[face]) ?? SYMBOL_FAMILY;
}
const primaryGlyphs = new Set(metropolisGlyphs);
const metropolisGreek = new Set(greekGlyphs);
function familyForGlyph(glyph: string): string {
  return glyph === "."
    ? PERIOD_FAMILY
    : primaryGlyphs.has(glyph)
      ? SCHEMATIC_FAMILY
      : metropolisGreek.has(glyph)
        ? GREEK_FAMILY
        : fallbackFamily(glyph);
}
/** A chosen face's family for the glyphs it holds, without a round period. */
function chosenFamilyForGlyph(family: string, glyphs: string) {
  const held = new Set(glyphs);
  return (glyph: string) => (held.has(glyph) ? family : fallbackFamily(glyph));
}
const FAMILY_FOR_GLYPH: Readonly<
  Record<SchematicTextFace, (glyph: string) => string>
> = {
  metropolis: familyForGlyph,
  serif: chosenFamilyForGlyph(SERIF_FAMILY, serifGlyphs),
  sans: chosenFamilyForGlyph(SANS_FAMILY, sansGlyphs),
  "latin-modern": chosenFamilyForGlyph(MODERN_FAMILY, latinModernGlyphs),
};

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
}

/** A face file, read once however many families and styles stand for it. */
interface FaceFile {
  file: string;
  bytes: ArrayBuffer;
  /** What jsPDF can write in it. */
  writable: ReadonlySet<number>;
}
const faceCache = new Map<string, Promise<Omit<FaceFile, "file">>>();

async function readFace(
  family: string,
  style: PdfFontStyle,
): Promise<FaceFile> {
  const url = SCHEMATIC_FACES[family]?.[style];
  if (!url) throw new Error(`Unknown schematic font ${family} ${style}`);
  let face = faceCache.get(url);
  if (!face) {
    face = (async () => {
      const response = await fetch(url);
      if (!response.ok)
        throw new Error(
          `Vector PDF could not load the schematic font (HTTP ${response.status})`,
        );
      const bytes = await response.arrayBuffer();
      return { bytes, writable: writableCodePoints(new Uint8Array(bytes)) };
    })();
    faceCache.set(url, face);
    void face.catch(() => faceCache.delete(url));
  }
  return { file: `${family}-${style}.ttf`, ...(await face) };
}

/** Each family a style's characters are set in, with its characters. */
function glyphsByFamily(
  glyphs: Iterable<string>,
  familyFor: (glyph: string) => string,
): Map<string, string[]> {
  const families = new Map<string, string[]>();
  for (const glyph of glyphs) {
    const family = familyFor(glyph);
    const list = families.get(family) ?? [];
    families.set(family, list);
    list.push(glyph);
  }
  return families;
}

/**
 * Where each character of the scene's text goes, once the faces it asks
 * for are read: its own face, or, where that face lacks it, a blank of
 * about its width; jsPDF would write it as nothing, and the rest of its run
 * with it. The characters left out are returned for the export to name.
 */
export function pdfTextPlan(
  glyphs: ReadonlyMap<PdfFontStyle, ReadonlySet<string>>,
  textFace: SchematicTextFace,
  writable: (family: string, style: PdfFontStyle) => ReadonlySet<number>,
): {
  /** Where a character set in a style goes. */
  place: (glyph: string, style: PdfFontStyle) => PdfGlyph;
  omitted: string[];
} {
  const familyFor = FAMILY_FOR_GLYPH[textFace];
  const omitted = new Set<string>();
  for (const [style, set] of glyphs)
    for (const [family, list] of glyphsByFamily(set, familyFor))
      for (const glyph of unwritableGlyphs(list, writable(family, style)))
        omitted.add(glyph);
  return {
    place: (glyph, style) => {
      const family = familyFor(glyph);
      if (writable(family, style).has(glyph.codePointAt(0) ?? 0))
        return { family, text: glyph };
      const text = blankFor(glyph);
      return {
        family: text === WIDE_BLANK ? CJK_WIDE_BLANK_FAMILY : SYMBOL_FAMILY,
        text,
      };
    },
    omitted: [...omitted],
  };
}

/** Set the scene's text in the faces that hold it, as pdfTextPlan says. */
async function setTextInFaces(
  svg: SVGSVGElement,
  textFace: SchematicTextFace,
): Promise<{
  families: PdfFontRuns;
  omitted: string[];
}> {
  const glyphs = textGlyphsByStyle(svg);
  const familyFor = FAMILY_FOR_GLYPH[textFace];
  const [faces] = await Promise.all([
    Promise.all(
      [...glyphs].flatMap(([style, set]) =>
        [...glyphsByFamily(set, familyFor).keys()].map(
          async (family) =>
            [
              `${family}/${style}`,
              (await readFace(family, style)).writable,
            ] as const,
        ),
      ),
    ),
    glyphs.size ? readBrowserSubsetWasm() : undefined,
  ]);
  const writable = new Map(faces);
  const plan = pdfTextPlan(
    glyphs,
    textFace,
    (family, style) => writable.get(`${family}/${style}`) ?? new Set(),
  );
  return {
    families: setTextInFamilies(svg, plan.place),
    omitted: plan.omitted,
  };
}

/**
 * Embed each face in the PDF, and add it to the page for the conversion:
 * svg2pdf measures text in the page to place what follows it, so the page
 * must measure with the face the PDF draws. Returns the page's release.
 */
async function embedSchematicFaces(
  pdf: jsPDF,
  families: PdfFontRuns,
): Promise<() => void> {
  const faces: FontFace[] = [];
  // svg2pdf measures in a text element of its own that names the family,
  // but the scene's stylesheet, once in the page, sets every text element's
  // family; give that element back the family it names.
  const measuring = document.createElement("style");
  measuring.textContent = [...families.keys()]
    .map((family) => `text[font-family="${family}"]{font-family:"${family}"}`)
    .join("");
  const release = () => {
    for (const face of faces) document.fonts.delete(face);
    measuring.remove();
  };
  document.head.append(measuring);
  try {
    const loaded = await Promise.all(
      [...families].flatMap(([family, styles]) =>
        [...styles].map(async ([style, runs]) => {
          const { file, bytes } = await readFace(family, style);
          // svg2pdf can normalize whitespace. jsPDF can substitute Arabic
          // presentation forms before mapping the text to glyphs.
          const codepoints = new Set<number>([0x20]);
          for (const run of runs)
            for (const glyph of run + pdf.processArabic(run))
              codepoints.add(glyph.codePointAt(0)!);
          const subset = await subsetTrueTypeFont(
            readBrowserSubsetWasm,
            new Uint8Array(bytes),
            codepoints,
            "pdf",
          );
          return { family, style, file, bytes, subset };
        }),
      ),
    );
    for (const { file, bytes, subset, family, style } of loaded) {
      pdf.addFileToVFS(file, base64(subset));
      pdf.addFont(file, family, style);
      faces.push(
        new FontFace(family, bytes, {
          weight: style.startsWith("bold") ? "700" : "400",
          style: style.endsWith("italic") ? "italic" : "normal",
        }),
      );
    }
    await Promise.all(faces.map((face) => face.load()));
    for (const face of faces) document.fonts.add(face);
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

function formalSvgElement(source: FormalExportSource): {
  host: HTMLDivElement;
  svg: SVGSVGElement;
} {
  const template = document.createElement("template");
  template.innerHTML = source.svg;
  const svg = template.content.querySelector("svg");
  if (!(svg instanceof SVGSVGElement)) {
    throw new Error("Formal export did not produce an SVG element");
  }

  // svg2pdf reads inherited styles and computed geometry from the live DOM. The
  // formal scene is renderer-generated, not user-supplied SVG, and this hidden
  // host is removed immediately after conversion.
  svg.setAttribute("width", String(source.bounds.width));
  svg.setAttribute("height", String(source.bounds.height));
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText =
    "position:fixed;left:-100000px;top:0;pointer-events:none;";
  host.append(svg);
  document.body.append(host);
  normalizeFormalSvgForSvg2Pdf(svg);
  return { host, svg };
}

export { omittedGlyphsRefusal } from "./font-coverage.js";

/** A vector PDF, and what it could not write. */
export interface VectorPdfExport {
  bytes: Uint8Array;
  /** Characters no PDF face holds, written as blank space. */
  omitted: string[];
  /** Says so, for the person or Agent that asked; absent when none. */
  notice?: string;
}

/** Converts the canonical formal SVG into a vector PDF in the browser. */
export async function vectorizeFormalSvgInBrowser(
  source: FormalExportSource,
): Promise<VectorPdfExport> {
  const { width: widthPoints, height: heightPoints } = formalPdfPageSize(
    source.bounds,
  );
  const pdf = new jsPDF({
    orientation: widthPoints > heightPoints ? "landscape" : "portrait",
    unit: "pt",
    format: [widthPoints, heightPoints],
    compress: true,
    precision: 16,
    // Otherwise the file also lists the 14 standard fonts, none embedded.
    putOnlyUsedFonts: true,
  });
  pdf.setProperties({
    title: "Analog Canvas schematic",
    author: "Analog Canvas",
    creator: `Analog Canvas exporter ${EXPORT_VERSION}`,
  });
  pdf.setCreationDate(new Date("2000-01-01T00:00:00.000Z"));

  const { host, svg } = formalSvgElement(source);
  let releaseFaces = () => {};
  try {
    const { families, omitted } = await setTextInFaces(
      svg,
      formalSvgTextFace(source.svg),
    );
    releaseFaces = await embedSchematicFaces(pdf, families);
    // svg2pdf's published UMD entry reads browser globals while it is loaded.
    // Loading it only for an actual browser PDF request keeps the exporter
    // module usable in Node-based editor tests and headless tooling.
    const { svg2pdf } = await import("svg2pdf.js");
    await svg2pdf(svg, pdf, {
      x: 0,
      y: 0,
      width: widthPoints,
      height: heightPoints,
      loadExternalStyleSheets: false,
      loadImages: false,
    });
    const bytes = new Uint8Array(pdf.output("arraybuffer"));
    return omitted.length
      ? { bytes, omitted, notice: omittedGlyphsNotice(omitted) }
      : { bytes, omitted };
  } finally {
    releaseFaces();
    host.remove();
  }
}

/** Backward-compatible combined export for callers that explicitly need both. */
export async function exportFormalArtifactsInBrowser(
  source: FormalExportSource,
): Promise<{ png: RasterExport; pdf: VectorPdfExport }> {
  const png = await rasterizeFormalSvgInBrowser(source);
  return { png, pdf: await vectorizeFormalSvgInBrowser(source) };
}
