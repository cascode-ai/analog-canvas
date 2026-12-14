import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_SNAPSHOT_DIRECTORY,
  newestSnapshot,
} from "./gallery-snapshots.mjs";

export const COLLECTION_FORMAT = "analog-canvas/gallery-regression-collection";
export const DEFAULT_COLLECTION_PATH = join(
  DEFAULT_SNAPSHOT_DIRECTORY,
  "regression-collection.json",
);
export const COLLECTION_VERSION = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

export function membershipDigest(ids) {
  return createHash("sha256")
    .update(JSON.stringify([...ids].sort()))
    .digest("hex");
}

function validIds(ids) {
  return (
    Array.isArray(ids) &&
    ids.every(
      (id) => typeof id === "string" && id.trim() === id && id.length > 0,
    ) &&
    new Set(ids).size === ids.length
  );
}

export function readCollection(path) {
  if (!existsSync(path))
    throw new Error(
      "Missing approved Gallery collection. Install its private manifest or pass --collection PATH.",
    );
  const collection = JSON.parse(readFileSync(path, "utf8"));
  if (
    collection?.format !== COLLECTION_FORMAT ||
    collection.source !== "community" ||
    typeof collection.version !== "string" ||
    !COLLECTION_VERSION.test(collection.version) ||
    !validIds(collection.entryIds) ||
    !collection.entryIds.length ||
    (collection.pinnedIds !== undefined &&
      (!validIds(collection.pinnedIds) ||
        collection.pinnedIds.some((id) => !collection.entryIds.includes(id))))
  )
    throw new Error(
      "Invalid Gallery collection. It must name a version and unique Community entries, including every pinned entry.",
    );
  return collection;
}

export function snapshotInput(path) {
  const cached = newestSnapshot();
  const backup = path ? resolve(path) : cached;
  if (!backup || !existsSync(backup))
    throw new Error(
      "No Gallery snapshot. Run node scripts/gallery-private-snapshot.mjs --cached or pass --backup PATH.",
    );
  let capturedAt = null;
  const manifestPath = join(dirname(backup), "manifest.json");
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const instant = Date.parse(manifest.captureEndedAt);
    if (Number.isFinite(instant)) capturedAt = new Date(instant).toISOString();
  }
  return {
    backup,
    capturedAt,
    source:
      cached && resolve(cached) === backup ? "community" : "operator-supplied",
  };
}

function snapshotStamp(path) {
  if (existsSync(path + "-wal") || existsSync(path + "-journal"))
    throw new Error(
      "Use an offline SQLite snapshot with no accompanying journal.",
    );
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
  return [dev, ino, size, mtimeNs, ctimeNs].join("/");
}

export async function fingerprintSnapshot(path) {
  const stamp = snapshotStamp(path);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const check = () => {
    if (snapshotStamp(path) !== stamp)
      throw new Error("Gallery snapshot changed during the run.");
  };
  check();
  return { hash: hash.digest("hex"), check };
}

/** Resolve the whole declared set before either ref runs. Filters only produce diagnostics. */
export function selectCensusDrawings(
  backup,
  { scope, status, collection, only = [], limit },
) {
  const database = new DatabaseSync(backup, { readOnly: true });
  let selected;
  let publicCount = null;
  try {
    if (status === "public")
      publicCount = database
        .prepare(
          "SELECT count(*) AS count FROM gallery_entries WHERE status = 'public'",
        )
        .get().count;
    if (collection) {
      selected = [...collection.entryIds].sort();
      const lookup = database.prepare(
        "SELECT count(*) AS count, max(status = 'public') AS listed FROM gallery_entries WHERE id = ?",
      );
      let missing = 0;
      for (const id of selected) {
        const { count, listed } = lookup.get(id);
        if (count > 1)
          throw new Error("Gallery snapshot has duplicate drawing identities.");
        if (!listed) missing += 1;
      }
      if (missing)
        throw new Error(
          "Gallery collection is missing " +
            missing +
            " public drawings in this snapshot. Use the matching capture or review a new collection version.",
        );
    } else {
      const source =
        "SELECT id, count(*) AS copies FROM gallery_entries GROUP BY id";
      const rows = database
        .prepare(
          source +
            (status === "public" ? " HAVING max(status = 'public')" : "") +
            " ORDER BY id",
        )
        .all();
      selected = rows.map((row) => row.id);
      if (rows.some((row) => row.copies !== 1))
        throw new Error("Gallery snapshot has duplicate drawing identities.");
      if (!selected.length || !validIds(selected))
        throw new Error(
          "Gallery snapshot has no eligible drawings or has duplicate or invalid identities.",
        );
    }
  } finally {
    database.close();
  }
  const onlyIds = new Set(only);
  const filtered = only.length
    ? selected.filter((id) => onlyIds.has(id))
    : selected;
  if (only.length && filtered.length !== onlyIds.size)
    throw new Error(
      "Requested drawings are missing from the declared Gallery scope.",
    );
  const ids = limit === undefined ? filtered : filtered.slice(0, limit);
  return {
    ids,
    scope,
    publicCount,
    collectionVersion: collection?.version ?? null,
    membershipDigest: membershipDigest(selected),
    expectedCount: selected.length,
    complete: !only.length && limit === undefined,
  };
}
