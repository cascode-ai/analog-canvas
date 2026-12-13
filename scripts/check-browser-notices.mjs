import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = resolve(process.argv[2]);
const bytes = (...parts) => readFileSync(resolve(...parts));
const digest = (data) => createHash("sha256").update(data).digest("hex");
const noticeDigests = {
  "ngspice-46.tar.gz":
    "a0d1699af1940b06649276dcd6ff5a566c8c0cad01b2f7b5e99dedbb4d64c19b",
  "ngspice-osdi.tar.gz":
    "14ad11308f1d1d8b6865c4f03290d0127abf81b0331115e047a2aa03c537b024",
  "Apache-2.0.txt":
    "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
  "SKY130-NOTICE.txt":
    "a36d48310d4d96754ce01d5151028a028879d78d1a8755438aaa96a0a994b75c",
  "ngspice-COPYING.txt":
    "53e838832e7c00598bb86602a99f9644ba2060e19be209b52e60adb2c8eb6f77",
  "ihp-sg13g2-NOTICE.txt":
    "c8467d4532f36283f6f28ccd58a381a879890853da760320ac638729b271970f",
};
for (const [name, expected] of Object.entries(noticeDigests)) {
  assert.equal(digest(bytes(dist, "third-party", name)), expected, name);
}
assert.match(
  bytes(dist, "index.html").toString(),
  /third-party\/SKY130-NOTICE.txt/,
);
const profile = JSON.parse(
  bytes(root, "containers/ngspice/hosted-sky130-profile.json"),
);
const assets = resolve(dist, "assets");
const files = readdirSync(assets);
const workers = files.filter(
  (name) => name.startsWith("ngspice.worker-") && name.endsWith(".js"),
);
assert.equal(workers.length, 1);
const worker = bytes(assets, workers[0]).toString();
const shipped = new Set(
  files
    .filter((name) => worker.includes(name) && /\.(spice|wasm)$/.test(name))
    .map((name) => digest(bytes(assets, name))),
);
for (const [, data] of worker.matchAll(
  /data:[^,"']*;base64,([a-zA-Z0-9+/=]+)/g,
))
  shipped.add(digest(Buffer.from(data, "base64")));
const models = resolve(
  root,
  "apps/editor/src/features/simulation/browser-ngspice/sky130-continuous",
);
const tree = createHash("sha256");
for (const name of readdirSync(models).sort()) {
  const data = bytes(models, name);
  assert(shipped.has(digest(data)), name);
  tree
    .update(JSON.stringify(name) + "\0" + data.length + "\0")
    .update(data)
    .update("\0");
}
assert.equal(tree.digest("hex"), profile.browser.models.contentSha256);
assert(shipped.has(profile.browser.simulator.binarySha256));
const sg13g2 = JSON.parse(
  bytes(root, "containers/ngspice/sg13g2/profile.json").toString(),
);
const sgWorkers = files.filter(
  (name) => name.startsWith("sg13g2.worker-") && name.endsWith(".js"),
);
assert.equal(sgWorkers.length, 1);
const sgWorker = bytes(assets, sgWorkers[0]).toString();
assert(
  files.some(
    (name) =>
      name.endsWith(".wasm") &&
      sgWorker.includes(name) &&
      digest(bytes(assets, name)) === sg13g2.browser.simulator.binarySha256,
  ),
  "SG13G2 simulator",
);
for (const library of profile.cellLibraries)
  assert(shipped.has(library.contentSha256), library.id);
