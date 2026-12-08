/**
 * The in-browser simulator's thread (ngspice-worker-host.ts does the work).
 * The bytes are the editor build's own content-hashed assets, fetched on the
 * first run and kept by the browser's cache. A run cannot be interrupted from
 * inside; the page stops one by terminating this Worker.
 */
import createNgspice from "./vendor/ngspice.mjs";
import { BROWSER_NGSPICE_PROFILE } from "./browser-ngspice-environment";
import { bytes, files, registerNgspiceWorker } from "./ngspice-worker-assets";
import wasmUrl from "./vendor/ngspice.wasm?url";
import spinit from "./vendor/spinit?raw";
import startup from "../../../../../../containers/ngspice/hosted.spiceinit?raw";
import { ngspiceWorkerHost } from "./ngspice-worker-host";

const modelUrls = import.meta.glob<string>("./sky130-continuous/*.spice", {
  query: "?url",
  import: "default",
  eager: true,
});
const cellUrls = import.meta.glob<string>(
  "../../../../../../containers/ngspice/cells/*.spice",
  { query: "?url", import: "default", eager: true },
);

registerNgspiceWorker(
  ngspiceWorkerHost(BROWSER_NGSPICE_PROFILE, createNgspice, {
    load: async () => {
      const [wasm, models, cells] = await Promise.all([
        bytes(wasmUrl),
        files(modelUrls),
        files(cellUrls),
      ]);
      return { wasm, models, cells, spinit, startup };
    },
  }),
);
