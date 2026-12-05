import { parseProject } from "@icm/project-protocol";
import { authorCard, authorFeature } from "./gallery-card-author";
import {
  deviceProcess,
  simulationCard,
  type GalleryCard,
} from "./gallery-card";
import type { EntryRow, SqlStorage } from "./gallery-store";
import { readSimulationCheck } from "./gallery-store-simulation-checks";
import { HAS_TESTBENCH, withTestbench } from "./gallery-testbench";

type Material = Pick<
  EntryRow,
  "project_text" | "testbench_text" | "simulation_check_json"
>;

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
}

function buildCard(
  sql: SqlStorage,
  id: string,
  description: string,
  sharedTestbench: boolean,
): GalleryCard | undefined {
  const author = authorCard(description);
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
  const pending = sql
    .exec<{ id: string }>(
      `SELECT id FROM gallery_card_cache WHERE pending>0 AND pending>=?
    ORDER BY pending DESC,id LIMIT ?`,
      includeHistorical ? 1 : 2,
      limit,
    )
    .toArray();
  for (const { id } of pending) {
    const row = sql
      .exec<{
        status: string;
        description: string;
        shared_tb: number;
        shared_check: number;
      }>(
        `SELECT status,description,
      CASE WHEN status='public' AND public_simulation=1 THEN ${HAS_TESTBENCH} ELSE 0 END AS shared_tb,
      (status='public' AND public_simulation=1 AND simulation_check_json IS NOT NULL) AS shared_check
      FROM gallery_entries WHERE id=?`,
        id,
      )
      .one();
    const card =
      row.status === "public"
        ? buildCard(sql, id, row.description, row.shared_tb === 1)
        : undefined;
    sql.exec(
      "UPDATE gallery_card_cache SET pending=0,card=?,materials=? WHERE id=?",
      card ? JSON.stringify(card) : null,
      Number(row.shared_tb === 1 || row.shared_check === 1),
      id,
    );
  }
  return pending.length;
}

/** A missing projection omits its lines until its writer or the scheduled pass fills it. */
export function publicCard(
  sql: SqlStorage,
  id: string,
): { card?: GalleryCard; hasSimulationMaterials?: true } {
  const cached = sql
    .exec<{ card: string | null; materials: number }>(
      "SELECT card,materials FROM gallery_card_cache WHERE id=?",
      id,
    )
    .toArray()[0];
  return {
    ...(cached?.card ? { card: JSON.parse(cached.card) as GalleryCard } : {}),
    ...(cached?.materials === 1 ? { hasSimulationMaterials: true } : {}),
  };
}
