import subsetWasmUrl from "harfbuzzjs/dist/harfbuzz-subset.wasm?url";

let wasm: Promise<ArrayBuffer> | undefined;

/** Share the on-demand HarfBuzz module across browser SVG and PDF exports. */
export function readBrowserSubsetWasm(): Promise<ArrayBuffer> {
  if (!wasm) {
    wasm = (async () => {
      const response = await fetch(subsetWasmUrl);
      if (!response.ok)
        throw new Error(`HarfBuzz unavailable (HTTP ${response.status})`);
      return response.arrayBuffer();
    })();
    void wasm.catch(() => (wasm = undefined));
  }
  return wasm;
}
