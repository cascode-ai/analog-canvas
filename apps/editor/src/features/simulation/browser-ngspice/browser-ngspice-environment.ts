/**
 * What the in-browser simulator is, measured from the bytes it loaded and
 * checked against the selected Profile's `browser` pin: the WebAssembly
 * binary, the model files (including any OSDI modules), the
 * standard-cell libraries and the startup file. Only a full match runs, and
 * runs report it as `browser-wasm`, `pinned` — never as the hosted image.
 */
import {
  createSimulationEnvironmentMetadata,
  type SimulationEnvironmentMetadata,
} from "@icm/spice-run";
import type { NgspiceProfile } from "@icm/simulation-service";
import { PROCESS_PACKAGES } from "@icm/model";
import { browserProfiles } from "./profiles.generated";
import type { NgspiceLibraryFile } from "./ngspice-batch";

export type BrowserNgspiceProfile = NgspiceProfile &
  Required<Pick<NgspiceProfile, "browser">>;

export const BROWSER_NGSPICE_PROFILE = browserProfiles.sky130;
export const BROWSER_SG13G2_PROFILE = browserProfiles.sg13g2;
export const installedBrowserProfiles: readonly BrowserNgspiceProfile[] =
  Object.values(browserProfiles);

export function browserProcessFor(profileId: string) {
  const pkg = PROCESS_PACKAGES.find((p) => p.profileId === profileId);
  if (!pkg) throw Error("Missing process for browser Profile " + profileId);
  return pkg;
}

type Bytes = Uint8Array<ArrayBuffer>;

export interface BrowserNgspiceAssets {
  wasm: Bytes;
  /** What `ngspice --version` printed, or null when it said nothing readable. */
  version: string | null;
  /** Each model asset, named by its path relative to the model root. */
  models: readonly { name: string; bytes: Bytes }[];
  /** Each Profile cell library's file, by file name. */
  cells: readonly { name: string; bytes: Bytes }[];
  startup: string;
}

export type BrowserNgspiceEnvironment =
  | {
      ok: true;
      environment: SimulationEnvironmentMetadata;
      /** Every Profile library file at its runtime path. */
      libraries: NgspiceLibraryFile[];
    }
  | { ok: false; message: string };

function hex(digest: ArrayBuffer): string {
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function sha256Bytes(bytes: Bytes): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

/**
 * Hash the JSON-quoted relative path, length and contents of each file in
 * path order, separated by NUL bytes. The flat SKY130 tree keeps its pin.
 */
async function modelTreeSha256(
  files: readonly { name: string; bytes: Bytes }[],
): Promise<string> {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const nul = new Uint8Array([0]);
  for (const file of [...files].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  ))
    parts.push(
      encoder.encode(JSON.stringify(file.name)),
      nul,
      encoder.encode(String(file.bytes.byteLength)),
      nul,
      file.bytes,
      nul,
    );
  const joined = new Uint8Array(
    parts.reduce((size, part) => size + part.byteLength, 0),
  );
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return sha256Bytes(joined);
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The version string the harness reads from `ngspice --version`. */
export function ngspiceVersion(output: string): string | null {
  const match = output.match(/\bngspice[-\s]+([0-9][A-Za-z0-9.+-]*)/iu);
  return match ? `ngspice-${match[1]}` : null;
}

export async function measureBrowserNgspice(
  assets: BrowserNgspiceAssets,
  profile: BrowserNgspiceProfile = BROWSER_NGSPICE_PROFILE,
): Promise<BrowserNgspiceEnvironment> {
  const pin = profile.browser;
  const absent = profile.models.requiredOsdi?.filter(
    (path) => !assets.models.some((file) => file.name === path),
  );
  if (absent?.length)
    return {
      ok: false,
      message: `Missing OSDI runtime modules for ${profile.id}: ${absent.join(", ")}`,
    };
  const [binarySha256, modelSha256, startupSha256, cellSha256] =
    await Promise.all([
      sha256Bytes(assets.wasm),
      modelTreeSha256(assets.models),
      sha256Bytes(new TextEncoder().encode(assets.startup)),
      Promise.all(
        profile.cellLibraries.map(async (library) => {
          const file = assets.cells.find(
            (cell) => cell.name === basename(library.library.runtimePath),
          );
          return file ? sha256Bytes(file.bytes) : "missing";
        }),
      ),
    ]);
  const mismatches = [
    ["simulator version", profile.simulator.version, assets.version],
    ["WebAssembly binary SHA-256", pin.simulator.binarySha256, binarySha256],
    ["model subtree SHA-256", pin.models.contentSha256, modelSha256],
    ["startup SHA-256", profile.startup.contentSha256, startupSha256],
    ...profile.cellLibraries.map((library, index) => [
      `cell library ${library.id} SHA-256`,
      library.contentSha256,
      cellSha256[index],
    ]),
  ].filter(([, expected, actual]) => expected !== actual);
  if (mismatches.length > 0)
    return {
      ok: false,
      message: `The in-browser simulator does not match Profile ${profile.id}: ${mismatches
        .map(
          ([label, expected, actual]) =>
            `${label} expected ${expected}, observed ${actual}`,
        )
        .join("; ")}`,
    };
  const pkg = browserProcessFor(profile.id);
  return {
    ok: true,
    environment: await createSimulationEnvironmentMetadata({
      executor: "browser-wasm",
      reproducibility: "pinned",
      profileId: profile.id,
      platform: pin.platform,
      simulator: {
        name: "ngspice",
        version: profile.simulator.version,
        binarySha256,
      },
      models: { id: profile.models.id, contentSha256: modelSha256 },
      processRelease: {
        id: pkg.id,
        version: pkg.packageVersion,
        revision: pkg.revision,
        sha256: pkg.packageSha256,
      },
      startupSha256,
    }),
    libraries: [
      ...assets.models.map((file) => ({
        path: `${pin.models.root}/${file.name}`,
        bytes: file.bytes,
      })),
      ...profile.cellLibraries.map((library) => ({
        path: library.library.runtimePath,
        bytes: assets.cells.find(
          (cell) => cell.name === basename(library.library.runtimePath),
        )!.bytes,
      })),
    ],
  };
}
