/**
 * The in-browser simulator's thread (ngspice-worker-host.ts does the work).
 * The bytes are the editor build's own content-hashed assets, fetched on the
 * first run and kept by the browser's cache. A run cannot be interrupted from
 * inside; the page stops one by terminating this Worker.
 */
import createNgspice from "./vendor/ngspice.mjs";
import {
  browserProcessFor,
  installedBrowserProfiles,
} from "./browser-ngspice-environment";
import { bytes, files, registerNgspiceWorker } from "./ngspice-worker-assets";
import wasmUrl from "./vendor/ngspice.wasm?url";
import spinit from "./vendor/spinit?raw";
import startup from "../../../../../../containers/ngspice/hosted.spiceinit?raw";
import { ngspiceWorkerHost } from "./ngspice-worker-host";

import { modelUrls } from "./models.generated";
const cellUrls = import.meta.glob<string>(
  "../../../../../../packages/devices/src/processes/installed/cells/*/*.spice",
  { query: "?url&no-inline", import: "default", eager: true },
);

const hosts = new Map<string, ReturnType<typeof ngspiceWorkerHost>>();
registerNgspiceWorker(async (request, reply) => {
  const { id, profileId } = request;
  let handle = hosts.get(profileId);
  if (!handle) {
    const profile = installedBrowserProfiles.find((p) => p.id === profileId);
    if (!profile || browserProcessFor(profileId).engine !== "builtin") {
      reply({
        id,
        kind: "not-ready",
        message: "Unknown built-in Profile " + profileId,
      });
      return;
    }
    const { directory, id: processId } = browserProcessFor(profileId);
    const urls = Object.fromEntries(
      Object.entries(modelUrls).filter(([path]) =>
        path.includes("/installed/models/" + directory + "/"),
      ),
    );
    const cellFiles = Object.fromEntries(
      Object.entries(cellUrls).filter(
        ([path]) =>
          path.includes("/installed/cells/" + processId + "/") &&
          profile.cellLibraries.some((lib) =>
            lib.library.runtimePath.endsWith(path.slice(path.lastIndexOf("/"))),
          ),
      ),
    );
    handle = ngspiceWorkerHost(profile, createNgspice, {
      load: async () => {
        const [wasm, models, cells] = await Promise.all([
          bytes(wasmUrl),
          files(urls),
          files(cellFiles),
        ]);
        return { wasm, models, cells, spinit, startup };
      },
    });
    hosts.set(profileId, handle);
  }
  await handle(request, reply);
});
