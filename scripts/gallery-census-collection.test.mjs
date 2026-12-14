import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createEmptyDocument, createEmptyProject } from "@icm/model";
import { serializeProject } from "@icm/project-protocol";
import { expect, it } from "vitest";

import { proposeGalleryCollection } from "./lib/gallery-collection-curation.mjs";

it("proposes stable coverage from canonical Project files while preserving a pinned regression", () => {
  const directory = mkdtempSync(join(tmpdir(), "gallery-curation-test-"));
  try {
    const backup = join(directory, "snapshot.sqlite");
    const database = new DatabaseSync(backup);
    try {
      database.exec(
        "CREATE TABLE gallery_entries (id TEXT PRIMARY KEY, status TEXT, schema_version INTEGER, project_text TEXT)",
      );
      const insert = database.prepare(
        "INSERT INTO gallery_entries VALUES (?, ?, ?, ?)",
      );
      const flat = createEmptyProject("simple", "Simple");
      flat.documents[0].instances.push({
        id: "R1",
        symbolId: "resistor",
        placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
      });
      const flatText = serializeProject(flat);
      for (const id of ["simple-a", "simple-b", "simple-c"])
        insert.run(id, "public", JSON.parse(flatText).schemaVersion, flatText);
      const hierarchical = createEmptyProject("hierarchical", "Hierarchy");
      const amplifier = createEmptyDocument("amplifier", "Amplifier");
      hierarchical.documents.push(amplifier);
      for (const [index, id] of ["M1", "M2"].entries()) {
        amplifier.instances.push({
          id,
          symbolId: "nmos",
          symbolVariantId: "textbook-3terminal",
          placement: {
            position: { x: index * 100, y: 50 },
            rotation: 90,
            mirror: "horizontal",
          },
        });
      }
      const compact = serializeProject(hierarchical);
      const file = JSON.parse(compact);
      expect(file.defaults.instancesByType.nmos.variant).toBe(
        "textbook-3terminal",
      );
      insert.run("hierarchy", "public", file.schemaVersion, compact);
      insert.run("malformed", "public", 58, '{"documents":[{"routes":42}]}');
      insert.run("recycled-private", "recycled", 24, flatText);
    } finally {
      database.close();
    }
    const first = proposeGalleryCollection(backup, {
      version: "v1",
      size: 2,
      pins: ["simple-c"],
    });
    expect(first).toMatchObject({
      version: "v1",
      entryIds: ["hierarchy", "simple-c"],
      pinnedIds: ["simple-c"],
      publicCount: 5,
      coverage: {
        selected: {
          deviceVariants: 1,
          hierarchical: 1,
          drawingFeatures: { "rotated-instance": 1, "mirrored-instance": 1 },
        },
        available: {
          schemaVersions: 2,
          drawingFeatures: { "unreadable-project": 1 },
        },
      },
    });
    const second = proposeGalleryCollection(backup, {
      version: "v2",
      size: 2,
      current: first,
    });
    expect(second).toMatchObject({
      version: "v2",
      entryIds: first.entryIds,
      pinnedIds: first.pinnedIds,
      changes: {
        added: 0,
        removed: 0,
        missing: 0,
        newFeatures: 0,
        lostFeatures: 0,
      },
    });
    expect(() =>
      proposeGalleryCollection(backup, {
        version: "v1",
        size: 2,
        current: first,
      }),
    ).toThrow(/new collection version/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
