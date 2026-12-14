import { DatabaseSync } from "node:sqlite";
import { parseProject } from "@icm/project-protocol";
import { builtInSymbols } from "@icm/symbols";

import { COLLECTION_FORMAT } from "./gallery-census-inputs.mjs";

const deviceIds = new Set(builtInSymbols.map(({ id }) => id));

function section(size, bounds) {
  return bounds.find((limit) => size <= limit) ?? "larger";
}

function features(row) {
  const tags = new Set(["schema:" + row.schema_version]);
  let project;
  try {
    project = parseProject(row.project_text);
  } catch {
    tags.add("unreadable-project");
    return tags;
  }
  const { documents } = project;
  if (documents.length > 1) tags.add("hierarchical");
  tags.add("cells:" + section(documents.length, [1, 3, 10]));
  let instances = 0;
  let routes = 0;
  let junctions = 0;
  for (const doc of documents) {
    instances += doc.instances.length;
    routes += doc.routes.length;
    junctions += doc.junctions.length;
    if (doc.drafting?.objects.length) tags.add("drafting");
    if (doc.presentation.grid !== 10) tags.add("nondefault-grid");
    if (
      doc.presentation.styleOverrides ||
      doc.presentation.labelSubscriptCase ||
      doc.presentation.labelSubscriptItalic ||
      doc.routes.some((route) => route.styleOverride)
    )
      tags.add("drawing-style");
    if (doc.annotations.length) tags.add("annotations");
    if (doc.connectivityEvidence.some((item) => item.kind === "name-claim"))
      tags.add("named-net");
    if (doc.routes.some((route) => route.legs.length > 1))
      tags.add("bent-route");
    for (const instance of doc.instances) {
      const { symbolId, symbolVariantId, placement } = instance;
      if (deviceIds.has(symbolId)) {
        tags.add("device:" + symbolId);
        if (symbolVariantId)
          tags.add("variant:" + symbolId + "/" + symbolVariantId);
      } else if (instance.netlist?.binding?.kind !== "subcircuit") {
        tags.add("custom-device");
      }
      if (placement?.rotation) tags.add("rotated-instance");
      if (placement && placement.mirror !== "none")
        tags.add("mirrored-instance");
      if (instance.mosBulkBinding) tags.add("mos-bulk");
    }
  }
  tags.add("instances:" + section(instances, [0, 4, 20, 75, 200]));
  tags.add("routes:" + section(routes, [0, 4, 20, 75, 200]));
  tags.add("junctions:" + section(junctions, [0, 1, 6, 30]));
  return tags;
}

function readPublicFeatures(backup) {
  const database = new DatabaseSync(backup, { readOnly: true });
  try {
    const rows = database
      .prepare(
        "SELECT id, schema_version, project_text FROM gallery_entries WHERE status = 'public' ORDER BY id",
      )
      .iterate();
    return new Map(Array.from(rows, (row) => [row.id, features(row)]));
  } finally {
    database.close();
  }
}

function countFeatures(drawings) {
  const counts = new Map();
  for (const tags of drawings)
    for (const tag of tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return counts;
}

function summarize(counts) {
  const keys = [...counts.keys()];
  const kinds = (prefix) => keys.filter((tag) => tag.startsWith(prefix)).length;
  return {
    schemaVersions: kinds("schema:"),
    builtInDevices: kinds("device:"),
    deviceVariants: kinds("variant:"),
    hierarchical: counts.get("hierarchical") ?? 0,
    drawingFeatures: Object.fromEntries(
      [...counts.entries()]
        .filter(([tag]) => !/^(?:schema|device|variant):/u.test(tag))
        .sort(),
    ),
  };
}

function propose(drawings, population, size, pinned) {
  const selected = new Set(pinned);
  const coverage = countFeatures(pinned.map((id) => drawings.get(id)));
  const weight = new Map(
    [...population].map(([tag, count]) => [tag, 1 / Math.log2(2 + count)]),
  );
  // Prefer uncovered and rare features. The snapshot's stable ID order breaks ties.
  while (selected.size < size) {
    let best;
    let highest = -1;
    for (const [id, tags] of drawings) {
      if (selected.has(id)) continue;
      let score = 0;
      for (const tag of tags)
        score += weight.get(tag) / (1 + (coverage.get(tag) ?? 0)) ** 2;
      if (score > highest) {
        best = id;
        highest = score;
      }
    }
    selected.add(best);
    for (const tag of drawings.get(best))
      coverage.set(tag, (coverage.get(tag) ?? 0) + 1);
  }
  return { membership: [...selected].sort(), coverage };
}

export function proposeGalleryCollection(
  backup,
  { size, version, pins = [], current, capturedAt, snapshotHash },
) {
  if (current?.version === version)
    throw new Error("A replacement proposal needs a new collection version.");
  const drawings = readPublicFeatures(backup);
  const pinnedIds = [
    ...new Set([...(current?.pinnedIds ?? []), ...pins]),
  ].sort();
  if (pinnedIds.some((id) => !drawings.has(id)))
    throw new Error(
      "A pinned regression drawing is unavailable. Review the current collection before replacing it.",
    );
  if (
    !Number.isSafeInteger(size) ||
    size < Math.max(1, pinnedIds.length) ||
    size > drawings.size
  )
    throw new Error(
      "Collection size must fit all pinned drawings and the available public snapshot.",
    );

  const fullCoverage = countFeatures(drawings.values());
  const { membership, coverage } = propose(
    drawings,
    fullCoverage,
    size,
    pinnedIds,
  );
  const payload = {
    format: COLLECTION_FORMAT,
    source: "community",
    version,
    entryIds: membership,
    pinnedIds,
    capturedAt,
    snapshotHash,
    publicCount: drawings.size,
    coverage: {
      selected: summarize(coverage),
      available: summarize(fullCoverage),
    },
  };
  if (current) {
    const previous = new Set(current.entryIds);
    const next = new Set(membership);
    const previousCoverage = countFeatures(
      current.entryIds.flatMap((id) =>
        drawings.has(id) ? [drawings.get(id)] : [],
      ),
    );
    const gained = [...coverage.keys()].filter(
      (tag) => !previousCoverage.has(tag),
    );
    const lost = [...previousCoverage.keys()].filter(
      (tag) => !coverage.has(tag),
    );
    payload.changes = {
      added: membership.filter((id) => !previous.has(id)).length,
      removed: current.entryIds.filter((id) => !next.has(id)).length,
      missing: current.entryIds.filter((id) => !drawings.has(id)).length,
      newFeatures: gained.length,
      lostFeatures: lost.length,
    };
    payload.coverage.previous = summarize(previousCoverage);
    payload.featureChanges = { gained, lost };
  }
  return payload;
}
