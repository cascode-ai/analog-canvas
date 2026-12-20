import wasm from "../packages/exporters/vendor/resvg-wasm/resvg_bg.wasm";
import regular from "../packages/exporters/fonts/ICMSchematic-Regular.ttf";
import bold from "../packages/exporters/fonts/ICMSchematic-Bold.ttf";
import cjk from "../packages/exporters/fonts/cjk/ICMCJK-A.ttf";

export { wasm };
// Wrangler's Data binding supplies bytes where the editor imports a URL.
export const fonts = [regular, bold, cjk].map(
  (file) => new Uint8Array(file as unknown as ArrayBuffer),
);
