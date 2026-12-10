import initResvg, {
  Resvg,
  type RenderedImage,
} from "../vendor/resvg-wasm/resvg.mjs";

import type { SchematicDocument } from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

import type {
  FormalExportSource,
  PngRasterLimits,
  RasterExport,
} from "./index.js";
import {
  DEFAULT_EXPORT_SCALE,
  DEFAULT_FORMAL_EXPORT_MARGIN,
  createFormalExportSource,
  planPngRaster,
} from "./index.js";
import {
  loadHarfBuzzSubsetWasm,
  loadHeadlessFont,
  loadResvgWasm,
} from "./headless-raster-assets.js";
import {
  embedSvgFontSubsets,
  type SvgFontEmbedSources,
} from "./svg-font-embed.js";
import {
  headlessFontPlan,
  withHeadlessSerif,
  withHeadlessTextCompatibility,
  type HeadlessFontFile,
} from "./headless-text.js";

/**
 * Formal figures with no browser and no native module (#1498 local mode):
 * resvg compiled to WebAssembly draws the formal SVG in the same fonts as
 * ./node.ts, and measures its crop as the browser does (browser-bounds.ts),
 * from the glyphs actually drawn.
 */

let ready: Promise<void> | undefined;
const fonts = new Map<string, Promise<Uint8Array>>();

function fontBytes(font: HeadlessFontFile): Promise<Uint8Array> {
  const key = `${font.source}/${font.file}`;
  let bytes = fonts.get(key);
  if (!bytes) {
    bytes = loadHeadlessFont(font);
    fonts.set(key, bytes);
  }
  return bytes;
}

async function renderer(
  svg: string,
  scale: number,
  background?: string,
): Promise<Resvg> {
  ready ??= loadResvgWasm().then(async (bytes) => {
    await initResvg({ module_or_path: new Uint8Array(bytes) });
  });
  await ready;
  const raster = withHeadlessSerif(svg);
  const plan = headlessFontPlan(raster);
  return new Resvg(
    withHeadlessTextCompatibility(raster),
    JSON.stringify({
      fitTo: { mode: "zoom", value: scale },
      background,
      font: {
        loadSystemFonts: false,
        defaultFontFamily: plan.defaultFontFamily,
        sansSerifFamily: plan.sansSerifFamily,
        serifFamily: plan.serifFamily,
      },
    }),
    await Promise.all(plan.files.map(fontBytes)),
  );
}

const VIEW_BOX = /(<svg\b[^>]*\sviewBox=")([^"]+)(")/u;
/** A formal background is the root's first rect, the size of the view box. */
const BACKGROUND =
  /(<\/title>)<rect x="[^"]*" y="[^"]*" width="[^"]*" height="[^"]*"( fill="([^"]*)"\/>)/u;

function measurementScene(source: FormalExportSource): string {
  // Measure on a canvas wider than the estimated one, without the background
  // that fills it, so a label the estimate cut short is measured whole.
  const pad = Math.max(source.bounds.width, source.bounds.height);
  const wide = {
    x: source.bounds.x - pad,
    y: source.bounds.y - pad,
    width: source.bounds.width + pad * 2,
    height: source.bounds.height + pad * 2,
  };
  return source.svg
    .replace(BACKGROUND, "$1")
    .replace(VIEW_BOX, `$1${wide.x} ${wide.y} ${wide.width} ${wide.height}$3`);
}

function inkBounds(
  resvg: Resvg,
  scene: string,
  margin: number,
  fallback: FormalExportSource["bounds"],
): FormalExportSource["bounds"] {
  // getBBox, in the SVG's own user units; innerBBox in resvg 2.6 keeps only
  // a group's last child. It leaves strokes out: reserve the widest one's
  // envelope, miter joins included, as the browser measurement does.
  const box = resvg.getBBox();
  if (!box) return fallback;
  try {
    let stroke = 0;
    for (const match of scene.matchAll(/stroke-width(?:="|:)([0-9.]+)/gu)) {
      const width = Number(match[1]);
      if (Number.isFinite(width)) stroke = Math.max(stroke, width);
    }
    const outset = margin + stroke;
    return {
      x: box.x - outset,
      y: box.y - outset,
      width: Math.max(1, box.width + outset * 2),
      height: Math.max(1, box.height + outset * 2),
    };
  } finally {
    box.free();
  }
}

/**
 * Crop a formal source to what it draws plus `margin`, measured in the faces
 * the PNG is drawn in, as the browser measures it for its own exports.
 */
export async function measureFormalExportSourceHeadless(
  source: FormalExportSource,
  margin: number,
): Promise<FormalExportSource> {
  const scene = measurementScene(source);
  const resvg = await renderer(scene, 1);
  let bounds: FormalExportSource["bounds"];
  try {
    bounds = inkBounds(resvg, scene, margin, source.bounds);
  } finally {
    resvg.free();
  }
  if (bounds === source.bounds) return source;
  const viewBox = `${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height}`;
  const svg = source.svg
    .replace(VIEW_BOX, `$1${viewBox}$3`)
    .replace(
      BACKGROUND,
      `$1<rect x="${bounds.x}" y="${bounds.y}" width="${bounds.width}" height="${bounds.height}"$2`,
    );
  return { svg, bounds };
}

/** One measured source for headless SVG and PNG files, as
 * createBrowserFormalExportSource makes one in a browser. */
export async function createHeadlessFormalExportSource(
  document: SchematicDocument,
  resolver: SymbolResolver,
  options: Parameters<typeof createFormalExportSource>[2] = {},
): Promise<FormalExportSource> {
  const source = createFormalExportSource(document, resolver, options);
  if (options.bounds) return source;
  return measureFormalExportSourceHeadless(
    source,
    options.margin ?? DEFAULT_FORMAL_EXPORT_MARGIN,
  );
}

/** The formal PNG at `scale` pixels per unit, as ./node.ts draws it. */
export async function rasterizeFormalSvgHeadless(
  source: FormalExportSource,
  scale = DEFAULT_EXPORT_SCALE,
  options: PngRasterLimits = {},
): Promise<RasterExport> {
  if (!Number.isInteger(scale) || scale < 1 || scale > 8)
    throw new Error("Export scale must be an integer from 1 through 8");
  const { width, height, reduced } = planPngRaster(
    source.bounds,
    scale,
    options,
  );
  // Set the viewport to the planned pixel size when fitting. A resvg zoom
  // rounds the source size and the result independently.
  const usePlannedViewport = reduced || options.fitToLimits;
  const svg = usePlannedViewport
    ? source.svg.replace(/<svg\b[^>]*>/u, (root) =>
        root
          .replace(/\s(?:width|height)="[^"]*"/gu, "")
          .replace(/>$/u, ` width="${width}" height="${height}">`),
      )
    : source.svg;
  const resvg = await renderer(svg, usePlannedViewport ? 1 : scale);
  try {
    return takePng(resvg.render(), reduced);
  } finally {
    resvg.free();
  }
}

function takePng(image: RenderedImage, reduced?: true): RasterExport {
  try {
    return {
      bytes: image.asPng(),
      width: image.width,
      height: image.height,
      mediaType: "image/png",
      ...(reduced ? { reduced } : {}),
    };
  } finally {
    image.free();
  }
}

/** Measure and rasterize one parsed tree for a local PNG download. */
export async function createHeadlessFormalPng(
  document: SchematicDocument,
  resolver: SymbolResolver,
  options: Parameters<typeof createFormalExportSource>[2] = {},
  limits: PngRasterLimits = {},
): Promise<RasterExport> {
  const source = createFormalExportSource(document, resolver, options);
  const rasterLimits = { ...limits, fitToLimits: limits.fitToLimits ?? true };
  if (options.bounds)
    return rasterizeFormalSvgHeadless(
      source,
      DEFAULT_EXPORT_SCALE,
      rasterLimits,
    );

  const scene = measurementScene(source);
  const background = BACKGROUND.exec(source.svg)?.[3];
  const resvg = await renderer(scene, 1, background);
  try {
    const bounds = inkBounds(
      resvg,
      scene,
      options.margin ?? DEFAULT_FORMAL_EXPORT_MARGIN,
      source.bounds,
    );
    const size = planPngRaster(bounds, DEFAULT_EXPORT_SCALE, rasterLimits);
    return takePng(
      resvg.renderViewport(
        bounds.x,
        bounds.y,
        bounds.width,
        bounds.height,
        size.width,
        size.height,
      ),
      size.reduced,
    );
  } finally {
    resvg.free();
  }
}

const headlessFontSources: SvgFontEmbedSources = {
  wasm: loadHarfBuzzSubsetWasm,
  readFont: (file) => fontBytes({ source: "exporters", file }),
};

/**
 * A formal SVG that draws the same on every computer: its text in embedded
 * subsets of the faces the headless PNG uses (#2427).
 */
export function embedFormalSvgFontsHeadless(svg: string): Promise<string> {
  return embedSvgFontSubsets(svg, headlessFontSources);
}
