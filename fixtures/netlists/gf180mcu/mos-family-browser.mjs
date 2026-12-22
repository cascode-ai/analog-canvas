import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";

const [url, releaseCommit, replayFile, outputFile] = process.argv.slice(2);
if (!url || !releaseCommit || !replayFile || !outputFile) {
  throw Error(
    "Usage: node mos-family-browser.mjs <origin> <release SHA or local> <replays.json> <output.json>",
  );
}
const origin = new URL(url).origin;
const replays = JSON.parse(readFileSync(replayFile, "utf8"));
assert.deepEqual(
  replays.map((row) => row.corner),
  ["typical", "ff", "ss", "fs", "sf"],
);

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const normalized = (raw) => raw.replace(/\r/g, "").replace(/^Date:.*$/gm, "");
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ serviceWorkers: "block" });
  await page.route("**/*", (route) => {
    const req = route.request();
    return req.url().startsWith(origin + "/") && req.method() === "GET"
      ? route.continue()
      : route.abort();
  });
  const scratch = origin + "/__gf180_mos_acceptance";
  await page.route(scratch, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>GF180 MOS scratch acceptance</title>",
    }),
  );
  await page.goto(scratch);

  async function readText(asset) {
    return page.evaluate(async (path) => {
      const resp = await fetch(path, { cache: "no-store" });
      if (!resp.ok) throw Error(path + " returned " + resp.status);
      return resp.text();
    }, asset);
  }

  let manifest;
  if (releaseCommit !== "local") {
    const pointer = JSON.parse(
      await readText("/regional-release/current.json"),
    );
    assert.equal(pointer.commit, releaseCommit);
    const manifestText = await readText(pointer.manifest);
    assert.equal(digest(manifestText), pointer.sha256);
    manifest = JSON.parse(manifestText);
    assert.equal(manifest.commit, releaseCommit);
  }

  const editor = await readText("/editor");
  const pending = [...editor.matchAll(/\/assets\/[^"'\s]+\.js/g)].map(
    ([asset]) => asset,
  );
  const visited = new Set();
  let workerPath;
  while (pending.length && visited.size < 200) {
    const asset = pending.shift();
    if (visited.has(asset)) continue;
    visited.add(asset);
    const source = await readText(asset);
    const worker = source.match(/ngspice\.worker-[\w-]+\.js/)?.[0];
    if (worker) {
      workerPath = "/assets/" + worker;
      break;
    }
    for (const match of source.matchAll(
      /["'](?:\.\/|\/?assets\/)([\w.-]+\.js)["']/g,
    )) {
      const path = "/assets/" + match[1];
      if (visited.has(path)) continue;
      if (path.includes("ngspice-executor")) pending.unshift(path);
      else pending.push(path);
    }
  }
  assert.ok(workerPath, "No browser ngspice Worker in the delivered Editor");
  const workerDigest = digest(await readText(workerPath));
  if (manifest)
    assert.equal(workerDigest, manifest.files["assets" + workerPath]);
  await page.evaluate((asset) => {
    window.mosWorker = new Worker(asset, { type: "module" });
  }, workerPath);

  const results = [];
  for (const replay of replays) {
    assert.ok(
      replay.rawfile && replay.environment && replay.request,
      "Incomplete local replay",
    );
    const actual = await page.evaluate(
      (request) =>
        new Promise((resolve, reject) => {
          const worker = window.mosWorker;
          let environment;
          const timeout = setTimeout(
            () => reject(Error("Browser ngspice timed out")),
            50000,
          );
          worker.onerror = (event) => {
            clearTimeout(timeout);
            reject(Error(event.message));
          };
          worker.onmessage = ({ data }) => {
            if (data.kind === "started") {
              environment = data.environment;
              return;
            }
            clearTimeout(timeout);
            if (data.kind === "finished")
              resolve({ environment, output: data.output });
            else reject(Error(data.message));
          };
          worker.postMessage(request);
        }),
      replay.request,
    );
    assert.deepEqual(actual.environment, replay.environment);
    assert.equal(actual.output.exitCode, 0, actual.output.stderr);
    assert.equal(
      normalized(actual.output.rawfile),
      normalized(replay.rawfile),
      "Raw observations differ in released corner " + replay.corner,
    );
    results.push({
      corner: replay.corner,
      environment: actual.environment,
      inputSha256: digest(JSON.stringify(replay.request)),
      normalizedRawfileSha256: digest(normalized(actual.output.rawfile)),
    });
  }
  if (manifest) {
    const pointer = JSON.parse(
      await readText("/regional-release/current.json"),
    );
    assert.equal(pointer.commit, releaseCommit);
  }
  writeFileSync(
    outputFile,
    JSON.stringify(
      {
        origin,
        releaseCommit,
        workerPath,
        workerDigest,
        referenceReplaySha256: digest(readFileSync(replayFile)),
        results,
      },
      null,
      2,
    ) + "\n",
  );
} finally {
  await browser.close();
}
