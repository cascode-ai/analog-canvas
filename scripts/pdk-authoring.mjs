import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import {
  assertCompatibleInterfaces,
  electricalInterfaces,
  processPackageSchemas,
  processManifestSchema,
  referenceDigest,
  validateElectricalInterfaces,
} from "../packages/model/scripts/process-packages.mjs";
import { processDevicesSchema } from "../packages/model/scripts/process-device-schema.mjs";
import { encodeProcessArchive, idPattern, sha256 } from "./lib/pdk-archive.mjs";
import { createProcessTemplate } from "./lib/pdk-template.mjs";
import { installProcessPackages } from "./pdk-sync.mjs";

const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (path, value) =>
  writeFile(path, JSON.stringify(value, null, 2) + "\n");
const releaseOrigin =
  "https://github.com/cascode-ai/analog-canvas-pdks/releases/download";

async function readSourceFiles(folder, path = "") {
  const files = [];
  const directory = join(folder, path);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = path + entry.name;
    if (entry.isDirectory())
      files.push(...(await readSourceFiles(folder, child + "/")));
    else if (entry.isFile())
      files.push([child, await readFile(join(folder, child))]);
    else throw Error("Process package source must use regular files: " + child);
  }
  return files;
}

export async function packProcess(source, version) {
  const manifest = processManifestSchema.parse(
    json(join(source, "manifest.json")),
  );
  validateElectricalInterfaces(
    json(join(source, "devices.json")),
    json(join(source, "interfaces.json")),
  );
  const files = new Map(await readSourceFiles(source));
  const bytes = encodeProcessArchive(manifest.id, version, files);
  const sha = sha256(bytes);
  const tag = manifest.id + "-v" + version;
  const file = tag + ".json.gz";
  return {
    bytes,
    file,
    pin: {
      id: manifest.id,
      version,
      contractVersion: manifest.contractVersion,
      url: releaseOrigin + "/" + tag + "/" + file,
      sha256: sha,
    },
    manifest,
  };
}

async function qualifyArchives(archives, { installRoot, cache, lock }) {
  await mkdir(cache, { recursive: true });
  for (const { bytes, pin } of archives) {
    await writeFile(join(cache, pin.sha256 + ".json.gz"), bytes);
  }
  const pins = { format: 1, packages: archives.map(({ pin }) => pin) };
  const candidate = join(cache, "candidate-lock.json");
  await writeJson(candidate, pins);
  await installProcessPackages({
    destination: installRoot,
    cache,
    lock: candidate,
    cacheOnly: true,
  });
  await writeJson(lock, pins);
}

async function seal(source) {
  const manifestPath = join(source, "manifest.json");
  const manifest = json(manifestPath);
  const profile = json(join(source, "profile.json"));
  // The fingerprint uses the declared key order, independently of schema normalization.
  const raw = json(join(source, "devices.json"));
  processDevicesSchema.parse(raw);
  const path = join(source, "interfaces.json");
  const next = electricalInterfaces(raw.devices);
  assertCompatibleInterfaces(json(path), next);
  await writeJson(path, next);
  manifest.evidence.references = referenceDigest(
    manifest,
    profile,
    join(source, "qualification"),
  );
  await writeJson(manifestPath, manifest);
}

async function main([command, source, version, destination, ...rest]) {
  if (command === "schema" && !source) {
    process.stdout.write(
      JSON.stringify(processPackageSchemas(), null, 2) + "\n",
    );
    return;
  }
  if (command === "create" && source && version && !destination) {
    await createProcessTemplate(resolve(source), version);
    return;
  }
  if (command === "inventory" && source && !version) {
    const { inspectSourceProcess } =
      await import("../packages/netlist/scripts/pdk-device-coverage.mjs");
    console.log(JSON.stringify(inspectSourceProcess(resolve(source)), null, 2));
    return;
  }
  if (command === "compatible" && source && version && !destination) {
    const previous = json(resolve(source));
    const current = json(resolve(version, "interfaces.json"));
    assertCompatibleInterfaces(previous, current);
    return;
  }
  if (command === "seal" && source && !version) {
    await seal(resolve(source));
    return;
  }
  if (command === "pack" && source && version && destination && !rest.length) {
    const release = await packProcess(resolve(source), version);
    const scratch = await mkdtemp(join(tmpdir(), "canvas-pdk-qualification-"));
    try {
      await qualifyArchives([release], {
        installRoot: join(scratch, "installed"),
        cache: join(scratch, "cache"),
        lock: join(scratch, "lock.json"),
      });
      const out = resolve(destination);
      await mkdir(out, { recursive: true });
      await writeFile(join(out, release.file), release.bytes);
      await writeFile(
        join(out, release.file + ".sha256"),
        release.pin.sha256 + "  " + release.file + "\n",
      );
      console.log(JSON.stringify(release.pin));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    return;
  }
  if (command === "candidate" && source && version && !destination) {
    const packRoot = resolve(source, "processes");
    const versions = json(resolve(source, "versions.json"));
    const ids = Object.keys(versions).sort();
    if (ids.some((id) => !idPattern.test(id)))
      throw Error("Invalid process ID in versions.json");
    const directories = (await readdir(packRoot)).sort();
    if (JSON.stringify(ids) !== JSON.stringify(directories))
      throw Error(
        "versions.json must list every process directory exactly once",
      );
    const archives = await Promise.all(
      ids.map(async (id) => {
        const release = await packProcess(join(packRoot, id), versions[id]);
        if (release.pin.id !== id)
          throw Error("Process directory does not match " + id);
        return release;
      }),
    );
    const root = resolve(version);
    const lock = join(root, "config/pdk-lock.json");
    const cache = join(root, ".pdk-cache");
    await qualifyArchives(archives, {
      lock,
      cache,
      installRoot: join(root, "packages/devices/src/processes/installed"),
    });
    const output = join(root, "output/pdk");
    await mkdir(output, { recursive: true });
    for (const release of archives) {
      await writeFile(join(output, release.file), release.bytes);
      await writeFile(
        join(output, release.file + ".sha256"),
        release.pin.sha256 + "  " + release.file + "\n",
      );
    }
    console.log("Qualified candidate archives for " + ids.join(", "));
    return;
  }
  throw Error(
    "Usage: pdk-authoring.mjs schema | create <directory> <id> | inventory <process> | compatible <previous interfaces> <process> | seal <process> | pack <process> <version> <output> | candidate <PDK checkout> <Canvas checkout>",
  );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await main(process.argv.slice(2));
