import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const [baseUrl, evidencePath, resultPath] = process.argv.slice(2);
assert.ok(
  baseUrl && evidencePath && resultPath,
  "Usage: node fixtures/netlists/gf180mcu/replay-diode-browser.mjs BASE_URL OBSERVATIONS REPORT",
);
const origin = new URL(baseUrl).origin;
const conditions = JSON.parse(
  await readFile(new URL("diode-conditions.json", import.meta.url)),
);
const files = (await readdir(evidencePath)).filter((file) =>
  file.endsWith(".json"),
);
assert.equal(
  files.length,
  conditions.masters.length * conditions.corners.length,
);
const scratchPath = "/__gf180_diode_acceptance";
const browser = await chromium.launch();

try {
  const page = await browser.newPage({ serviceWorkers: "block" });
  await page.context().routeWebSocket("**/*", (socket) => socket.close());
  await page.route("**/*", (route) => {
    const request = route.request();
    return request.method() === "GET" &&
      new URL(request.url()).origin === origin
      ? route.continue()
      : route.abort();
  });
  await page.route(origin + scratchPath, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Diode acceptance</title>",
    }),
  );
  await page.goto(origin + scratchPath);
  const asset = await page.evaluate(async () => {
    const entry = await fetch("/editor", { cache: "no-store" });
    if (!entry.ok) throw Error("Editor " + entry.status);
    const html = await entry.text();
    const pending = [...html.matchAll(/\/assets\/[^"'\s]+\.js/g)].map(
      ([url]) => url,
    );
    const visited = new Set();
    while (pending.length && visited.size < 150) {
      const url = pending.shift();
      if (visited.has(url)) continue;
      visited.add(url);
      const response = await fetch(url);
      if (!response.ok) continue;
      const module = await response.text();
      const worker = module.match(/ngspice\.worker-[\w-]+\.js/)?.[0];
      if (worker) return "/assets/" + worker;
      for (const match of module.matchAll(
        /["'](?:\.\/|\/?assets\/)([\w.-]+\.js)["']/g,
      )) {
        const url = "/assets/" + match[1];
        if (visited.has(url)) continue;
        if (url.includes("ngspice-executor")) pending.unshift(url);
        else pending.push(url);
      }
    }
    throw Error("No browser ngspice Worker in the served editor");
  });

  const results = [];
  for (const master of conditions.masters) {
    for (const corner of conditions.corners) {
      const file = master + "-" + corner + ".json";
      const local = JSON.parse(
        await readFile(join(evidencePath, file), "utf8"),
      );
      assert.equal(
        local.rows.length,
        conditions.variants.length * (19 + 4),
        file,
      );
      assert.ok(
        local.rows.every(({ passed }) => passed),
        file + " has local failures",
      );
      const request = local.worker.started.request;
      assert.deepEqual(request, local.worker.finished.request);
      const live = await page.evaluate(
        ({ asset, request }) =>
          new Promise((resolve, reject) => {
            const worker = new Worker(asset, { type: "module" });
            function finish(handler, value) {
              clearTimeout(timeout);
              worker.terminate();
              handler(value);
            }
            const timeout = setTimeout(
              () => finish(reject, Error("Worker timeout")),
              50000,
            );
            let environment;
            worker.onerror = (error) => finish(reject, Error(error.message));
            worker.onmessage = ({ data }) => {
              if (data.id !== request.id) return;
              if (data.kind === "started") environment = data.environment;
              else if (data.kind === "finished")
                finish(resolve, { environment, output: data.output });
              else finish(reject, Error(data.message));
            };
            worker.postMessage(request);
          }),
        { asset, request },
      );
      assert.equal(live.output.exitCode, 0, live.output.stderr);
      assert.deepEqual(
        live.environment,
        local.worker.started.reply.environment,
      );
      const raw = (value) =>
        value.replace(/^Date:.*$/gm, "").replaceAll("\r", "");
      assert.equal(
        raw(live.output.rawfile),
        raw(local.worker.finished.reply.output.rawfile),
        file,
      );
      results.push({
        master,
        corner,
        measurementCount: local.rows.length,
        canvasDeckSha256: local.canvasDeckSha256,
      });
    }
  }
  await writeFile(
    resultPath,
    JSON.stringify({ origin, asset, results }, null, 2) + "\n",
  );
} finally {
  await browser.close();
}
