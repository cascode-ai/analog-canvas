/* tslint:disable */
/* eslint-disable */
export class BBox {
  private constructor();
  free(): void;
  x: number;
  y: number;
  width: number;
  height: number;
}
export class RenderedImage {
  private constructor();
  free(): void;
  /**
   * Write the image data to Uint8Array
   */
  asPng(): Uint8Array;
  /**
   * Get the PNG width
   */
  readonly width: number;
  /**
   * Get the PNG height
   */
  readonly height: number;
  /**
   * Get the RGBA pixels of the image
   */
  readonly pixels: Uint8Array;
}
export class Resvg {
  free(): void;
  constructor(svg: Uint8Array | string, options?: string | null, custom_font_buffers?: Array<any> | null);
  /**
   * Renders an SVG in Wasm
   */
  render(): RenderedImage;
  /**
   * Render the parsed tree at an exact pixel size and logical viewport.
   */
  renderViewport(x: number, y: number, width: number, height: number, pixel_width: number, pixel_height: number): RenderedImage;
  /**
   * Output usvg-simplified SVG string
   */
  toString(): string;
  /**
   * Calculate a maximum bounding box of all visible elements in this SVG.
   *
   * Note: path bounding box are approx values.
   */
  innerBBox(): BBox | undefined;
  /**
   * Calculate a maximum bounding box of all visible elements in this SVG.
   * This will first apply transform.
   * Similar to `SVGGraphicsElement.getBBox()` DOM API.
   */
  getBBox(): BBox | undefined;
  /**
   * Use a given `BBox` to crop the svg. Currently this method simply changes
   * the viewbox/size of the svg and do not move the elements for simplicity
   */
  cropByBBox(bbox: BBox): void;
  imagesToResolve(): Array<any>;
  resolveImage(href: string, buffer: Uint8Array): void;
  /**
   * Get the SVG width
   */
  readonly width: number;
  /**
   * Get the SVG height
   */
  readonly height: number;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_bbox_free: (a: number, b: number) => void;
  readonly __wbg_get_bbox_x: (a: number) => number;
  readonly __wbg_set_bbox_x: (a: number, b: number) => void;
  readonly __wbg_get_bbox_y: (a: number) => number;
  readonly __wbg_set_bbox_y: (a: number, b: number) => void;
  readonly __wbg_get_bbox_width: (a: number) => number;
  readonly __wbg_set_bbox_width: (a: number, b: number) => void;
  readonly __wbg_get_bbox_height: (a: number) => number;
  readonly __wbg_set_bbox_height: (a: number, b: number) => void;
  readonly __wbg_resvg_free: (a: number, b: number) => void;
  readonly __wbg_renderedimage_free: (a: number, b: number) => void;
  readonly renderedimage_width: (a: number) => number;
  readonly renderedimage_height: (a: number) => number;
  readonly renderedimage_asPng: (a: number) => [number, number, number];
  readonly renderedimage_pixels: (a: number) => any;
  readonly resvg_new: (a: any, b: number, c: number, d: number) => [number, number, number];
  readonly resvg_width: (a: number) => number;
  readonly resvg_height: (a: number) => number;
  readonly resvg_render: (a: number) => [number, number, number];
  readonly resvg_renderViewport: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
  readonly resvg_toString: (a: number) => [number, number];
  readonly resvg_innerBBox: (a: number) => number;
  readonly resvg_getBBox: (a: number) => number;
  readonly resvg_cropByBBox: (a: number, b: number) => void;
  readonly resvg_imagesToResolve: (a: number) => [number, number, number];
  readonly resvg_resolveImage: (a: number, b: number, c: number, d: any) => [number, number];
  readonly BrotliDecoderCreateInstance: (a: number, b: number, c: number) => number;
  readonly BrotliDecoderSetParameter: (a: number, b: number, c: number) => void;
  readonly BrotliDecoderDecompressPrealloc: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => void;
  readonly BrotliDecoderDecompressWithReturnInfo: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly BrotliDecoderDecompress: (a: number, b: number, c: number, d: number) => number;
  readonly BrotliDecoderDecompressStream: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
  readonly BrotliDecoderDecompressStreaming: (a: number, b: number, c: number, d: number, e: number) => number;
  readonly BrotliDecoderMallocU8: (a: number, b: number) => number;
  readonly BrotliDecoderFreeU8: (a: number, b: number, c: number) => void;
  readonly BrotliDecoderMallocUsize: (a: number, b: number) => number;
  readonly BrotliDecoderFreeUsize: (a: number, b: number, c: number) => void;
  readonly BrotliDecoderDestroyInstance: (a: number) => void;
  readonly BrotliDecoderHasMoreOutput: (a: number) => number;
  readonly BrotliDecoderTakeOutput: (a: number, b: number) => number;
  readonly BrotliDecoderIsUsed: (a: number) => number;
  readonly BrotliDecoderIsFinished: (a: number) => number;
  readonly BrotliDecoderGetErrorCode: (a: number) => number;
  readonly BrotliDecoderGetErrorString: (a: number) => number;
  readonly BrotliDecoderErrorString: (a: number) => number;
  readonly BrotliDecoderVersion: () => number;
  readonly __wbindgen_exn_store: (a: number) => void;
  readonly __externref_table_alloc: () => number;
  readonly __wbindgen_export_2: WebAssembly.Table;
  readonly __wbindgen_malloc: (a: number, b: number) => number;
  readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
  readonly __externref_table_dealloc: (a: number) => void;
  readonly __wbindgen_free: (a: number, b: number, c: number) => void;
  readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;
/**
* Instantiates the given `module`, which can either be bytes or
* a precompiled `WebAssembly.Module`.
*
* @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
*
* @returns {InitOutput}
*/
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
* If `module_or_path` is {RequestInfo} or {URL}, makes a request and
* for everything else, calls `WebAssembly.instantiate` directly.
*
* @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
*
* @returns {Promise<InitOutput>}
*/
export default function __wbg_init (module_or_path: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
