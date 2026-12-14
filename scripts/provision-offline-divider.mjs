import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readProcessLock, fetchArchive } from "./pdk-sync.mjs";
import { decodeProcessArchive } from "./lib/pdk-archive.mjs";

// Provision only the released stand-alone divider's pinned SKY130 assets.
// The disconnected check also verifies the Profile and full model digest.
const root = process.argv[2];
if (!root) throw Error("Expected an empty runtime model directory");
const pin = (await readProcessLock()).find(({ id }) => id === "sky130");
if (!pin) throw Error("Standalone divider requires SKY130");
const assets = decodeProcessArchive(await fetchArchive(pin.url), pin);
await mkdir(join(root, "models"));
await writeFile(
  join(root, "../third-party/SKY130-NOTICE.txt"),
  assets.get("licenses/SKY130-NOTICE.txt"),
  { flag: "wx" },
);
for (const [name, bytes] of assets) {
  if (/^models\/[^/]+\.spice$/u.test(name))
    await writeFile(join(root, name), bytes, { flag: "wx" });
}
await writeFile(
  join(root, "hosted-sky130-profile.json"),
  assets.get("profile.json"),
  { flag: "wx" },
);
