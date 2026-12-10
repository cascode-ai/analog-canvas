import type { Rect, SchematicDocument } from "@icm/model";
import { renderDocumentSvg } from "@icm/render-svg";
import type { SvgRenderOptions } from "@icm/render-svg";
import type { SymbolResolver } from "@icm/symbols";

export { omittedGlyphsRefusal } from "./font-coverage.js";

export const EXPORT_VERSION = "0.1";
export const DEFAULT_EXPORT_SCALE = 3;
/** Roughly one canonical 1.6-unit wire width around formal file exports. */
export const DEFAULT_FORMAL_EXPORT_MARGIN = 2;

export interface FormalExportSource {
  svg: string;
  bounds: Rect;
}

export interface RasterExport {
  bytes: Uint8Array;
  width: number;
  height: number;
  mediaType: "image/png";
  reduced?: true;
}

export interface PngRasterLimits {
  maxPixels?: number;
  maxDimension?: number;
  fitToLimits?: boolean;
}

/** Drawing units per inch in the SVG's CSS pixel coordinate system. */
export const PNG_REFERENCE_DPI = 96;
export { planPngDensity } from "./png-density.js";

export function planPngRaster(
  bounds: Pick<Rect, "width" | "height">,
  scale = DEFAULT_EXPORT_SCALE,
  {
    maxPixels = 64_000_000,
    maxDimension = 16_384,
    fitToLimits,
  }: PngRasterLimits = {},
): { width: number; height: number; scale: number; reduced?: true } {
  const values = [bounds.width, bounds.height, scale, maxPixels, maxDimension];
  const error =
    "Image is too large to rasterize safely; select fewer objects or use SVG";
  if (
    values.some((value) => !Number.isFinite(value) || value <= 0) ||
    maxPixels < 1 ||
    maxDimension < 1
  )
    throw new Error(error);

  const edge = Math.floor(Math.min(maxDimension, maxPixels));
  const width = Math.max(1, Math.round(bounds.width * scale));
  const height = Math.max(1, Math.round(bounds.height * scale));
  if (width <= edge && height <= edge && width * height <= maxPixels)
    return { width, height, scale };
  if (!fitToLimits) throw new Error(error);

  const fit = Math.min(
    scale,
    edge / bounds.width,
    edge / bounds.height,
    Math.sqrt(maxPixels / bounds.width / bounds.height),
  );
  const fittedWidth = Math.min(
    edge,
    Math.max(1, Math.floor(bounds.width * fit)),
  );
  const fittedHeight = Math.min(
    edge,
    Math.floor(maxPixels / fittedWidth),
    Math.max(1, Math.floor(bounds.height * fit)),
  );
  return {
    width: fittedWidth,
    height: fittedHeight,
    scale: fit,
    reduced: true,
  };
}

export function createFormalExportSource(
  document: SchematicDocument,
  resolver: SymbolResolver,
  options: Pick<
    SvgRenderOptions,
    "title" | "margin" | "objectIds" | "background" | "bounds"
  > = {},
): FormalExportSource {
  const svg = renderDocumentSvg(document, resolver, {
    ...options,
    margin: options.margin ?? DEFAULT_FORMAL_EXPORT_MARGIN,
  });
  const match = /viewBox="([^"]+)"/u.exec(svg);
  if (!match) throw new Error("Formal SVG has no viewBox");
  const values = match[1]!.split(/\s+/u).map(Number);
  if (values.length !== 4 || values.some((value) => !Number.isFinite(value))) {
    throw new Error("Formal SVG viewBox is invalid");
  }
  const [x, y, width, height] = values as [number, number, number, number];
  return { svg, bounds: { x, y, width, height } };
}

/** One measured source for browser SVG, PNG, PDF, clipboard and Agent files. */
export async function createBrowserFormalExportSource(
  document: SchematicDocument,
  resolver: SymbolResolver,
  options: Parameters<typeof createFormalExportSource>[2] = {},
): Promise<FormalExportSource> {
  const source = createFormalExportSource(document, resolver, options);
  if (options.bounds) return source;
  const { measureFormalExportSource } = await import("./browser-bounds.js");
  return measureFormalExportSource(
    source,
    options.margin ?? DEFAULT_FORMAL_EXPORT_MARGIN,
  );
}

export function safeExportBaseName(name: string): string {
  const normalized = name
    .normalize("NFKD")
    .replaceAll(/[^a-z0-9]+/giu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .toLowerCase();
  return normalized || "schematic";
}
