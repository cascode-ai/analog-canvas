import {
  galleryHiddenReadingsOf,
  withoutHiddenReadings,
} from "../apps/editor/src/gallery-hidden-readings";
import type { GalleryCardFields, GalleryCardProjection } from "./gallery-card";
import { installGalleryCardModels } from "./gallery-store-card-model";
import type { SqlStorage } from "./gallery-store";
import { HAS_TESTBENCH } from "./gallery-testbench";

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
  installGalleryCardModels(sql);
}

export function refreshGalleryCards(
  sql: SqlStorage,
  limit: number,
  includeHistorical = false,
): number {
  // The historical pass may scan eight batches of bounded public descriptions.
  // Only shared simulation materials consume a full drawing slot.
  const pending = sql
    .exec<{ id: string; shared: number }>(
      `SELECT c.id,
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
  for (const { id, shared } of pending) {
    if (shared) {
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
    const hasMaterials = material?.tb === 1 || material?.has_check === 1;
    if (hasMaterials) {
      sql.exec(
        "UPDATE gallery_card_cache SET pending=0,card=NULL,materials=1 WHERE id=?",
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

/**
 * A missing projection omits its lines until its writer or the scheduled pass
 * fills it. What a maintainer hid (`hidden_readings`) is left out here, as
 * read, so no rewrite of the card brings it back.
 */
export function publicCard(
  sql: SqlStorage,
  id: string,
  hiddenReadings: string | null | undefined,
): GalleryCardFields & { hasSimulationMaterials?: true } {
  const cached = sql
    .exec<{ card: string | null; materials: number; ready: number }>(
      `SELECT m.card,c.materials,(m.id IS NOT NULL) AS ready
        FROM (SELECT ? AS id) e
        LEFT JOIN gallery_card_cache c ON c.id=e.id
        LEFT JOIN gallery_card_summaries m ON m.id=e.id AND m.ready_at IS NULL`,
      id,
    )
    .toArray()[0];
  const flags = {
    ...(cached?.materials === 1
      ? { hasSimulationMaterials: true as const }
      : {}),
    ...(cached?.ready === 1 ? { cardSummaryReady: true as const } : {}),
  };
  if (!cached?.card) return flags;
  const { metricReadings, ...card } = JSON.parse(
    cached.card,
  ) as GalleryCardProjection;
  // The Agent's published card schema also serves already-open editor tabs.
  return withoutHiddenReadings(
    {
      ...flags,
      card,
      ...(metricReadings ? { cardReadings: metricReadings } : {}),
    },
    galleryHiddenReadingsOf(hiddenReadings),
  );
}
