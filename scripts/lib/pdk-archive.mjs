import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

import { resolve } from "node:path";
export const processInstallRoot = resolve(
  import.meta.dirname,
  "../../packages/devices/src/processes/installed",
);
export const archiveLimit = 64 * 1024 * 1024;
export const idPattern = /^[a-z][a-z0-9_]{0,127}$/u;
export const versionPattern = /^\d+\.\d+\.\d+$/u;
export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

const declarations = [
  "manifest.json",
  "devices.json",
  "interfaces.json",
  "profile.json",
];
const assetPath =
  /^(?:models\/(?:models\/|osdi\/)?[a-z0-9_.-]+\.(?:spice|lib|osdi|spiceinit)|cells\/[a-z0-9_.-]+\.spice|licenses\/[a-z0-9_.-]+|qualification\/(?:netlists|fixtures)\/(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+)$/iu;
const reserved =
  /^(?:[.]{1,2}|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))|\.$/iu;

export function safeProcessPath(path) {
  return path
    .split("/")
    .every((part) => part.length > 0 && !reserved.test(part));
}

function checkPaths(paths) {
  const seen = new Set();
  for (const path of paths) {
    const key = path.toLowerCase();
    if (
      !(declarations.includes(path) || assetPath.test(path)) ||
      !safeProcessPath(path) ||
      seen.has(key)
    )
      throw Error("Invalid or duplicate process package path " + path);
    seen.add(key);
  }
}

function archiveIdentity(id, version) {
  if (
    typeof id !== "string" ||
    !idPattern.test(id) ||
    typeof version !== "string" ||
    !versionPattern.test(version)
  )
    throw Error("Invalid process release identity");
}

export function encodeProcessArchive(id, version, files) {
  archiveIdentity(id, version);
  const entries = [...files.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  checkPaths(entries.map(([path]) => path));
  const bytes = Buffer.from(
    JSON.stringify({
      format: 1,
      id,
      version,
      files: Object.fromEntries(
        entries.map(([path, data]) => [path, data.toString("base64")]),
      ),
    }),
  );
  if (bytes.length > archiveLimit)
    throw Error("Process archive size exceeds limit");
  const archive = gzipSync(bytes, { level: 9 });
  archive[9] = 255; // Do not encode the packaging host OS.
  return archive;
}

export function decodeProcessArchive(bytes, pin) {
  if (bytes.length > archiveLimit || sha256(bytes) !== pin.sha256)
    throw Error(pin.id + ": process archive SHA-256 mismatch");
  const archive = JSON.parse(
    gunzipSync(bytes, { maxOutputLength: archiveLimit }).toString("utf8"),
  );
  const { format, id, version, files } = archive;
  archiveIdentity(id, version);
  if (
    format !== 1 ||
    id !== pin.id ||
    version !== pin.version ||
    !files ||
    typeof files !== "object" ||
    Array.isArray(files)
  )
    throw Error(pin.id + ": incompatible process archive identity or format");
  checkPaths(Object.keys(files));
  for (const file of declarations) {
    if (!Object.hasOwn(files, file)) throw Error(id + ": missing " + file);
  }
  if (
    !Object.keys(files).some((path) => path.startsWith("models/")) ||
    !Object.keys(files).some((path) => path.startsWith("licenses/"))
  )
    throw Error(id + ": missing model assets or licenses");
  const decoded = new Map(
    Object.entries(files).map(([path, value]) => {
      if (typeof value !== "string")
        throw Error(id + ": invalid bytes for " + path);
      const data = Buffer.from(value, "base64");
      if (data.toString("base64") !== value)
        throw Error(id + ": invalid bytes for " + path);
      return [path, data];
    }),
  );
  return decoded;
}
