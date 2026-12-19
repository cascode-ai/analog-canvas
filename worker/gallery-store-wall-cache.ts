import type { SqlStorage } from "./gallery-store";

// Columns read by feedConditions, contributorCounts and wallStatistics.
// Search-only words have their own revision. Ordering and card presentation
// are read live, never from the cached first-page aggregates.
const WALL_COLUMNS = [
  "id",
  "status",
  "owner_user_id",
  "author",
  "tags",
  "curation_json",
  "verified",
  "netlistable",
  "ai_generated",
  "parent_entry_id",
  "component_count",
  "open_circuit",
  "public_simulation",
  "simulation_check_json",
];

export function installWallRevisions(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS gallery_wall_revision (
    id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL
  )`);
  sql.exec("INSERT OR IGNORE INTO gallery_wall_revision VALUES (1,0)");
  // Losing public credit must evict a cached directory immediately, even
  // when the circuit itself has not changed. Mirror technicalReview and
  // activeReviews: a withdrawn replica suppresses other same-round passes.
  sql.exec(`CREATE TRIGGER IF NOT EXISTS credit_withdrawn_pass
    AFTER INSERT ON entry_reviews
    WHEN NEW.visibility='public' AND NEW.verdict='pass' AND NEW.inactive=1
    BEGIN UPDATE gallery_wall_revision SET revision=revision+1 WHERE id=1; END`);
  for (const event of [
    "DELETE",
    "UPDATE OF inactive,visibility,verdict,reviewer_id,entry_id",
  ]) {
    sql.exec(`CREATE TRIGGER IF NOT EXISTS credit_review_${event.split(" ")[0]}
      AFTER ${event} ON entry_reviews
      WHEN OLD.visibility='public' AND OLD.verdict IN ('issue','pass') AND OLD.inactive=0
      BEGIN UPDATE gallery_wall_revision SET revision=revision+1 WHERE id=1; END`);
  }
  const update = sql
    .exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='wall_gallery_entries_UPDATE'",
    )
    .toArray()[0]?.sql;
  if (update && !update.includes("open_circuit"))
    sql.exec("DROP TRIGGER wall_gallery_entries_UPDATE");
  // The same transaction advances the revision for local and replicated rows.
  for (const [table, columns] of [
    ["gallery_entries", WALL_COLUMNS],
    ["entry_references", ["entry_id"]],
  ] as const) {
    for (const event of ["INSERT", "DELETE", "UPDATE"]) {
      const changed =
        event === "UPDATE"
          ? `OF ${columns.join(",")} ON ${table} WHEN ${columns.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(" OR ")}`
          : `ON ${table}`;
      sql.exec(`CREATE TRIGGER IF NOT EXISTS wall_${table}_${event}
        AFTER ${event} ${changed} BEGIN
          UPDATE gallery_wall_revision SET revision=revision+1 WHERE id=1;
        END`);
    }
  }
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_gallery_likes_viewer ON gallery_likes(user_id,entry_id)",
  );
}

/**
 * Replica replacement deletes then inserts one publication and its reference
 * in one transaction. Keep the two local cache revisions if the final inputs
 * match. No reader sees the intermediate deletion. Backup and replication
 * positions are independent and always record the write.
 */
export function retainWallOnReplica(
  sql: { exec<T>(query: string, ...args: unknown[]): { toArray(): T[] } },
  id: string,
  incoming: Readonly<Record<string, string | number | null>>,
): (() => void) | undefined {
  // A replicated replacement can retain membership only when its drawing
  // and public test inputs match too. Restore the facts in this transaction.
  const projection = sql
    .exec<{ facts: string }>(
      `SELECT d.facts FROM gallery_discovery d
    JOIN gallery_entries e ON e.id=d.id WHERE d.id=? AND d.pending=0 AND e.project_text IS ?
    AND e.public_simulation IS ? AND e.hidden_readings IS ?
    AND (e.public_simulation IS NOT 1 OR (e.testbench_text IS ? AND e.simulation_check_json IS ?))`,
      id,
      incoming.project_text,
      incoming.public_simulation ?? null,
      incoming.hidden_readings ?? null,
      incoming.testbench_text ?? null,
      incoming.simulation_check_json ?? null,
    )
    .toArray()[0];
  const read = () =>
    sql
      .exec<Record<string, unknown> & { wall: number; search: number }>(
        `SELECT ${WALL_COLUMNS.join(",")}, name, description,
            EXISTS (SELECT 1 FROM entry_references WHERE entry_id=e.id) AS has_reference,
            (SELECT revision FROM gallery_wall_revision WHERE id=1) AS wall,
            (SELECT revision FROM gallery_search_revision WHERE id=1) AS search
       FROM gallery_entries e INDEXED BY idx_gallery_entries_card WHERE e.id=?`,
        id,
      )
      .toArray()[0];
  const before = read();
  if (!before) return undefined;
  const { wall, search, ...inputs } = before;
  return () => {
    const after = read();
    if (!after || Object.keys(inputs).some((key) => inputs[key] !== after[key]))
      return;
    sql.exec("UPDATE gallery_wall_revision SET revision=? WHERE id=1", wall);
    if (!projection) return;
    sql.exec(
      "UPDATE gallery_discovery SET facts=?,pending=0 WHERE id=?",
      projection.facts,
      id,
    );
    sql.exec(
      "UPDATE gallery_search_revision SET revision=? WHERE id=1",
      search,
    );
  };
}

export function wallStatisticsRevision(sql: SqlStorage): number {
  return sql
    .exec<{ revision: number }>(
      "SELECT revision FROM gallery_wall_revision WHERE id=1",
    )
    .one().revision;
}

/** Per-store answers bounded by revision, entry count and serialized size. */
export class GalleryRevisionCache<T> {
  private revision: number | string | undefined;
  private characters = 0;
  private readonly values = new Map<string, { value: T; characters: number }>();

  constructor(
    private readonly revisionOf: (sql: SqlStorage) => number | string,
    private readonly budget = 1_048_576,
  ) {}

  read(sql: SqlStorage, key: string, calculate: () => T): T {
    // A transaction-owned revision: a rolled-back write leaves it alone.
    const revision = this.revisionOf(sql);
    if (this.revision !== revision) {
      this.values.clear();
      this.characters = 0;
      this.revision = revision;
    }
    const known = this.values.get(key);
    if (known) {
      this.values.delete(key);
      this.values.set(key, known);
      return known.value;
    }
    const value = calculate();
    const characters =
      key.length +
      (typeof value === "string" ? value.length : JSON.stringify(value).length);
    // Bound both arbitrary filter combinations and unusually large aggregates.
    const { budget } = this;
    if (characters > budget) return value;
    while (this.values.size >= 128 || this.characters + characters > budget) {
      const oldest = this.values.keys().next().value!;
      this.characters -= this.values.get(oldest)!.characters;
      this.values.delete(oldest);
    }
    this.values.set(key, { value, characters });
    this.characters += characters;
    return value;
  }
}
