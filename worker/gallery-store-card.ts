import { parseProject } from "@icm/project-protocol";
import { authorCard, authorFeature } from "./gallery-card-author";
import {
  deviceProcess,
  simulationCard,
  type GalleryCardFields,
  type GalleryCardProjection,
} from "./gallery-card";
import type { EntryRow, SqlStorage } from "./gallery-store";
import { readSimulationCheck } from "./gallery-store-simulation-checks";
import { HAS_TESTBENCH, withTestbench } from "./gallery-testbench";

type Material = Pick<
  EntryRow,
  "project_text" | "testbench_text" | "simulation_check_json"
>;

// A rollback can still create cards in the former format. Find them by their
// cached payload on startup without reading a drawing or hiding its materials.
const legacySimulationCard = `card IS NOT NULL
  AND json_extract(card,'$.source') IN ('measured','target')
  AND json_type(card,'$.metricReadings') IS NULL`;

/** The wall reads this compact local projection. A write or replica import invalidates it atomically. */
export function installGalleryCards(sql: SqlStorage): void {
  const installed = sql
    .exec(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='gallery_card_cache'",
    )
    .toArray().length;
  sql.exec(`CREATE TABLE IF NOT EXISTS gallery_card_cache (
    id TEXT PRIMARY KEY, pending INTEGER NOT NULL, card TEXT, materials INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_gallery_pending_cards ON gallery_card_cache(pending DESC,id) WHERE pending>0",
  );
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_gallery_legacy_simulation_cards
    ON gallery_card_cache(id) WHERE ${legacySimulationCard}`);
  sql.exec(`UPDATE gallery_card_cache SET pending=1,card=NULL
    WHERE ${legacySimulationCard}`);
  for (const [name, event] of [
    ["insert", "INSERT"],
    [
      "update",
      "UPDATE OF status, description, project_text, testbench_text, simulation_check_json, public_simulation",
    ],
  ]) {
    sql.exec(`CREATE TRIGGER IF NOT EXISTS gallery_card_${name} AFTER ${event} ON gallery_entries
      BEGIN INSERT OR REPLACE INTO gallery_card_cache(id,pending) VALUES (NEW.id,2); END`);
  }
  sql.exec(`CREATE TRIGGER IF NOT EXISTS gallery_card_delete AFTER DELETE ON gallery_entries
    BEGIN DELETE FROM gallery_card_cache WHERE id=OLD.id; END`);
  if (!installed) {
    sql.exec(`INSERT INTO gallery_card_cache(id,pending) SELECT id,1 FROM gallery_entries
      WHERE status='public' AND (description<>'' OR public_simulation=1)`);
  }
}

function buildCard(
  sql: SqlStorage,
  id: string,
  description: string,
  sharedTestbench: boolean,
  author: GalleryCardProjection | undefined,
): GalleryCardProjection | undefined {
  const feature = authorFeature(description);
  let card = author;
  if (sharedTestbench || author) {
    const material = sql
      .exec<Material>(
        `SELECT project_text,
      CASE WHEN ? THEN testbench_text END AS testbench_text,
      CASE WHEN ? THEN simulation_check_json END AS simulation_check_json
      FROM gallery_entries WHERE id=?`,
        Number(sharedTestbench),
        Number(sharedTestbench),
        id,
      )
      .one();
    try {
      const project = parseProject(
        withTestbench(material.project_text, material.testbench_text),
      );
      if (sharedTestbench)
        card =
          simulationCard(
            project,
            readSimulationCheck(material.simulation_check_json),
          ) ?? author;
      if (card?.source === "author") {
        const process = deviceProcess(project, [project.topDocumentId]);
        if (process) card.conditions.unshift(process);
      }
    } catch {
      // Public author text can still describe drawings from an older serializer.
    }
  }
  if (feature)
    return {
      ...(card ?? { source: "author", metrics: [], conditions: [] }),
      feature,
    };
  return card;
}

export function refreshGalleryCards(
  sql: SqlStorage,
  limit: number,
  includeHistorical = false,
): number {
  // The historical pass may scan eight batches of bounded public descriptions.
  // A shared entry or a named author metric still consumes one full drawing slot.
  const pending = sql
    .exec<{ id: string; description: string | null; shared: number }>(
      `SELECT c.id, CASE WHEN e.status='public' THEN e.description END AS description,
      (e.status='public' AND e.public_simulation IS 1) AS shared
     FROM gallery_card_cache c CROSS JOIN gallery_entries e INDEXED BY idx_gallery_entries_card ON e.id=c.id
     WHERE c.pending>0 AND c.pending>=? ORDER BY c.pending DESC,c.id LIMIT ?`,
      includeHistorical ? 1 : 2,
      includeHistorical ? limit * 8 : limit,
    )
    .toArray();
  const empty: string[] = [];
  let drawings = 0;
  let updated = 0;
  for (const { id, description, shared } of pending) {
    const author = description ? authorCard(description) : undefined;
    if (shared || author) {
      if (drawings === limit) break;
      drawings++;
    }
    const material = shared
      ? sql
          .exec<{ tb: number; has_check: number }>(
            `SELECT ${HAS_TESTBENCH} AS tb, simulation_check_json IS NOT NULL AS has_check
       FROM gallery_entries WHERE id=?`,
            id,
          )
          .one()
      : undefined;
    const card =
      description !== null
        ? buildCard(sql, id, description, material?.tb === 1, author)
        : undefined;
    const hasMaterials = material?.tb === 1 || material?.has_check === 1;
    if (card || hasMaterials) {
      sql.exec(
        "UPDATE gallery_card_cache SET pending=0,card=?,materials=? WHERE id=?",
        card ? JSON.stringify(card) : null,
        Number(hasMaterials),
        id,
      );
    } else {
      empty.push(id);
    }
    updated++;
  }
  if (empty.length)
    sql.exec(
      "UPDATE gallery_card_cache SET pending=0,card=NULL,materials=0 WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify(empty),
    );
  return updated;
}

/** A missing projection omits its lines until its writer or the scheduled pass fills it. */
export function publicCard(
  sql: SqlStorage,
  id: string,
): GalleryCardFields & { hasSimulationMaterials?: true } {
  const cached = sql
    .exec<{ card: string | null; materials: number }>(
      "SELECT card,materials FROM gallery_card_cache WHERE id=?",
      id,
    )
    .toArray()[0];
  const materials =
    cached?.materials === 1 ? { hasSimulationMaterials: true as const } : {};
  if (!cached?.card) return materials;
  const { metricReadings, ...card } = JSON.parse(
    cached.card,
  ) as GalleryCardProjection;
  // The Agent's published card schema also serves already-open editor tabs.
  return {
    ...materials,
    card,
    ...(metricReadings ? { cardReadings: metricReadings } : {}),
  };
}
