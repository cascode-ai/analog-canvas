import { readFile, readdir } from "node:fs/promises";
import type { ExecutionInput } from "@icm/simulation-service";
import {
  BROWSER_NGSPICE_PROFILE as profile,
  browserProcessFor,
  type BrowserNgspiceProfile,
  type BrowserNgspiceAssets,
} from "./browser-ngspice-environment";
import type { NgspiceWorker } from "./browser-ngspice-runner";
import { ngspiceWorkerHost } from "./ngspice-worker-host";
import createOsdiNgspice from "./vendor/sg13g2/ngspice.mjs";
import createNgspice from "./vendor/ngspice.mjs";

const here = new URL("./", import.meta.url);
export const repository = new URL("../../../../../../", import.meta.url);

const bytes = async (url: URL) => new Uint8Array(await readFile(url));
const spiceFiles = async (directory: URL) =>
  Promise.all(
    (await readdir(directory))
      .filter((name) => name.endsWith(".spice"))
      .map(async (name) => ({
        name,
        bytes: await bytes(new URL(name, directory)),
      })),
  );

/** The bytes the editor build serves, read from this checkout. */
export async function vendored(
  selected: BrowserNgspiceProfile = profile,
): Promise<Omit<BrowserNgspiceAssets, "version">> {
  return {
    wasm: await bytes(new URL("vendor/ngspice.wasm", here)),
    models: await spiceFiles(
      new URL(browserProcessFor(selected.id).directory + "/", here),
    ),
    cells: (
      await spiceFiles(new URL("containers/ngspice/cells/", repository))
    ).filter(({ name }) =>
      selected.cellLibraries.some((lib) =>
        lib.library.runtimePath.endsWith("/" + name),
      ),
    ),
    startup: await readFile(
      new URL("containers/ngspice/hosted.spiceinit", repository),
      "utf8",
    ),
  };
}

async function vendoredSg13g2(): Promise<
  Omit<BrowserNgspiceAssets, "version">
> {
  const directory = new URL("sg13g2/", here);
  const modelPaths = (await readdir(directory, { recursive: true }))
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) =>
      /^(?:models\/.+\.lib|osdi\/.+\.osdi|sg13g2\.lib\.spice)$/u.test(name),
    );
  const cell = "sg13g2_stdcell.spice";
  return {
    wasm: await bytes(new URL("vendor/sg13g2/ngspice.wasm", here)),
    models: await Promise.all(
      modelPaths.map(async (name) => ({
        name,
        bytes: await bytes(new URL(name, directory)),
      })),
    ),
    cells: [{ name: cell, bytes: await bytes(new URL(cell, directory)) }],
    startup: await readFile(new URL("sg13g2.spiceinit", directory), "utf8"),
  };
}

/** The simulator's Worker, run in this process with the vendored bytes. */
export function inProcessWorker(
  selected: BrowserNgspiceProfile = profile,
): NgspiceWorker {
  const ihp = browserProcessFor(selected.id).engine === "osdi";
  const handle = ngspiceWorkerHost(
    selected,
    ihp ? createOsdiNgspice : createNgspice,
    {
      load: async () => ({
        ...(ihp ? await vendoredSg13g2() : await vendored(selected)),
        spinit: await readFile(new URL("vendor/spinit", here), "utf8"),
      }),
    },
  );
  const worker: NgspiceWorker = {
    onmessage: null,
    onerror: null,
    postMessage(message) {
      void handle(message, (reply) =>
        queueMicrotask(() => worker.onmessage?.({ data: reply } as never)),
      );
    },
    terminate() {},
  };
  return worker;
}

export const rawInput = (deck: string): ExecutionInput => ({
  mode: "raw",
  netlist: "",
  testbench: deck,
  files: [{ path: "run.cir", text: deck }],
  dependencies: [],
  entryPath: "run.cir",
  inputRevision: "browser-ngspice-test",
  environment: { profileId: profile.id },
  collection: { rawfile: "out.raw" },
});
