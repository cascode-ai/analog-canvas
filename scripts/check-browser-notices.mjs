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
  "ngspice-COPYING.txt":
    "53e838832e7c00598bb86602a99f9644ba2060e19be209b52e60adb2c8eb6f77",
};
for (const [name, expected] of Object.entries(noticeDigests)) {
  assert.equal(digest(bytes(dist, "third-party", name)), expected, name);
}
assert.match(
  bytes(dist, "index.html").toString(),
  /third-party\/processes.txt/,
);
const profile = JSON.parse(
  bytes(
    root,
    "packages/devices/src/processes/installed/profiles/hosted-sky130-profile.json",
  ),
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
// A shared Worker may name every built-in model URL, but must never embed
// an unrelated process's model bytes in its own JavaScript payload.
const installed = resolve(root, "packages/devices/src/processes/installed");
const notices = bytes(dist, "third-party", "processes.txt");
for (const { id, sha256 } of JSON.parse(bytes(installed, "releases.json"))) {
  assert(notices.includes(sha256), id);
  for (const name of readdirSync(resolve(installed, "licenses", id)))
    assert(
      notices.includes(bytes(installed, "licenses", id, name)),
      id + "/" + name,
    );
  const pkg = JSON.parse(bytes(installed, "devices", id, "manifest.json"));
  if (pkg.engine !== "builtin") continue;
  const folder = resolve(installed, "models", pkg.directory);
  for (const name of readdirSync(folder).filter((name) =>
    name.endsWith(".spice"),
  )) {
    const data = bytes(folder, name);
    assert(
      shipped.has(digest(data)),
      "Expected external model URL for " + name,
    );
    assert(!worker.includes(data.toString("base64")), "Inlined model " + name);
  }
}
const models = resolve(
  root,
  "packages/devices/src/processes/installed/models/sky130-continuous",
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
  bytes(
    root,
    "packages/devices/src/processes/installed/profiles/sg13g2/profile.json",
  ).toString(),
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
