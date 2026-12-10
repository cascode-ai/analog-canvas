import type {
  FormalExportSource,
  PngRasterLimits,
  RasterExport,
} from "./index.js";
import {
  DEFAULT_EXPORT_SCALE,
  PNG_REFERENCE_DPI,
  planPngRaster,
} from "./index.js";
import { withPngDpi } from "./png-density.js";
import {
  formalSvgTextFace,
  inlineSchematicWebFontFaceCss,
  withSchematicFontFaces,
} from "./browser-fonts.js";

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Browser could not rasterize SVG"));
    image.src = url;
  });
}

function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Browser could not encode PNG"));
    }, "image/png");
  });
}

/** Rasterizes the canonical formal SVG without loading the PDF toolchain. */
export async function rasterizeFormalSvgInBrowser(
  source: FormalExportSource,
  scale = DEFAULT_EXPORT_SCALE,
  options: PngRasterLimits & {
    background?: "white" | "transparent";
    dpi?: number;
  } = {},
): Promise<RasterExport> {
  const requestedScale =
    options.dpi === undefined ? scale : options.dpi / PNG_REFERENCE_DPI;
  const size = planPngRaster(source.bounds, requestedScale, options);
  const { width, height, reduced } = size;
  // An SVG drawn as an image loads no font, so it carries its own: the PNG
  // shows the face its labels were measured in, on any system (#1413).
  // Without them it still draws, in whatever the system has.
  const fonts = await inlineSchematicWebFontFaceCss(
    fetch,
    formalSvgTextFace(source.svg),
  ).catch(() => "");
  let canvas: HTMLCanvasElement | undefined;
  const svgUrl = URL.createObjectURL(
    new Blob([fonts ? withSchematicFontFaces(source.svg, fonts) : source.svg], {
      type: "image/svg+xml",
    }),
  );
  try {
    const image = await loadImage(svgUrl);
    // Drawn once decoded, with the faces it carries, where a browser can say.
    await image.decode?.().catch(() => {});
    canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas 2D is unavailable");
    if (options.background !== "transparent") {
      context.fillStyle = "white";
      context.fillRect(0, 0, width, height);
    }
    context.drawImage(image, 0, 0, width, height);
    const bytes = new Uint8Array(
      await (await canvasBlob(canvas)).arrayBuffer(),
    );
    return {
      bytes:
        options.dpi === undefined
          ? bytes
          : withPngDpi(bytes, size.scale * PNG_REFERENCE_DPI),
      width,
      height,
      mediaType: "image/png",
      ...(reduced ? { reduced } : {}),
    };
  } finally {
    URL.revokeObjectURL(svgUrl);
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
