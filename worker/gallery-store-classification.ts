// Each public entry's effective classification (#2756), derived locally from
// its replicated tags and platform classification by gallery-concepts.ts.
// Kept like gallery_discovery: triggers mark an entry pending, bounded passes
// fill it. Never replicated and outside the watched entry columns, so a
// taxonomy change recomputes here and sends nothing to the other region.

import {
  classifyGalleryEntry,
  GALLERY_TAXONOMY_VERSION,
  readGalleryPlatformClassification,
  requestedGalleryConcepts,
  type GalleryConceptKind,
} from "../apps/editor/src/gallery-concepts";
import { type SqlStorage, unwrapTags } from "./gallery-store";

/** A list request's concept filters, each the concept kind it names. */
const CONCEPT_KIND = {
  functions: "function",
  implementations: "implementation",
  attributes: "attribute",
} as const satisfies Record<string, GalleryConceptKind>;
export type GalleryConceptFilter = keyof typeof CONCEPT_KIND;
export const GALLERY_CONCEPT_FILTERS = Object.entries(CONCEPT_KIND) as [
  GalleryConceptFilter,
  GalleryConceptKind,
][];

export function installClassification(sql: SqlStorage): void {
  const installed = sql
    .exec(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='gallery_classification'",
    )
    .toArray().length;
  sql.exec(`CREATE TABLE IF NOT EXISTS gallery_classification(
 id TEXT PRIMARY KEY,pending INTEGER NOT NULL,version INTEGER NOT NULL DEFAULT 0,
 classification TEXT) WITHOUT ROWID`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS classification_pending ON gallery_classification(pending DESC,id) WHERE pending>0",
  );
  // One row per concept an entry's classification holds, for filters and counts.
  sql.exec(`CREATE TABLE IF NOT EXISTS gallery_classification_concepts(
 kind TEXT NOT NULL,concept TEXT NOT NULL,id TEXT NOT NULL,
 PRIMARY KEY(kind,concept,id)) WITHOUT ROWID`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS classification_concepts_entry ON gallery_classification_concepts(id)",
  );
  sql.exec(`CREATE TABLE IF NOT EXISTS gallery_classification_taxonomy(
 id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL)`);
  // A changed classification keeps its rows until the pass replaces them;
  // leaving the wall or the store drops them at once.
  sql.exec(`CREATE TRIGGER IF NOT EXISTS classification_insert AFTER INSERT ON gallery_entries BEGIN
 INSERT OR REPLACE INTO gallery_classification(id,pending) SELECT NEW.id,2 WHERE NEW.status='public';
 END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS classification_update
 AFTER UPDATE OF id,tags,classification_json,status ON gallery_entries
 WHEN OLD.id IS NOT NEW.id OR OLD.tags IS NOT NEW.tags
  OR OLD.classification_json IS NOT NEW.classification_json OR OLD.status IS NOT NEW.status
 BEGIN
 DELETE FROM gallery_classification_concepts WHERE id=OLD.id AND (OLD.id IS NOT NEW.id OR NEW.status<>'public');
 DELETE FROM gallery_classification WHERE id=OLD.id AND (OLD.id IS NOT NEW.id OR NEW.status<>'public');
 INSERT INTO gallery_classification(id,pending) SELECT NEW.id,2 WHERE NEW.status='public'
  ON CONFLICT(id) DO UPDATE SET pending=2;
 END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS classification_delete AFTER DELETE ON gallery_entries BEGIN
 DELETE FROM gallery_classification_concepts WHERE id=OLD.id;
 DELETE FROM gallery_classification WHERE id=OLD.id;
 END`);
  const recorded = sql
    .exec<{ version: number }>(
      "SELECT version FROM gallery_classification_taxonomy WHERE id=1",
    )
    .toArray()[0]?.version;
  if (installed && recorded === GALLERY_TAXONOMY_VERSION) return;
  // A new taxonomy reclassifies every entry here, historical priority; the
  // classifications it replaces keep answering until then.
  sql.exec("UPDATE gallery_classification SET pending=1 WHERE pending=0");
  sql.exec(
    "INSERT OR IGNORE INTO gallery_classification(id,pending) SELECT id,1 FROM gallery_entries WHERE status='public'",
  );
  sql.exec(
    "INSERT OR REPLACE INTO gallery_classification_taxonomy(id,version) VALUES (1,?)",
    GALLERY_TAXONOMY_VERSION,
  );
}

type Sql = {
  exec<T>(query: string, ...args: unknown[]): { toArray(): T[] };
};
type ConceptRow = { kind: GalleryConceptKind; concept: string };

/** Drop an entry's classification and its concept rows. */
function forgetClassification(sql: Sql, id: string): void {
  sql.exec("DELETE FROM gallery_classification_concepts WHERE id=?", id);
  sql.exec("DELETE FROM gallery_classification WHERE id=?", id);
}

/** Record an entry's classification as current, with its concept rows when given. */
function recordClassification(
  sql: Sql,
  id: string,
  version: number,
  classification: string,
  concepts?: readonly ConceptRow[],
): void {
  if (concepts) {
    sql.exec("DELETE FROM gallery_classification_concepts WHERE id=?", id);
    for (const { kind, concept } of concepts)
      sql.exec(
        "INSERT OR IGNORE INTO gallery_classification_concepts(kind,concept,id) VALUES (?,?,?)",
        kind,
        concept,
        id,
      );
  }
  sql.exec(
    "UPDATE gallery_classification SET pending=0,version=?,classification=? WHERE id=?",
    version,
    classification,
    id,
  );
}

/**
 * Classify up to `limit` pending entries: recent writes first, and with
 * `historical` the rest too. A changed classification advances the search
 * and wall revisions; Statistics count it at their next pass, as they do the
 * write that changed it. Returns how many it classified.
 */
export function refreshClassification(
  sql: SqlStorage,
  limit: number,
  historical = false,
): number {
  const pending = sql
    .exec<{ id: string; classification: string | null }>(
      "SELECT id,classification FROM gallery_classification WHERE pending>0 AND pending>=? ORDER BY pending DESC,id LIMIT ?",
      historical ? 1 : 2,
      limit,
    )
    .toArray();
  let changed = false;
  for (const { id, classification: previous } of pending) {
    // Off the card index: the row's Project and preview stay unread.
    const row = sql
      .exec<{ tags: string | null; classification_json: string | null }>(
        `SELECT e.tags,e.classification_json FROM gallery_entries e INDEXED BY idx_gallery_entries_card
         WHERE e.id=? AND e.status='public'`,
        id,
      )
      .toArray()[0];
    if (!row) {
      forgetClassification(sql, id);
      changed = true;
      continue;
    }
    const next = classifyGalleryEntry(
      unwrapTags(row.tags),
      readGalleryPlatformClassification(row.classification_json),
    );
    const text = JSON.stringify(next);
    const differs = text !== previous;
    changed ||= differs;
    recordClassification(
      sql,
      id,
      GALLERY_TAXONOMY_VERSION,
      text,
      differs
        ? [
            ...(next.function ? [next.function] : []).map((concept) => ({
              kind: "function" as const,
              concept,
            })),
            ...next.implementations.map((concept) => ({
              kind: "implementation" as const,
              concept,
            })),
            ...next.attributes.map((concept) => ({
              kind: "attribute" as const,
              concept,
            })),
          ]
        : undefined,
    );
  }
  if (changed) {
    sql.exec(
      "UPDATE gallery_search_revision SET revision=revision+1 WHERE id=1",
    );
    sql.exec("UPDATE gallery_wall_revision SET revision=revision+1 WHERE id=1");
  }
  return pending.length;
}

/**
 * Replica replacement deletes then inserts one publication in one
 * transaction, which drops its classification. When the incoming row keeps
 * the inputs (tags, platform classification, status), put the classification
 * back after the insert, so an unrelated replicated change (a pin, a card)
 * neither reclassifies nor advances the search revision.
 */
export function retainClassificationOnReplica(
  sql: Sql,
  id: string,
  incoming: Readonly<Record<string, string | number | null>>,
): (() => void) | undefined {
  const kept = sql
    .exec<{ classification: string; version: number }>(
      `SELECT c.classification,c.version FROM gallery_classification c
       JOIN gallery_entries e ON e.id=c.id
       WHERE c.id=? AND c.pending=0 AND e.tags IS ? AND e.classification_json IS ? AND e.status IS ?`,
      id,
      incoming.tags ?? null,
      incoming.classification_json ?? null,
      incoming.status ?? null,
    )
    .toArray()[0];
  if (!kept) return undefined;
  const concepts = sql
    .exec<ConceptRow>(
      "SELECT kind,concept FROM gallery_classification_concepts WHERE id=?",
      id,
    )
    .toArray();
  return () =>
    recordClassification(sql, id, kept.version, kept.classification, concepts);
}

/**
 * What `classificationOf` reads, from any read of `gallery_entries e`: the
 * index's classification while current, and the platform classification a
 * pending entry is classified from with its tags (a seek on the card index,
 * whichever index the outer read uses).
 */
export const CLASSIFICATION_COLUMNS = `(SELECT classification FROM gallery_classification WHERE id=e.id AND pending=0) AS classification,
  (SELECT x.classification_json FROM gallery_entries x INDEXED BY idx_gallery_entries_card WHERE x.id=e.id) AS classification_json`;

/**
 * The narrowing a concept filter adds to a feed: entries whose classification
 * holds any of the named concepts of its kind. One binding at any size.
 */
export function conceptCondition(
  filter: GalleryConceptFilter,
  value: unknown,
): { sql: string; binding: string } | null {
  const ids = requestedGalleryConcepts(value);
  if (ids.length === 0) return null;
  const kind = CONCEPT_KIND[filter];
  return {
    sql: `e.id IN (SELECT c.id FROM gallery_classification_concepts c
      WHERE c.kind='${kind}' AND c.concept IN (SELECT value FROM json_each(?)))`,
    binding: JSON.stringify(ids),
  };
}

// Upgrades can install this index after the parent index. Leaving the choice
// to SQLite can make each facet or ID scan walk the Project and SVG columns.
export const WALL_METADATA =
  "gallery_entries e INDEXED BY idx_gallery_entries_feed_stats_wall";

/** How many entries the feed's conditions keep under each concept of a kind. */
export function conceptCounts(
  sql: SqlStorage,
  filter: GalleryConceptFilter,
  conditions: readonly string[],
  bindings: readonly (string | number)[],
): { id: string; count: number }[] {
  const kind = CONCEPT_KIND[filter];
  return sql
    .exec<{ id: string; count: number }>(
      `SELECT c.concept AS id, COUNT(*) AS count
       FROM gallery_classification_concepts c
       JOIN ${WALL_METADATA} ON e.id = c.id
       WHERE c.kind = '${kind}' AND ${conditions.join(" AND ")}
       GROUP BY c.concept`,
      ...bindings,
    )
    .toArray()
    .map((row) => ({ id: row.id, count: Number(row.count) }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id, "en"));
}
