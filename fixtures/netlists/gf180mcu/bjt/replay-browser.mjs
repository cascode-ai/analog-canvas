import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";

const [site, observedPath, releaseSha, outputPath] = process.argv.slice(2);
assert.ok(
  site &&
    observedPath &&
    /^[a-f0-9]{40}$/u.test(releaseSha ?? "") &&
    outputPath,
  "Usage: node fixtures/netlists/gf180mcu/bjt/replay-browser.mjs <editor-origin> <observed.json> <deployment-sha> <output.json>",
);
const origin = new URL(site).origin;
const observedText = await readFile(observedPath, "utf8");
const evidenceSha256 = createHash("sha256").update(observedText).digest("hex");
const observed = JSON.parse(observedText);
assert.equal(observed.runs.length, 12);
assert.equal(
  new Set(observed.runs.map(({ corner, mode }) => `${corner}/${mode}`)).size,
  12,
);
assert.equal(new Set(observed.rows.map(({ master }) => master)).size, 10);
assert.equal(observed.rows.length, 1704);
assert.ok(observed.rows.every(({ passed }) => passed));

async function servedWorker(page) {
  const editor = await page.evaluate(async () => {
    const response = await fetch("/editor", { cache: "no-store" });
    if (!response.ok) throw Error(`Editor returned ${response.status}`);
    return response.text();
  });
  const queue = [...editor.matchAll(/\/assets\/[^"'\s]+\.js/gu)].map(
    ([path]) => path,
  );
  const visited = new Set();
  while (queue.length && visited.size < 200) {
    const path = queue.shift();
    if (visited.has(path)) continue;
    visited.add(path);
    const source = await page.evaluate(async (asset) => {
      const response = await fetch(asset);
      if (!response.ok)
        throw Error(`Asset returned ${response.status}: ${asset}`);
      return response.text();
    }, path);
    const worker = source.match(
      /(?:^|[^\w-])(ngspice\.worker-[\w-]+\.js)/u,
    )?.[1];
    if (worker) return `/assets/${worker}`;
    for (const [, name] of source.matchAll(
      /["'](?:\.\/|\/?assets\/)([\w.-]+\.js)["']/gu,
    )) {
      if (name.includes("ngspice-executor")) queue.unshift(`/assets/${name}`);
      else queue.push(`/assets/${name}`);
    }
  }
  throw Error(
    "Could not identify the browser ngspice Worker served by the editor",
  );
}

const canonical = (value) =>
  value.replaceAll("\r", "").replace(/^Date:.*$/gmu, "");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ serviceWorkers: "block" });
  await page.route("**/*", (route) => {
    const request = route.request();
    return new URL(request.url()).origin === origin &&
      request.method() === "GET"
      ? route.continue()
      : route.abort();
  });
  await page.route(`${origin}/__gf180_bipolar_scratch__`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>GF180 bipolar scratch replay</title>",
    }),
  );
  await page.goto(`${origin}/__gf180_bipolar_scratch__`);
  const worker = await servedWorker(page);
  const replays = [];
  for (const run of observed.runs) {
    const live = await page.evaluate(
      ({ worker, request }) =>
        new Promise((resolve, reject) => {
          const simulation = new Worker(worker, { type: "module" });
          let environment;
          const finish = (value, error) => {
            clearTimeout(timer);
            simulation.terminate();
            if (error) reject(error);
            else resolve(value);
          };
          const timer = setTimeout(
            () => finish(undefined, Error("Worker timed out")),
            90000,
          );
          simulation.onerror = (event) =>
            finish(undefined, Error(event.message));
          simulation.onmessage = ({ data }) => {
            if (data.id !== request.id) return;
            if (data.kind === "started") environment = data.environment;
            else if (data.kind === "finished")
              finish({ environment, output: data.output });
            else finish(undefined, Error(data.message));
          };
          simulation.postMessage(request);
        }),
      { worker, request: run.request },
    );
    assert.equal(live.output.exitCode, 0, live.output.stderr);
    assert.deepEqual(live.environment, run.environment);
    assert.equal(
      canonical(live.output.rawfile),
      canonical(run.rawfile),
      `${run.corner}/${run.mode}`,
    );
    replays.push({
      corner: run.corner,
      mode: run.mode,
      workerDeckSha256: run.workerDeckSha256,
      nativeDeckSha256: run.nativeDeckSha256,
      rawfileSha256: createHash("sha256")
        .update(canonical(live.output.rawfile))
        .digest("hex"),
      environment: live.environment,
    });
  }
  const models = Object.fromEntries(
    [...new Set(observed.rows.map(({ master }) => master))].map((master) => {
      const rows = observed.rows.filter((row) => row.master === master);
      return [
        master,
        {
          corners: [...new Set(rows.map(({ corner }) => corner))],
          observables: rows.length,
          maximumFractionOfTolerance: Math.max(
            ...rows.map(({ error, limit }) => error / limit),
          ),
          verdict: "pass",
        },
      ];
    }),
  );
  await writeFile(
    outputPath,
    JSON.stringify(
      { origin, releaseSha, worker, evidenceSha256, models, replays },
      null,
      2,
    ) + "\n",
  );
  process.stdout.write(
    `Verified ${observed.rows.length} bipolar measurements across ${replays.length} Worker runs\n`,
  );
} finally {
  await browser.close();
}
