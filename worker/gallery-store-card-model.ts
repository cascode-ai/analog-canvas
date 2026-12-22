import { parseProject } from "@icm/project-protocol";
import { simulationCardEvidence } from "./gallery-card";
import {
  checkedGalleryCard,
  galleryCardEvidenceDigest,
  type GalleryCardEvidence,
  type GalleryCardModel,
} from "./gallery-card-model";
import {
  GALLERY_MAX_DESCRIPTION_LENGTH,
  isRecord,
  type EntryRow,
  type SqlStorage,
} from "./gallery-store";
import { readSimulationCheck } from "./gallery-store-simulation-checks";
import { HAS_TESTBENCH, withTestbench } from "./gallery-testbench";

const initialAcceptanceEntries = ["edrqwavbab", "dz689bvy2n"] as const;
const OUTPUT_MIGRATION = "2026-12-06-gallery-card-literal-evidence";
const AHUJA_WORKING_POINT = {
  id: "947zh4nn9r",
  digest: "47ca0a63c7e5094486a6c4bcdfdc43e33505c70220cd1315baa6afb6c0c0b351",
  conditions: ["5 pF", "tt", "27 °C"],
};

const hasEvidence = (
  row: string,
) => `(${row}.description <> '' OR (${row}.public_simulation IS 1
  AND (${row}.testbench_text IS NOT NULL OR ${row}.simulation_check_json IS NOT NULL)))`;

export function installGalleryCardModels(sql: SqlStorage): void {
  const installed =
    sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='gallery_card_summaries'",
      )
      .toArray().length > 0;
  sql.exec(`CREATE TABLE IF NOT EXISTS gallery_card_summaries (
    id TEXT PRIMARY KEY, generation TEXT NOT NULL, priority INTEGER NOT NULL,
    ready_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
    legacy INTEGER NOT NULL DEFAULT 0, card TEXT, proof TEXT, evidence_digest TEXT
  ) WITHOUT ROWID`);
  if (
    installed &&
    !sql
      .exec<{ name: string }>("PRAGMA table_info(gallery_card_summaries)")
      .toArray()
      .some(({ name }) => name === "evidence_digest")
  ) {
    sql.exec(
      "ALTER TABLE gallery_card_summaries ADD COLUMN evidence_digest TEXT",
    );
    sql.exec(
      "UPDATE gallery_card_summaries SET ready_at=0,attempts=0 WHERE ready_at IS NOT NULL",
    );
  }
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_gallery_card_summary_queue
    ON gallery_card_summaries(priority,ready_at,id) WHERE ready_at IS NOT NULL`);
  if (!installed) {
    // Start with the release's MDAC and SAR ADC checks, then the old author cards.
    sql.exec(
      `INSERT INTO gallery_card_summaries(id,generation,priority,ready_at,legacy)
      SELECT e.id, lower(hex(randomblob(16))),
        CASE WHEN e.id IN (?,?) THEN 0
             WHEN json_extract(c.card,'$.source')='author' THEN 1
             WHEN e.public_simulation IS 1 AND (e.testbench_text IS NOT NULL OR c.materials=1) THEN 2
             WHEN e.description GLOB '*[0-9]*' THEN 3 ELSE 4 END,
        0, CASE WHEN json_extract(c.card,'$.source')='author' THEN 1 ELSE 0 END
      FROM gallery_entries e LEFT JOIN gallery_card_cache c ON c.id=e.id
      WHERE e.status='public' AND (${hasEvidence("e")} OR c.materials=1 OR
        (c.pending>0 AND e.public_simulation IS 1) OR json_extract(c.card,'$.source')='author')`,
      ...initialAcceptanceEntries,
    );
  }
  const outputMigrated = sql
    .exec("SELECT 1 FROM data_migrations WHERE id=?", OUTPUT_MIGRATION)
    .toArray().length;
  if (!outputMigrated) {
    if (installed)
      sql.exec(
        `UPDATE gallery_card_summaries SET generation=lower(hex(randomblob(16))),
          priority=CASE WHEN id IN (?,?) THEN 0 WHEN legacy=1 THEN 1 ELSE priority END,
          ready_at=0,attempts=0,card=NULL,proof=NULL
          WHERE card IS NULL OR json_array_length(card,'$.metrics')=0 OR id IN (?,?)`,
        ...initialAcceptanceEntries,
        ...initialAcceptanceEntries,
      );
    sql.exec(
      "INSERT INTO data_migrations(id,applied_at) VALUES (?,?)",
      OUTPUT_MIGRATION,
      new Date().toISOString(),
    );
  }
  if (
    sql
      .exec(
        "INSERT INTO data_migrations(id,applied_at) VALUES ('2026-12-22-author-metrics',?) ON CONFLICT(id) DO NOTHING RETURNING id",
        new Date().toISOString(),
      )
      .toArray().length &&
    installed
  )
    repairAuthorCards(sql);
  for (const [name, event, guard] of [
    ["insert", "INSERT", ""],
    [
      "update",
      "UPDATE OF status, name, description, project_text, testbench_text, simulation_check_json, public_simulation",
      `WHEN OLD.status IS NOT NEW.status OR OLD.name IS NOT NEW.name OR
        OLD.description IS NOT NEW.description OR OLD.project_text IS NOT NEW.project_text OR
        OLD.public_simulation IS NOT NEW.public_simulation OR
        (NEW.public_simulation IS 1 AND (OLD.testbench_text IS NOT NEW.testbench_text OR
          OLD.simulation_check_json IS NOT NEW.simulation_check_json))`,
    ],
  ] as const) {
    sql.exec(`CREATE TRIGGER IF NOT EXISTS gallery_card_model_${name}
      AFTER ${event} ON gallery_entries ${guard} BEGIN
        DELETE FROM gallery_card_summaries WHERE id=NEW.id AND NEW.status<>'public';
        INSERT INTO gallery_card_summaries(id,generation,priority,ready_at)
          SELECT NEW.id, lower(hex(randomblob(16))), 0, 0
          WHERE NEW.status='public' AND (${hasEvidence("NEW")} OR
            EXISTS(SELECT 1 FROM gallery_card_summaries WHERE id=NEW.id))
        ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,priority=0,
          ready_at=0,attempts=0,card=NULL,proof=NULL;
      END`);
  }
  sql.exec(`CREATE TRIGGER IF NOT EXISTS gallery_card_model_delete AFTER DELETE ON gallery_entries
    BEGIN DELETE FROM gallery_card_summaries WHERE id=OLD.id; END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS gallery_card_model_generation
    AFTER UPDATE OF generation ON gallery_card_summaries
    WHEN OLD.generation IS NOT NEW.generation AND NEW.evidence_digest IS NOT NULL
    BEGIN
      UPDATE gallery_card_summaries SET evidence_digest=NULL WHERE id=NEW.id;
    END`);
}

function recheckAuthorProof(
  row: { name: string; description: string },
  proof: unknown,
) {
  return checkedGalleryCard(
    {
      publication: row.name,
      description: row.description.slice(0, GALLERY_MAX_DESCRIPTION_LENGTH),
      structured: [],
    },
    proof,
  );
}

/** Rebuild only affected display projections. Keep the original proof for replay and recovery. */
function repairAuthorCards(sql: SqlStorage) {
  let cursor = "";
  for (;;) {
    const rows = sql
      .exec<{
        id: string;
        name: string;
        description: string;
        proof: string;
        metrics: string;
      }>(
        `SELECT m.id,e.name,e.description,m.proof,json_extract(m.card,'$.metrics') AS metrics
       FROM gallery_card_summaries m JOIN gallery_entries e ON e.id=m.id
       WHERE m.id>? AND m.ready_at IS NULL AND e.status='public' AND json_valid(m.proof)
         AND json_extract(m.card,'$.source')='author' AND json_array_length(m.card,'$.metrics')>0
       ORDER BY m.id LIMIT 64`,
        cursor,
      )
      .toArray();
    if (!rows.length) return;
    for (const row of rows) {
      cursor = row.id;
      const checked = recheckAuthorProof(row, JSON.parse(row.proof));
      if (
        checked &&
        JSON.stringify(checked.card?.metrics ?? []) !== row.metrics
      ) {
        sql.exec(
          "UPDATE gallery_card_summaries SET card=? WHERE id=?",
          checked.card ? JSON.stringify(checked.card) : null,
          row.id,
        );
      }
    }
  }
}

/** Restore the local projection after a replica replaces the publication in its transaction. */
export function retainGalleryCardOnReplica(
  sql: {
    exec<T>(query: string, ...bindings: unknown[]): { toArray(): T[] };
  },
  id: string,
  incoming: Readonly<Record<string, string | number | null>>,
): (() => void) | undefined {
  if (incoming.status !== "public") return undefined;
  const saved = sql
    .exec<{
      generation: string;
      priority: number;
      ready_at: number | null;
      attempts: number;
      legacy: number;
      card: string | null;
      proof: string | null;
      evidence_digest: string | null;
      matches: number;
    }>(
      `SELECT m.*, (e.name IS ? AND e.description IS ? AND e.project_text IS ?
        AND e.public_simulation IS ? AND (e.public_simulation IS NOT 1 OR
          (e.testbench_text IS ? AND e.simulation_check_json IS ?))) AS matches
      FROM gallery_card_summaries m JOIN gallery_entries e ON e.id=m.id
      WHERE m.id=? AND e.status='public'`,
      incoming.name,
      incoming.description,
      incoming.project_text,
      incoming.public_simulation ?? null,
      incoming.testbench_text ?? null,
      incoming.simulation_check_json ?? null,
      id,
    )
    .toArray()[0];
  if (!saved) return undefined;
  if (saved.matches) {
    return () => {
      sql.exec(
        `INSERT OR REPLACE INTO gallery_card_summaries
        (id,generation,priority,ready_at,attempts,legacy,card,proof,evidence_digest)
        VALUES (?,?,?,?,?,?,?,?,?)`,
        id,
        saved.generation,
        saved.priority,
        saved.ready_at,
        saved.attempts,
        saved.legacy,
        saved.card,
        saved.proof,
        saved.evidence_digest,
      );
    };
  }
  if (saved.legacy) {
    return () => {
      sql.exec(
        `INSERT INTO gallery_card_summaries (id,generation,priority,ready_at,legacy)
        VALUES (?,lower(hex(randomblob(16))),0,0,1)
        ON CONFLICT(id) DO UPDATE SET legacy=1`,
        id,
      );
    };
  }
  return undefined;
}

export function currentGalleryCardEvidence(
  sql: SqlStorage,
  id: string,
): GalleryCardEvidence | undefined {
  const entry = sql
    .exec<{
      name: string;
      description: string;
      sharing: number;
    }>(
      `SELECT name,description,public_simulation IS 1 AS sharing FROM gallery_entries
      INDEXED BY idx_gallery_entries_card WHERE id=? AND status='public'`,
      id,
    )
    .toArray()[0];
  if (!entry) return undefined;
  const evidence: GalleryCardEvidence = {
    publication: entry.name,
    description: entry.description.slice(0, GALLERY_MAX_DESCRIPTION_LENGTH),
    structured: [],
  };
  if (!entry.sharing) return evidence;
  const material = sql
    .exec<
      Pick<
        EntryRow,
        "project_text" | "testbench_text" | "simulation_check_json"
      >
    >(
      `SELECT project_text,testbench_text,simulation_check_json FROM gallery_entries
      WHERE id=? AND status='public' AND public_simulation IS 1 AND ${HAS_TESTBENCH}`,
      id,
    )
    .toArray()[0];
  if (!material) return evidence;
  try {
    const project = parseProject(
      withTestbench(material.project_text, material.testbench_text),
    );
    evidence.topCell = project.topDocumentId;
    const readings = simulationCardEvidence(
      project,
      readSimulationCheck(material.simulation_check_json),
    );
    evidence.structured = [
      ...readings.filter(({ source }) => source === "measured").slice(0, 16),
      ...readings.filter(({ source }) => source === "target").slice(0, 8),
    ];
  } catch {
    // Legacy project formats can still have usable public author evidence.
  }
  return evidence;
}

/** Return only already checked selections from the matching public generation. */
export function savedGalleryCardAnswer(
  sql: SqlStorage,
  id: string,
  digest: string,
): Response {
  const saved = sql
    .exec<{
      evidence_digest: string | null;
      proof: string | null;
      name: string;
      description: string;
    }>(
      `SELECT m.evidence_digest,m.proof,e.name,e.description FROM gallery_card_summaries m
      JOIN gallery_entries e ON e.id=m.id
      WHERE m.id=? AND m.ready_at IS NULL AND e.status='public'`,
      id,
    )
    .toArray()[0];
  if (!saved?.evidence_digest || !saved.proof)
    return new Response(null, { status: 404 });
  if (saved.evidence_digest !== digest)
    return new Response(null, { status: 409 });
  const proof: unknown = JSON.parse(saved.proof);
  if (!isRecord(proof) || !Array.isArray(proof.readings))
    return new Response(null, { status: 404 });
  // A peer must not import an attribution removed from the local projection.
  if (
    proof.readings.some(
      (item: unknown) => isRecord(item) && item.source === "author",
    )
  ) {
    const checked = recheckAuthorProof(saved, proof);
    return checked
      ? Response.json(checked.proof)
      : new Response(null, { status: 404 });
  }
  return Response.json({
    readings: proof.readings.flatMap<Record<string, unknown>>((reading) => {
      if (!isRecord(reading)) return [];
      if (reading.source === "measured" || reading.source === "target")
        return [{ source: "structured", id: reading.id }];
      return [];
    }),
    process: proof.process,
    feature: proof.feature,
  });
}

export function migrateNativeGalleryCardJobs(sql: SqlStorage): void {
  const switched = sql
    .exec(
      `INSERT INTO data_migrations(id,applied_at) VALUES ('gallery-card-native-carrier',?)
      ON CONFLICT(id) DO NOTHING RETURNING id`,
      new Date().toISOString(),
    )
    .toArray().length;
  if (switched)
    sql.exec(`UPDATE gallery_card_summaries SET generation=lower(hex(randomblob(16))),
      ready_at=0,attempts=0,proof=NULL WHERE ready_at IS NOT NULL OR card IS NULL`);
}

export function requeueAhujaWorkingPoint(sql: SqlStorage): void {
  const migration = sql
    .exec(
      `INSERT INTO data_migrations(id,applied_at) VALUES ('2026-12-06-ahuja-focused-working-point',?)
      ON CONFLICT(id) DO NOTHING RETURNING id`,
      new Date().toISOString(),
    )
    .toArray();
  if (!migration.length) return;
  // Retain the earlier proof privately so a late replica receipt cannot end
  // this job without any working points. A publication edit clears the proof.
  sql.exec(
    `UPDATE gallery_card_summaries SET generation=lower(hex(randomblob(16))),
      priority=0,ready_at=0,attempts=0,card=NULL,evidence_digest=NULL
    WHERE id=? AND (
      (ready_at IS NOT NULL AND proof IS NOT NULL) OR (
        evidence_digest=? AND ready_at IS NULL
        AND json_extract(card,'$.source')='author'
        AND json_array_length(card,'$.conditions')=0
        AND json_array_length(proof,'$.readings')>0
        AND NOT EXISTS (
          SELECT 1 FROM json_each(proof,'$.readings')
          WHERE json_array_length(value,'$.conditions')>0
        )
      )
    )
      AND EXISTS (SELECT 1 FROM gallery_entries WHERE id=? AND status='public')`,
    AHUJA_WORKING_POINT.id,
    AHUJA_WORKING_POINT.digest,
    AHUJA_WORKING_POINT.id,
  );
}

function completesWorkingPointRepair(
  checked: NonNullable<ReturnType<typeof checkedGalleryCard>>,
  previousProof: string | null,
): boolean {
  if (previousProof === null) return true;
  const previous: unknown = JSON.parse(previousProof);
  if (!isRecord(previous) || !Array.isArray(previous.readings)) return false;
  const card = checked.card;
  if (
    card?.source !== "author" ||
    checked.proof.process !== undefined ||
    card.conditions.length !== AHUJA_WORKING_POINT.conditions.length ||
    !AHUJA_WORKING_POINT.conditions.every((condition) =>
      card.conditions.includes(condition),
    )
  )
    return false;
  return (
    previous.readings.length > 0 &&
    previous.readings.length === checked.proof.readings.length &&
    previous.readings.every(
      (original: unknown) =>
        isRecord(original) &&
        checked.proof.readings.some(
          (reading) =>
            reading.source === "author" &&
            reading.value === original.value &&
            reading.unit === original.unit &&
            reading.conditions.length === card.conditions.length,
        ),
    )
  );
}

export function galleryCardCoverage(sql: SqlStorage): Response {
  const now = Date.now();
  const counts = sql
    .exec(
      `WITH cards AS (
      SELECT m.id, m.ready_at, CASE
        WHEN ${hasEvidence("e")} THEN 1
        WHEN e.public_simulation IS 1 THEN ${HAS_TESTBENCH}
        ELSE 0 END AS available
      FROM gallery_entries e LEFT JOIN gallery_card_summaries m ON m.id=e.id
      WHERE e.status='public'
    )
    SELECT COUNT(*) AS publicEntries,
      COUNT(*) FILTER (WHERE available AND id IS NOT NULL AND ready_at IS NULL) AS evaluated,
      COUNT(*) FILTER (WHERE available AND ready_at<=?) AS queued,
      COUNT(*) FILTER (WHERE available AND ready_at>?) AS retrying,
      COUNT(*) FILTER (WHERE available AND id IS NULL) AS eligibleWithoutJob,
      COUNT(*) FILTER (WHERE NOT available) AS skipped
    FROM cards`,
      now,
      now,
    )
    .one();
  return Response.json(counts);
}

export function galleryCardReplicaJobs(sql: SqlStorage): Response {
  const pending = sql
    .exec<{ id: string }>(
      `SELECT id FROM gallery_card_summaries WHERE ready_at IS NOT NULL AND ready_at<=?
      ORDER BY priority,ready_at,id LIMIT 48`,
      Date.now(),
    )
    .toArray();
  return Response.json({
    jobs: pending.flatMap(({ id }) => {
      const evidence = currentGalleryCardEvidence(sql, id);
      return evidence
        ? [{ entryId: id, digest: galleryCardEvidenceDigest(evidence) }]
        : [];
    }),
  });
}

export function storeGalleryCardReceipt(
  sql: SqlStorage,
  body: Record<string, unknown>,
): Response {
  const { entryId, digest, selection } = body;
  if (typeof entryId !== "string" || typeof digest !== "string")
    return new Response(null, { status: 400 });
  const evidence = currentGalleryCardEvidence(sql, entryId);
  if (!evidence || galleryCardEvidenceDigest(evidence) !== digest)
    return new Response(null, { status: 409 });
  const job = sql
    .exec<{ generation: string; attempts: number; proof: string | null }>(
      `SELECT generation,attempts,proof
      FROM gallery_card_summaries WHERE id=? AND ready_at IS NOT NULL`,
      entryId,
    )
    .toArray()[0];
  if (!job) return Response.json({ saved: false });
  if (selection === null) {
    deferGalleryCard(sql, entryId, job.generation, job.attempts);
    return Response.json({ saved: false }, { status: 202 });
  }
  const checked = checkedGalleryCard(evidence, selection);
  if (
    !checked ||
    !isRecord(selection) ||
    !Array.isArray(selection.readings) ||
    checked.proof.readings.length !== selection.readings.length
  ) {
    deferGalleryCard(sql, entryId, job.generation, job.attempts);
    return new Response(null, { status: 422 });
  }
  if (!completesWorkingPointRepair(checked, job.proof)) {
    deferGalleryCard(sql, entryId, job.generation, job.attempts);
    return Response.json({ saved: false }, { status: 202 });
  }
  const saved = saveGalleryCard(sql, entryId, job.generation, digest, checked);
  return Response.json({ saved: saved === 1 });
}

function saveGalleryCard(
  sql: SqlStorage,
  id: string,
  generation: string,
  digest: string,
  result: NonNullable<ReturnType<typeof checkedGalleryCard>>,
): number {
  return sql
    .exec(
      `UPDATE gallery_card_summaries SET ready_at=NULL,card=?,proof=?,evidence_digest=?
    WHERE id=? AND generation=? AND ready_at IS NOT NULL RETURNING id`,
      result.card ? JSON.stringify(result.card) : null,
      JSON.stringify(result.proof),
      digest,
      id,
      generation,
    )
    .toArray().length;
}

function deferGalleryCard(
  sql: SqlStorage,
  id: string,
  generation: string,
  attempts: number,
): number {
  const delay = Math.min(60 * 60_000, 60_000 * 2 ** Math.min(attempts, 6));
  return sql
    .exec(
      `UPDATE gallery_card_summaries SET ready_at=?,attempts=attempts+1
      WHERE id=? AND generation=? AND ready_at IS NOT NULL RETURNING id`,
      Date.now() + delay,
      id,
      generation,
    )
    .toArray().length;
}

export async function refreshGalleryCardModels(
  sql: SqlStorage,
  model: GalleryCardModel,
  limit: number,
  historical: boolean,
) {
  const now = Date.now();
  if (historical) {
    const unsigned = sql
      .exec<{ id: string }>(
        `SELECT id FROM gallery_card_summaries
        WHERE ready_at IS NULL AND evidence_digest IS NULL AND proof IS NOT NULL
        ORDER BY CASE WHEN id IN (?,?) THEN 0 WHEN legacy=1 THEN 1 ELSE 2 END,
          priority,id LIMIT 48`,
        ...initialAcceptanceEntries,
      )
      .toArray();
    for (const { id } of unsigned) {
      const evidence = currentGalleryCardEvidence(sql, id);
      if (evidence)
        sql.exec(
          "UPDATE gallery_card_summaries SET evidence_digest=? WHERE id=?",
          galleryCardEvidenceDigest(evidence),
          id,
        );
    }
  }
  const jobs = sql
    .exec<{
      id: string;
      generation: string;
      attempts: number;
      proof: string | null;
    }>(
      `SELECT id,generation,attempts,proof
      FROM gallery_card_summaries
      WHERE ready_at IS NOT NULL AND ready_at<=? AND priority<=?
      ORDER BY priority,ready_at,id LIMIT ?`,
      now,
      historical ? 4 : 0,
      limit,
    )
    .toArray();
  let saved = 0;
  let retrying = 0;
  // Keep inference and project parsing bounded on each store.
  for (
    let offset = 0;
    offset < jobs.length && (offset === 0 || Date.now() - now < 75_000);
    offset += 6
  ) {
    await Promise.all(
      jobs
        .slice(offset, offset + 6)
        .map(async ({ id, generation, attempts, proof }) => {
          const current =
            sql
              .exec(
                "SELECT 1 FROM gallery_card_summaries WHERE id=? AND generation=? AND ready_at IS NOT NULL",
                id,
                generation,
              )
              .toArray().length > 0;
          if (!current) return;
          const evidence = currentGalleryCardEvidence(sql, id);
          if (!evidence) return;
          try {
            const output =
              evidence.structured.length || evidence.description.trim()
                ? await model(evidence, id, proof ?? undefined)
                : { readings: [] };
            const checked = checkedGalleryCard(evidence, output);
            if (!checked || !completesWorkingPointRepair(checked, proof))
              throw new Error("Invalid Gallery model output");
            saved += saveGalleryCard(
              sql,
              id,
              generation,
              galleryCardEvidenceDigest(evidence),
              checked,
            );
          } catch {
            retrying += deferGalleryCard(sql, id, generation, attempts);
          }
        }),
    );
  }
  const legacy = historical
    ? sql
        .exec<{ candidates: number; completed: number; withCard: number }>(
          `SELECT COUNT(*) AS candidates,
            COUNT(*) FILTER (WHERE ready_at IS NULL) AS completed,
            COUNT(card) AS withCard FROM gallery_card_summaries WHERE legacy=1`,
        )
        .one()
    : undefined;
  return { saved, retrying, legacy };
}
