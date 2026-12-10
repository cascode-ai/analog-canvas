import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  calendarOf,
  classify,
  generate,
  parseJsonc,
  renderConfig,
} from "./regional-runtime.mjs";
import { createRegionalRelease, renderModules } from "./regional-release.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = async (path) =>
  parseJsonc(await readFile(join(root, path), "utf8"));

describe("regional runtime declaration", () => {
  it("can exclude the overseas verification store without creating a local copy", async () => {
    const wrangler = await read("wrangler.jsonc");
    const region = await read("containers/canvas-cn/formal/region.jsonc");
    wrangler.r2_buckets.push({
      binding: "OVERSEAS_PROOF",
      bucket_name: "proof",
    });
    region.excluded["r2_buckets.OVERSEAS_PROOF"] =
      "CI proof is read only from the fixed overseas origin.";
    expect(classify(wrangler, region)).toEqual([]);
    expect(renderConfig(wrangler, region)).not.toContain(
      'name = "OVERSEAS_PROOF"',
    );
  });
  it("keeps the committed China configuration generated from wrangler.jsonc", async () => {
    for (const [path, text] of Object.entries(await generate()))
      expect(await readFile(join(root, path), "utf8"), path).toBe(text);
  });

  it("refuses Production configuration the region neither carries nor excludes", async () => {
    const wrangler = await read("wrangler.jsonc");
    const region = await read("containers/canvas-cn/formal/region.jsonc");
    expect(classify(wrangler, region)).toEqual([]);
    const grown = structuredClone(wrangler);
    grown.d1_databases = [{ binding: "DB" }];
    grown.services.push({ binding: "SEARCH", service: "search" });
    grown.durable_objects.bindings.push({
      name: "BOARDS",
      class_name: "BoardDO",
    });
    grown.r2_buckets.push({ binding: "FIGURES", bucket_name: "figures" });
    grown.triggers.crons.push("17 3 * * *");
    expect(classify(grown, region)).toEqual([
      "wrangler.jsonc d1_databases is not carried or excluded",
      "service SEARCH is not carried or excluded",
      "Durable Object BOARDS has no namespace",
      "R2 bucket FIGURES has no regional storage",
      "Unsupported cron for the regional timer: 17 3 * * *",
    ]);
    const careless = structuredClone(region);
    careless.excluded.routes = "no";
    careless.text.AGENT_MCP_DOWNLOAD_ORIGIN = "https://override.test";
    expect(classify(wrangler, careless)).toEqual([
      "excluded routes needs a reason",
      "AGENT_MCP_DOWNLOAD_ORIGIN shadows a Production variable; declare it there",
    ]);
  });

  it("carries Production variables and host-local switches without retired simulator operators", async () => {
    const wrangler = await read("wrangler.jsonc");
    const region = await read("containers/canvas-cn/formal/region.jsonc");
    const config = renderConfig(wrangler, region);
    expect(config).not.toContain("SIMULATION_UPSTREAM_URL");
    expect(config).not.toContain("SG13G2_UPSTREAM_URL");
    expect(config).not.toContain("NGSPICE_OPERATOR");
    expect(config).not.toContain("VACASK_UPSTREAM_URL");
    expect(config).not.toContain("VACASK_PROFILE_ID");
    expect(config).not.toContain("VACASK_OPERATOR");
    expect(config).toContain(
      '(name = "PROJECT_WRITES_ENABLED", text = embed "/project-writes-enabled")',
    );
    expect(config).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b(?!:)/);
  });

  it("turns minute crons into systemd calendars", () => {
    expect(calendarOf("*/5 * * * *")).toBe("*-*-* *:00/5:00");
    expect(() => calendarOf("*/7 * * * *")).toThrow();
  });
});

describe("the regional Worker's modules", () => {
  it("lists the bundle's entry, WebAssembly and data under their import names", () => {
    expect(renderModules(["index.js", "ab-x.wasm", "cd-face.ttf"])).toContain(
      [
        '  (name = "index.js", esModule = embed "index.js"),',
        '  (name = "ab-x.wasm", wasm = embed "ab-x.wasm"),',
        '  (name = "cd-face.ttf", data = embed "cd-face.ttf")',
      ].join("\n"),
    );
  });
});

it("ships the state version and its manifest digest", async () => {
  const directory = await mkdtemp(join(tmpdir(), "canvas-release-"));
  try {
    const dist = join(directory, "dist");
    await mkdir(join(dist, "assets"), { recursive: true });
    const commit = "a".repeat(40);
    const skipBuild = async () => {};
    await createRegionalRelease(dist, commit, directory, {
      bundle: skipBuild,
      bundleWorker: skipBuild,
      storage: skipBuild,
      mcp: skipBuild,
    });
    const name = "state-version.json";
    const release = join(dist, "regional-release", commit);
    const source = await readFile(
      join(root, "containers/canvas-cn/formal", name),
    );
    const published = await readFile(join(release, name));
    const manifest = JSON.parse(
      await readFile(join(release, "release.json"), "utf8"),
    );
    expect(published).toEqual(source);
    expect(manifest.files[name]).toBe(
      createHash("sha256").update(source).digest("hex"),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
