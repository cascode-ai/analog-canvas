import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  archiveLimit,
  processInstallRoot,
  decodeProcessArchive,
  idPattern,
  safeProcessPath,
  versionPattern,
} from "./lib/pdk-archive.mjs";

const repository = resolve(import.meta.dirname, "..");
const lockFile = join(repository, "config/pdk-lock.json");

export async function readProcessLock(lock = lockFile) {
  const document = JSON.parse(await readFile(lock, "utf8"));
  if (document.format !== 1 || !Array.isArray(document.packages))
    throw Error("Unsupported PDK lock format");
  const ids = new Set();
  for (const pin of document.packages) {
    if (
      typeof pin.id !== "string" ||
      !idPattern.test(pin.id) ||
      typeof pin.version !== "string" ||
      !versionPattern.test(pin.version) ||
      pin.contractVersion !== 1 ||
      typeof pin.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(pin.sha256) ||
      !safeProcessPath(pin.id) ||
      typeof pin.url !== "string" ||
      new URL(pin.url).protocol !== "https:" ||
      ids.has(pin.id)
    )
      throw Error("Invalid or duplicate process pin " + pin.id);
    ids.add(pin.id);
  }
  return document.packages;
}

export async function fetchArchive(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok || !response.body)
    throw Error(
      "Process package download returned HTTP " +
        response.status +
        " for " +
        url,
    );
  if (new URL(response.url).protocol !== "https:")
    throw Error("Process package download must use HTTPS");
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > archiveLimit) throw Error("Process archive size exceeds limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readIfPresent(path) {
  try {
    if ((await stat(path)).size > archiveLimit)
      throw Error("Process file exceeds size limit");
    return await readFile(path);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function packageEntries(pin, files) {
  const manifest = JSON.parse(files.get("manifest.json").toString("utf8"));
  if (
    manifest.id !== pin.id ||
    manifest.contractVersion !== pin.contractVersion ||
    typeof manifest.directory !== "string" ||
    !/^[a-z0-9_-]+$/u.test(manifest.directory) ||
    typeof manifest.profile !== "string" ||
    !/^(?:[a-z0-9_-]+\/)?[a-z0-9_-]+\.json$/u.test(manifest.profile)
  )
    throw Error(pin.id + ": package manifest and lock disagree");
  if (
    !safeProcessPath(manifest.directory) ||
    !safeProcessPath(manifest.profile)
  )
    throw Error(pin.id + ": invalid manifest install path");
  const profile = JSON.parse(files.get("profile.json").toString("utf8"));
  for (const path of [
    ...(manifest.evidence.inputs ?? []),
    ...profile.browser.references.map((ref) => ref.fixture),
  ]) {
    if (typeof path !== "string" || !files.has("qualification/" + path))
      throw Error(pin.id + ": missing package reference " + path);
  }
  const prefix = {
    models: "models/" + manifest.directory,
    cells: "cells/" + pin.id,
    licenses: "licenses/" + pin.id,
    qualification: "qualification",
  };
  return [...files].map(([name, bytes]) => {
    const slash = name.indexOf("/");
    const path =
      name === "profile.json"
        ? "profiles/" + manifest.profile
        : slash === -1
          ? "devices/" + pin.id + "/" + name
          : prefix[name.slice(0, slash)] + name.slice(slash);
    return [path, bytes];
  });
}

async function writeSnapshot(files, root) {
  for (const [path, data] of files) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data, { flag: "wx" });
  }
}

async function snapshotMatches(root, expected) {
  let entries;
  try {
    entries = await readdir(root, { recursive: true, withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  const files = entries.filter((entry) => !entry.isDirectory());
  if (files.length !== expected.size || files.some((entry) => !entry.isFile()))
    return false;
  for (const [path, bytes] of expected) {
    const actual = await readIfPresent(join(root, path));
    if (!actual?.equals(bytes)) return false;
  }
  return true;
}

async function validateSnapshot(root) {
  // Standalone runtime provisioning only needs the dependency-free archive reader.
  const { validateProcessInstallation } =
    await import("../packages/model/scripts/process-packages.mjs");
  validateProcessInstallation(root);
}

async function publishSnapshot(root, files) {
  const scratch = root + ".lock";
  const next = join(scratch, "next");
  const previous = join(scratch, "previous");
  let detached = false;
  let restoring = false;
  try {
    await writeSnapshot(files, next);
    await validateSnapshot(next);
    try {
      await rename(root, previous);
      detached = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      await rename(next, root);
    } catch (error) {
      if (detached) {
        restoring = true;
        await rename(previous, root);
        restoring = false;
      }
      throw error;
    }
  } finally {
    await rm(next, { recursive: true, force: true });
    if (!restoring) await rm(previous, { recursive: true, force: true });
  }
}

export async function installProcessPackages({
  lock = lockFile,
  cache = resolve(
    process.env.ANALOG_CANVAS_PDK_CACHE ?? join(repository, ".pdk-cache"),
  ),
  destination = processInstallRoot,
  download = fetchArchive,
  cacheOnly = false,
} = {}) {
  // The OS releases the exclusive file lock even if a build is killed.
  // Restore a detached snapshot before any operation that can fail offline.
  const { DatabaseSync } = await import("node:sqlite");
  const scratch = destination + ".lock";
  await mkdir(scratch, { recursive: true });
  const lease = new DatabaseSync(join(scratch, "owner.sqlite"));
  try {
    lease.exec("BEGIN EXCLUSIVE");
    const previous = join(scratch, "previous");
    const exists = async (path) =>
      stat(path).then(
        () => true,
        (error) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      );
    if (await exists(previous)) {
      if (await exists(destination)) await rm(previous, { recursive: true });
      else await rename(previous, destination);
    }
    await rm(join(scratch, "next"), { recursive: true, force: true });
    return await synchronize({ lock, cache, destination, download, cacheOnly });
  } finally {
    lease.close();
  }
}

async function synchronize({ lock, cache, destination, download, cacheOnly }) {
  const pins = await readProcessLock(lock);
  const resolved = await Promise.all(
    pins.map(async (pin) => {
      const cacheFile = join(cache, pin.sha256 + ".json.gz");
      let bytes = await readIfPresent(cacheFile);
      const cached = bytes !== undefined;
      if (!bytes && cacheOnly)
        throw Error(
          pin.id +
            " " +
            pin.version +
            ": missing verified archive in PDK cache",
        );
      bytes ??= await download(pin.url);
      const decoded = decodeProcessArchive(bytes, pin);
      if (!cached) {
        await mkdir(cache, { recursive: true });
        const temporary = await mkdtemp(join(cache, ".download-"));
        try {
          const completed = join(temporary, "archive.json.gz");
          await writeFile(completed, bytes);
          await rename(completed, cacheFile);
        } finally {
          await rm(temporary, { recursive: true, force: true });
        }
      }
      return { pin, entries: packageEntries(pin, decoded) };
    }),
  );

  const files = new Map();
  const paths = new Map();
  const directories = new Set();
  for (const { pin, entries } of resolved) {
    const modelPath = entries.find(([path]) => path.startsWith("models/"))[0];
    const directory = modelPath.split("/")[1];
    if (directories.has(directory))
      throw Error(pin.id + ": duplicate model directory " + directory);
    directories.add(directory);
    for (const [path, value] of entries) {
      const folded = path.toLowerCase();
      if (paths.has(folded))
        throw Error(pin.id + ": duplicate installed process path " + path);
      paths.set(folded, pin.id);
      files.set(path, value);
    }
  }
  files.set("releases.json", Buffer.from(JSON.stringify(pins) + "\n"));

  // Rename only complete application-owned subtrees. A failed verification
  // never touches the active installation.
  if (await snapshotMatches(destination, files))
    await validateSnapshot(destination);
  else await publishSnapshot(destination, files);
  return pins;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  if (args.some((arg) => arg !== "--cache-only"))
    throw Error("Usage: pnpm pdk:sync [--cache-only]");
  const pins = await installProcessPackages({
    cacheOnly: args.includes("--cache-only"),
  });
  console.log(
    "Verified process packages " +
      pins.map(({ id, version }) => id + "@" + version).join(", "),
  );
}
