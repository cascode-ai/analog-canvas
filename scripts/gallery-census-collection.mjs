#!/usr/bin/env node
// Rank real drawings from an offline Community backup. A proposal stays private
// and has no effect on routine runs until a maintainer installs it.
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  COLLECTION_VERSION,
  fingerprintSnapshot,
  readCollection,
  snapshotInput,
} from "./lib/gallery-census-inputs.mjs";

import {
  galleryOutputDirectory,
  galleryOutputPath,
} from "./lib/gallery-private-output.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const USAGE = [
  "Usage: node scripts/gallery-census-collection.mjs --version VERSION",
  "       [--backup COMMUNITY.sqlite] [--current PRIVATE.json]",
  "       [--size 120] [--pin ID]... [--out plan/gallery/PROPOSAL.json]",
  "Build the workspace packages before proposing a collection.",
  "Review and install the proposed membership before using it for comparisons.",
].join("\n");

function parse(args) {
  const options = { size: 120, pins: [] };
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (!value || value.startsWith("--"))
      throw new Error(key + " needs a value.");
    switch (key) {
      case "--version":
        options.version = value;
        break;
      case "--backup":
        options.backup = resolve(value);
        break;
      case "--current":
        options.current = resolve(value);
        break;
      case "--out":
        options.out = resolve(value);
        break;
      case "--size":
        options.size = Number(value);
        break;
      case "--pin":
        options.pins.push(value);
        break;
      default:
        throw new Error("Unknown option " + key);
    }
  }
  if (!options.version || !COLLECTION_VERSION.test(options.version))
    throw new Error("Provide a collection version. " + USAGE);
  if (!Number.isSafeInteger(options.size) || options.size < 1)
    throw new Error("--size needs a positive integer.");
  return options;
}

async function main(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return;
  }
  if (process.env.CI)
    throw new Error("Private Gallery collection curation is local only.");
  const options = parse(args);
  const current = options.current ? readCollection(options.current) : null;
  const output = galleryOutputDirectory(root);
  const path = galleryOutputPath(
    output,
    options.out ??
      join(output, "gallery-collection-" + options.version + ".json"),
  );
  const { backup, capturedAt } = snapshotInput(options.backup);
  const { proposeGalleryCollection } =
    await import("./lib/gallery-collection-curation.mjs");
  const snapshot = await fingerprintSnapshot(backup);
  const payload = proposeGalleryCollection(backup, {
    ...options,
    current,
    capturedAt,
    snapshotHash: snapshot.hash,
  });
  snapshot.check();
  writeFileSync(path, JSON.stringify(payload, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  console.log(
    "Proposed " +
      payload.entryIds.length +
      " of " +
      payload.publicCount +
      " public drawings for " +
      options.version +
      " (" +
      payload.pinnedIds.length +
      " pinned).",
  );
  console.log(JSON.stringify(payload.coverage));
  if (payload.changes) console.log(JSON.stringify(payload.changes));
  console.log("Private proposal: " + path);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 2;
}
