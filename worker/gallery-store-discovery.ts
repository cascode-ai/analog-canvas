import { parseProject } from "@icm/project-protocol";
import { galleryHiddenReadingsOf } from "../apps/editor/src/gallery-hidden-readings";
import type { GalleryDiscovery } from "../apps/editor/src/gallery-search";
import { galleryDiscovery } from "./gallery-discovery";
import type { EntryRow, SqlStorage } from "./gallery-store";
import { readSimulationCheck } from "./gallery-store-simulation-checks";
import { withTestbench } from "./gallery-testbench";

// Only public rows. A change atomically removes the old facts before any
// reader can reuse them. Recent publications take precedence over history.
export function installDiscovery(sql: SqlStorage) {
  const installed = sql
    .exec(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='gallery_discovery'",
    )
    .toArray().length;
  sql.exec(`CREATE TABLE IF NOT EXISTS gallery_discovery(
 id TEXT PRIMARY KEY,pending INTEGER NOT NULL,facts TEXT) WITHOUT ROWID`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS discovery_pending ON gallery_discovery(pending DESC,id) WHERE pending>0",
  );
  for (const [name, event] of [
    ["insert", "INSERT"],
    [
      "update",
      "UPDATE OF id,status,project_text,testbench_text,public_simulation,simulation_check_json,hidden_readings",
    ],
    ["delete", "DELETE"],
  ])
    sql.exec(`CREATE TRIGGER IF NOT EXISTS discovery_${name} AFTER ${event} ON gallery_entries BEGIN
 ${name === "insert" ? "" : "DELETE FROM gallery_discovery WHERE id=OLD.id;"}
 ${name === "delete" ? "" : "INSERT OR REPLACE INTO gallery_discovery(id,pending) SELECT NEW.id,2 WHERE NEW.status='public';"}
 UPDATE gallery_search_revision SET revision=revision+1 WHERE id=1;
 END`);
  if (!installed)
    sql.exec(
      "INSERT INTO gallery_discovery(id,pending) SELECT id,1 FROM gallery_entries WHERE status='public'",
    );
}

export function refreshDiscovery(
  sql: SqlStorage,
  limit: number,
  historical = false,
) {
  const pending = sql
    .exec<{ id: string }>(
      "SELECT id FROM gallery_discovery WHERE pending>0 AND pending>=? ORDER BY pending DESC,id LIMIT ?",
      historical ? 1 : 2,
      limit,
    )
    .toArray();
  for (const { id } of pending) {
    const row = sql
      .exec<
        Pick<
          EntryRow,
          | "project_text"
          | "testbench_text"
          | "public_simulation"
          | "hidden_readings"
          | "simulation_check_json"
        >
      >(
        "SELECT project_text,testbench_text,public_simulation,hidden_readings,simulation_check_json FROM gallery_entries WHERE id=? AND status='public'",
        id,
      )
      .one();
    const shared = row.public_simulation === 1;
    let facts: GalleryDiscovery;
    try {
      const project = parseProject(
        shared
          ? withTestbench(row.project_text, row.testbench_text)
          : row.project_text,
      );
      facts = galleryDiscovery(
        project,
        shared,
        galleryHiddenReadingsOf(row.hidden_readings),
        shared ? readSimulationCheck(row.simulation_check_json) : null,
      );
    } catch {
      // A legacy drawing that cannot be opened supplies no searchable facts.
      facts = { process: [], devices: [], analyses: [], measurements: [] };
    }
    sql.exec(
      "UPDATE gallery_discovery SET pending=0,facts=? WHERE id=?",
      JSON.stringify(facts),
      id,
    );
  }
  if (pending.length)
    sql.exec(
      "UPDATE gallery_search_revision SET revision=revision+1 WHERE id=1",
    );
  return pending.length;
}

export function discoveryOf(facts: string | null): Partial<GalleryDiscovery> {
  return facts ? JSON.parse(facts) : {};
}
