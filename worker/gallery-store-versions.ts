import { restoreLedger, publicName } from "./open-circuit";
import { galleryRights } from "./usage-policy";
import { publicationResult } from "./gallery-publication-command";
// An entry's version history: the snapshot each write keeps, its retention,
// and reading and restoring a version.

import { galleryComponentCount } from "./gallery-components";
import { forgetTransistorCount } from "./gallery-store-stats";
import { readGalleryCuration, type GalleryCuration } from "./gallery-curation";
import { sha256Hex } from "@icm/derived";
import { designExtractsNetlist, NETLIST_MARK_RULE_VERSION } from "@icm/netlist";
import { parseProject, serializeCompactProject } from "@icm/project-protocol";
import { type CircuitProject } from "@icm/model";
import { storedProject, testbenchOf, withTestbench } from "./gallery-testbench";
import { locallyOwnedResources } from "./resource-ownership";
import {
  type DurableObjectStateLike,
  type EntryRow,
  type SqlStorage,
  countedParts,
  shortId,
  svgPreviewDimensions,
  unwrapTags,
} from "./gallery-store";

/** How many previous states each Gallery entry retains. */
const GALLERY_MAX_VERSIONS_PER_ENTRY = 1;

/** Enforce retention by count, even for imported rows with sparse versions. */
export function pruneGalleryEntryVersions(
  sql: SqlStorage,
  entryId?: string,
): void {
  // A whole-store pass touches only this region's histories; the writer
  // prunes its own, and the deletions replicate.
  const entryFilter =
    entryId === undefined
      ? `WHERE ${locallyOwnedResources(sql, "entry_id")}`
      : "WHERE entry_id = ?";
  sql.exec(
    `DELETE FROM gallery_entry_versions
     WHERE id IN (
       SELECT id FROM (
         SELECT id,
                ROW_NUMBER() OVER (
                  PARTITION BY entry_id
                  ORDER BY version_no DESC, id DESC
                ) AS retention_rank
         FROM gallery_entry_versions
         ${entryFilter}
       )
       WHERE retention_rank > ?
     )`,
    ...(entryId === undefined ? [] : [entryId]),
    GALLERY_MAX_VERSIONS_PER_ENTRY,
  );
}

export function deleteOrphanGalleryData(sql: SqlStorage): void {
  sql.exec(
    `DELETE FROM gallery_entry_versions
     WHERE entry_id NOT IN (SELECT id FROM gallery_entries)`,
  );
  // Another region's likes stay with their writer, which removes them itself.
  sql.exec(
    `DELETE FROM gallery_likes
     WHERE entry_id NOT IN (SELECT id FROM gallery_entries)
       AND ${locallyOwnedResources(sql, "entry_id:user_id", "interactions")}`,
  );
}

/** Owner/reviewer edit (phase G3): new content, possibly new status. */
/** Version-history snapshot of the entry's current state (pre-write). */
export function snapshotEntry(
  sql: SqlStorage,
  row: EntryRow,
  at: string,
): void {
  const lastVersion =
    sql
      .exec<{ v: number | null }>(
        "SELECT MAX(version_no) AS v FROM gallery_entry_versions WHERE entry_id = ?",
        row.id,
      )
      .toArray()[0]?.v ?? 0;
  sql.exec(
    `INSERT INTO gallery_entry_versions(
      id, entry_id, version_no, name, author, description, tags,
      schema_version, project_text, svg_text, created_at, curation_json,
      testbench_text, public_simulation,open_circuit
    ) VALUES (?,?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    shortId(),
    row.id,
    lastVersion + 1,
    row.name,
    row.author,
    row.description,
    row.tags ?? "",
    row.schema_version,
    row.project_text,
    row.svg_text,
    at,
    row.curation_json ?? "",
    row.testbench_text ?? null,
    row.public_simulation ?? null,
    row.open_circuit ?? null,
  );
  pruneGalleryEntryVersions(sql, row.id);
}

type VersionPreview = { svgText: string; projectText: string };

function retainedPublicPreviews(sql: SqlStorage, entryId: string) {
  return sql
    .exec<VersionPreview>(
      `SELECT v.svg_text AS svgText, v.project_text AS projectText
       FROM gallery_entry_versions v JOIN gallery_entries e ON e.id = v.entry_id
       WHERE v.entry_id = ? AND e.status = 'public' ORDER BY v.version_no DESC`,
      entryId,
    )
    .toArray();
}

export function reviewVersionPreviews(
  sql: SqlStorage,
  entryId: string,
): Response {
  const current = sql
    .exec<{ revision: string }>(
      "SELECT preview_revision AS revision FROM gallery_entries WHERE id = ? AND status = 'public'",
      entryId,
    )
    .toArray()[0];
  if (!current) return Response.json({ error: "not-found" }, { status: 404 });
  return Response.json({
    revisions: [
      ...new Set([
        current.revision,
        ...retainedPublicPreviews(sql, entryId).map(({ svgText }) =>
          sha256Hex(svgText),
        ),
      ]),
    ],
  });
}

/** A Review reference follows the drawing hash across the retention window. */
export function publicVersionPreview(
  sql: SqlStorage,
  entryId: string,
  revision: string,
): VersionPreview | undefined {
  const current = sql
    .exec<VersionPreview>(
      `SELECT svg_text AS svgText, project_text AS projectText
       FROM gallery_entries WHERE id = ? AND preview_revision = ? AND status = 'public'`,
      entryId,
      revision,
    )
    .toArray()[0];
  return (
    current ??
    retainedPublicPreviews(sql, entryId).find(
      ({ svgText }) => sha256Hex(svgText) === revision,
    )
  );
}

export function versions(sql: SqlStorage, entryId: string): Response {
  const rows = sql
    .exec<{
      id: string;
      version_no: number;
      name: string;
      open_circuit: string | null;
      author: string;
      tags: string | null;
      created_at: string;
    }>(
      `SELECT id, version_no, name, open_circuit, author, tags, created_at
       FROM gallery_entry_versions WHERE entry_id = ?
       ORDER BY version_no DESC`,
      entryId,
    )
    .toArray();
  return Response.json({
    versions: rows.map((row) => ({
      versionId: row.id,
      rights: galleryRights(entryId, row.open_circuit),
      versionNo: row.version_no,
      name: row.name,
      author: publicName(row.author),
      tags: unwrapTags(row.tags),
      createdAt: row.created_at,
    })),
  });
}

export function version(
  sql: SqlStorage,
  entryId: string,
  versionId: string,
): Response {
  const row = sql
    .exec<{
      id: string;
      name: string;
      open_circuit: string | null;
      author: string;
      description: string;
      tags: string | null;
      schema_version: number;
      project_text: string;
      testbench_text: string | null;
      svg_text: string;
    }>(
      `SELECT * FROM gallery_entry_versions
       WHERE entry_id = ? AND id = ?`,
      entryId,
      versionId,
    )
    .toArray()[0];
  if (!row) return Response.json({ error: "not-found" }, { status: 404 });
  return Response.json({
    rights: galleryRights(entryId, row.open_circuit),
    name: row.name,
    author: publicName(row.author),
    description: row.description,
    tags: unwrapTags(row.tags),
    schemaVersion: row.schema_version,
    projectText: row.project_text,
    // Private: the route puts it back only for a reader readsTestbench names.
    testbench: row.testbench_text,
    svgText: row.svg_text,
  });
}

/** Restore = snapshot the current state, then adopt the version. */
export function restoreVersion(
  state: DurableObjectStateLike,
  body: Record<string, unknown>,
): Response {
  const sql = state.storage.sql;
  const entry = sql
    .exec<EntryRow>(
      "SELECT * FROM gallery_entries WHERE id = ?",
      String(body.entryId),
    )
    .toArray()[0];
  const version = sql
    .exec<{
      name: string;
      open_circuit: string | null;
      author: string;
      description: string;
      tags: string | null;
      curation_json: string;
      schema_version: number;
      project_text: string;
      testbench_text: string | null;
      public_simulation: number | null;
      svg_text: string;
    }>(
      "SELECT * FROM gallery_entry_versions WHERE entry_id = ? AND id = ?",
      String(body.entryId),
      String(body.versionId),
    )
    .toArray()[0];
  if (!entry || !version) {
    return Response.json({ error: "not-found" }, { status: 404 });
  }
  let restoredProject: CircuitProject;
  try {
    // With its testbench, which it then keeps privately as the entry does.
    restoredProject = parseProject(
      withTestbench(version.project_text, version.testbench_text),
    );
  } catch (error) {
    return Response.json(
      {
        error: "invalid-version-project",
        message: error instanceof Error ? error.message : String(error),
      },
      { status: 409 },
    );
  }
  const restored = storedProject(serializeCompactProject(restoredProject));
  const netlistable = designExtractsNetlist(restoredProject) ? 1 : 0;
  const previewRevision = sha256Hex(version.svg_text);
  const previewDimensions = svgPreviewDimensions(version.svg_text);
  const restoredCuration = readGalleryCuration(version.curation_json);
  const restoredReview: GalleryCuration = {
    attention: restoredCuration?.attention ?? null,
    revision: (readGalleryCuration(entry.curation_json)?.revision ?? 0) + 1,
    assessedPreviewRevision:
      restoredCuration?.assessedPreviewRevision ?? previewRevision,
    updatedAt: String(body.at),
    updatedBy: String(body.reviewerId ?? ""),
    source: "manual",
  };
  state.storage.transactionSync(() => {
    snapshotEntry(sql, entry, String(body.at));
    forgetTransistorCount(sql, entry.id);
    sql.exec(
      `UPDATE gallery_entries
       SET name = ?, author = ?, description = ?, project_text = ?,
           testbench_text = ?, svg_text = ?, schema_version = ?, tags = ?,
           netlistable = ?, netlistable_version = ?, component_count = ?,
           component_count_version = ?, preview_revision = ?,
           preview_width = ?, preview_height = ?, curation_json = ?, open_circuit=?,public_simulation = ?
       WHERE id = ?`,
      version.name,
      entry.author,
      version.description,
      restored.projectText,
      restored.testbench,
      version.svg_text,
      restoredProject.schemaVersion,
      version.tags ?? "",
      netlistable,
      NETLIST_MARK_RULE_VERSION,
      ...countedParts(galleryComponentCount(restoredProject)),
      previewRevision,
      previewDimensions?.width ?? null,
      previewDimensions?.height ?? null,
      JSON.stringify(restoredReview),
      restoreLedger(entry, version.open_circuit),
      // Restoring a different withheld folder cannot turn it into a public download.
      restored.testbench &&
        restored.testbench !== testbenchOf(entry) &&
        version.public_simulation !== 1
        ? 0
        : entry.public_simulation,
      entry.id,
    );
  });
  return publicationResult({ id: entry.id, restored: true, previewRevision });
}
