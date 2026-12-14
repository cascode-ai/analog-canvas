import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { referenceDigest } from "../packages/model/scripts/process-packages.mjs";
import { packProcess } from "./pdk-authoring.mjs";
import { createProcessTemplate } from "./lib/pdk-template.mjs";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { installProcessPackages } from "./pdk-sync.mjs";

const scratch = [];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const gzip = (value) => gzipSync(JSON.stringify(value));
const encoded = (value) => Buffer.from(value).toString("base64");

function archive(version, files = {}) {
  const manifest = {
    contractVersion: 1,
    id: "example",
    directory: "example",
    profile: "example/profile.json",
    engine: "builtin",
  };
  return gzip({
    format: 1,
    id: "example",
    version,
    files: {
      "manifest.json": encoded(JSON.stringify(manifest)),
      "profile.json": encoded("{}"),
      "devices.json": encoded('{"devices":[]}'),
      "interfaces.json": encoded("{}"),
      "models/example.lib.spice": encoded(version),
      "licenses/LICENSE": encoded("License fixture"),
      ...files,
    },
  });
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "canvas-pdk-"));
  scratch.push(root);
  const source = join(root, "example");
  await createProcessTemplate(source, "example");
  const release = async (version) => (await packProcess(source, version)).bytes;
  const destination = join(root, "installed");
  const cache = join(root, "cache");
  const lock = join(root, "pdk-lock.json");
  const pin = (version, bytes) =>
    writeFile(
      lock,
      JSON.stringify({
        format: 1,
        packages: [
          {
            id: "example",
            version,
            contractVersion: 1,
            url:
              "https://example.test/releases/example-v" + version + ".json.gz",
            sha256: digest(bytes),
          },
        ],
      }),
    );

  return {
    pin,
    release,
    destination,
    source,
    install: (download, cacheOnly = false) =>
      installProcessPackages({ lock, cache, destination, download, cacheOnly }),
    version: async () =>
      JSON.parse(await readFile(join(destination, "releases.json"), "utf8"))[0]
        .version,
    cache,
  };
}

afterEach(async () => {
  await Promise.all(
    scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

it("replays an earlier release from verified cache with the host unavailable", async () => {
  const local = await fixture();
  const first = await local.release("1.0.0");
  const second = await local.release("1.1.0");
  await local.pin("1.0.0", first);
  await local.install(async () => first);
  expect(await local.version()).toBe("1.0.0");
  await local.pin("1.1.0", second);
  await local.install(async () => second);
  expect(await local.version()).toBe("1.1.0");
  await local.pin("1.0.0", first);
  await local.install(() => {
    throw Error("network unexpectedly used");
  }, true);
  expect(await local.version()).toBe("1.0.0");
});

it("protects the current installation when a new release or cached input is invalid", async () => {
  const local = await fixture();
  const first = await local.release("1.0.0");
  const second = await local.release("1.1.0");
  await local.pin("1.0.0", first);
  await local.install(async () => first);
  await local.pin("1.1.0", second);
  await expect(local.install(async () => first)).rejects.toThrow(/SHA-256/i);
  expect(await local.version()).toBe("1.0.0");
  await expect(local.install(undefined, true)).rejects.toThrow(/cache/i);
  await mkdir(local.cache, { recursive: true });
  await writeFile(join(local.cache, digest(second) + ".json.gz"), first);
  await expect(local.install(undefined, true)).rejects.toThrow(/SHA-256/i);
  expect(await local.version()).toBe("1.0.0");
});

it("recovers a detached snapshot after cancellation even with a cold offline cache", async () => {
  const local = await fixture();
  const first = await local.release("1.0.0");
  await local.pin("1.0.0", first);
  await local.install(async () => first);
  await rename(
    local.destination,
    join(local.destination + ".lock", "previous"),
  );
  await local.pin("1.1.0", await local.release("1.1.0"));
  await expect(local.install(undefined, true)).rejects.toThrow(/cache/i);
  expect(await local.version()).toBe("1.0.0");
});

it("keeps the last verified release when a digest-matching update has stale electrical evidence", async () => {
  const local = await fixture();
  const first = await local.release("1.0.0");
  await local.pin("1.0.0", first);
  await local.install(async () => first);
  const next = JSON.parse(gunzipSync(await local.release("1.1.0")));
  next.files["models/example.lib.spice"] = encoded(
    "changed model without new evidence",
  );
  const stale = gzip(next);
  await local.pin("1.1.0", stale);
  await expect(local.install(async () => stale)).rejects.toThrow(
    /model bytes differ/i,
  );
  expect(await local.version()).toBe("1.0.0");
});

it("distinguishes a commented section header from a file include", async () => {
  const local = await fixture();
  const archive = JSON.parse(gunzipSync(await local.release("1.0.0")));
  const entry = "example.lib.spice";
  const data = Buffer.from(archive.files["models/" + entry], "base64")
    .toString()
    .replace(".lib nominal", ".lib nominal ; test adapter");
  archive.files["models/" + entry] = encoded(data);
  const model = digest(
    JSON.stringify(entry) + "\0" + Buffer.byteLength(data) + "\0" + data + "\0",
  );
  const manifest = JSON.parse(
    Buffer.from(archive.files["manifest.json"], "base64"),
  );
  const profile = JSON.parse(
    Buffer.from(archive.files["profile.json"], "base64"),
  );
  manifest.evidence.model =
    profile.models.contentSha256 =
    profile.browser.models.contentSha256 =
      model;
  manifest.evidence.references = referenceDigest(
    manifest,
    profile,
    join(local.source, "qualification"),
  );
  archive.files["manifest.json"] = encoded(JSON.stringify(manifest));
  archive.files["profile.json"] = encoded(JSON.stringify(profile));
  const candidate = gzip(archive);
  await local.pin("1.0.0", candidate);
  await local.install(async () => candidate);
  expect(await local.version()).toBe("1.0.0");
});

it("applies the contract default when all evidence is listed by the Profile", async () => {
  const local = await fixture();
  const archive = JSON.parse(gunzipSync(await local.release("1.0.0")));
  const manifest = JSON.parse(
    Buffer.from(archive.files["manifest.json"], "base64"),
  );
  const profile = JSON.parse(
    Buffer.from(archive.files["profile.json"], "base64"),
  );
  manifest.evidence.inputs = [];
  manifest.evidence.references = referenceDigest(
    manifest,
    profile,
    join(local.source, "qualification"),
  );
  delete manifest.evidence.inputs;
  archive.files["manifest.json"] = encoded(JSON.stringify(manifest));
  const candidate = gzip(archive);
  await local.pin("1.0.0", candidate);
  await local.install(async () => candidate);
  expect(await local.version()).toBe("1.0.0");
});

it("rejects a reference absent from its own archive", async () => {
  const local = await fixture();
  const archive = JSON.parse(gunzipSync(await local.release("1.0.0")));
  delete archive.files["qualification/fixtures/process-references/example.sp"];
  const candidate = gzip(archive);
  await local.pin("1.0.0", candidate);
  await expect(local.install(async () => candidate)).rejects.toThrow(
    /missing package reference/i,
  );
});

it("refuses archive filenames that would escape the process or collide on Windows", async () => {
  const local = await fixture();
  for (const files of [
    { "models/../manifest.json": encoded("{}") },
    { "models/Example.lib.spice": encoded("duplicate") },
    { "models/CON.spice": encoded("reserved") },
  ]) {
    const bytes = archive("1.0.0", files);
    await local.pin("1.0.0", bytes);
    await expect(local.install(async () => bytes)).rejects.toThrow(
      /path|duplicate/i,
    );
  }
});
