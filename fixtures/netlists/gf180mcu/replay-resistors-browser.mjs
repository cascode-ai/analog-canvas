import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";

const { values } = parseArgs({
  options: {
    origin: { type: "string" },
    evidence: { type: "string" },
    output: { type: "string" },
  },
});
assert(
  values.origin && values.evidence && values.output,
  "Usage: node replay-resistors-browser.mjs --origin <origin> --evidence <browser.json> --output <replay.json>",
);
const origin = new URL(values.origin).origin;
const evidence = JSON.parse(readFileSync(values.evidence, "utf8"));
assert.equal(evidence.runs.length, 11, "Incomplete browser evidence");
assert.equal(
  evidence.runs.flatMap(({ rows }) => rows).length,
  440,
  "Incomplete case census",
);
assert(
  evidence.runs.every(({ rows }) => rows.every(({ pass }) => pass)),
  "Browser comparison failed",
);

const sha256 = (input) => createHash("sha256").update(input).digest("hex");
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
  await page.route(origin + "/gf180-resistor-acceptance", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>GF180 resistor and eFuse acceptance</title>",
    }),
  );
  await page.goto(origin + "/gf180-resistor-acceptance");
  const assets = await page.evaluate(async () => {
    async function source(path) {
      const response = await fetch(path);
      if (!response.ok) throw Error(`${path}: ${response.status}`);
      return response.text();
    }
    const editor = await source("/editor");
    const queue = [...editor.matchAll(/\/assets\/[^"'\s]+\.js/gu)].map(
      ([path]) => path,
    );
    const visited = new Set();
    while (queue.length && visited.size < 150) {
      const path = queue.shift();
      if (visited.has(path)) continue;
      visited.add(path);
      const script = await source(path);
      const worker = script.match(/ngspice\.worker-[\w-]+\.js/u)?.[0];
      if (worker) return { worker: "/assets/" + worker, editor };
      for (const [, child] of script.matchAll(
        /["'](?:\.\/|\/?assets\/)([\w.-]+\.js)["']/gu,
      ))
        if (child.includes("ngspice")) queue.unshift("/assets/" + child);
        else queue.push("/assets/" + child);
    }
    throw Error("The served editor did not expose its built-in ngspice Worker");
  });
  const replay = [];
  for (const {
    corner,
    condition,
    environment,
    request,
    rawfileSha256,
    rows,
  } of evidence.runs) {
    const result = await page.evaluate(
      ({ worker, request }) =>
        new Promise((resolve, reject) => {
          const engine = new Worker(worker, { type: "module" });
          let environment;
          const timer = setTimeout(() => {
            engine.terminate();
            reject(Error("Served browser Worker timed out"));
          }, 50000);
          engine.onerror = (event) => {
            clearTimeout(timer);
            engine.terminate();
            reject(Error(event.message));
          };
          engine.onmessage = ({ data }) => {
            if (data.kind === "started") {
              environment = data.environment;
              return;
            }
            clearTimeout(timer);
            engine.terminate();
            if (data.kind === "finished")
              resolve({ environment, output: data.output });
            else reject(Error(data.message));
          };
          engine.postMessage(request);
        }),
      { worker: assets.worker, request },
    );
    assert.equal(result.output.exitCode, 0, result.output.stderr);
    assert.deepEqual(result.environment, environment);
    const observed = sha256(
      result.output.rawfile.replace(/^Date:.+$/gmu, "").replace(/\r/gu, ""),
    );
    assert.equal(
      observed,
      rawfileSha256,
      `${corner}/${condition.id} numerical rawfile differs`,
    );
    replay.push({
      corner,
      condition: condition.id,
      rawfileSha256: observed,
      rows: rows.length,
    });
  }
  const masters = Object.groupBy(
    evidence.runs.flatMap(({ corner, condition, rows }) =>
      rows.map(({ master, variant, pass }) => ({
        master,
        corner,
        condition: condition.id,
        variant,
        pass,
      })),
    ),
    ({ master }) => master,
  );
  writeFileSync(
    values.output,
    JSON.stringify(
      {
        origin,
        editorSha256: sha256(assets.editor),
        worker: assets.worker,
        numericalEvidenceSha256: sha256(readFileSync(values.evidence)),
        replay,
        masters,
      },
      null,
      2,
    ) + "\n",
  );
} finally {
  await browser.close();
}
