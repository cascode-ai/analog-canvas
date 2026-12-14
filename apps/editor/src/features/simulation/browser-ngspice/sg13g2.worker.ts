/** Fetch the SG13G2 toolchain and model assets on the first SG13G2 run. */
import { BROWSER_SG13G2_PROFILE } from "./browser-ngspice-environment";
import { bytes, files, registerNgspiceWorker } from "./ngspice-worker-assets";
import { ngspiceWorkerHost } from "./ngspice-worker-host";
import createNgspice from "./vendor/sg13g2/ngspice.mjs";
import wasmUrl from "./vendor/sg13g2/ngspice.wasm?url";
import spinit from "./vendor/spinit?raw";
import { sg13g2OsdiUrls } from "./sg13g2-osdi-assets";
import startup from "../../../../../../packages/devices/src/processes/installed/models/sg13g2/sg13g2.spiceinit?raw";
import cellsUrl from "../../../../../../packages/devices/src/processes/installed/cells/sg13g2/sg13g2_stdcell.spice?url";

const modelUrls = import.meta.glob<string>(
  [
    "../../../../../../packages/devices/src/processes/installed/models/sg13g2/sg13g2.lib.spice",
    "../../../../../../packages/devices/src/processes/installed/models/sg13g2/models/*.lib",
  ],
  { query: "?url", import: "default", eager: true },
);

registerNgspiceWorker(
  ngspiceWorkerHost(BROWSER_SG13G2_PROFILE, createNgspice, {
    load: async () => {
      const [wasm, models, cells] = await Promise.all([
        bytes(wasmUrl),
        files({ ...modelUrls, ...sg13g2OsdiUrls }, (path) =>
          path.slice(
            path.indexOf("/installed/models/sg13g2/") +
              "/installed/models/sg13g2/".length,
          ),
        ),
        files({ "sg13g2_stdcell.spice": cellsUrl }),
      ]);
      return { wasm, models, cells, spinit, startup };
    },
  }),
);
