import type { EntryRow, SqlStorage } from "./gallery-store";
import { grantLedger, rightsOf } from "./open-circuit";
import { withTestbench, withoutTestbench } from "./gallery-testbench";

export type GalleryOrigin = {
  kind: "branch" | "cell";
  entryId: string;
  revisionId: string;
  contributor: string;
};

export function copyEntry(sql: SqlStorage, body: Record<string, unknown>) {
  const { kind, revisionId, userId, id } = body;
  if (
    (kind !== "branch" && kind !== "cell") ||
    typeof id !== "string" ||
    typeof revisionId !== "string" ||
    typeof userId !== "string"
  )
    return Response.json({ error: "invalid-copy" }, { status: 400 });
  const current = sql
    .exec<EntryRow>(
      "SELECT * FROM gallery_entries WHERE id=? AND status='public'",
      id,
    )
    .toArray()[0];
  const row =
    current && body.versionId !== undefined
      ? typeof body.versionId === "string"
        ? sql
            .exec<EntryRow>(
              "SELECT * FROM gallery_entry_versions WHERE entry_id=? AND id=?",
              id,
              body.versionId,
            )
            .toArray()[0]
        : undefined
      : current;
  const rights = rightsOf(row?.open_circuit);
  if (
    !row ||
    !("revision" in rights) ||
    !rights.scope.includes("drawing") ||
    rights.revision !== revisionId
  )
    return Response.json({ error: "revision-unavailable" }, { status: 404 });
  const source: GalleryOrigin = {
    kind,
    entryId: id,
    revisionId,
    contributor: rights.drawing?.author ?? rights.author,
  };
  const receipt = crypto.randomUUID();
  sql.exec("DELETE FROM gallery_copies WHERE expires<=?", Date.now());
  sql.exec(
    "INSERT INTO gallery_copies VALUES(?,?,?,?)",
    receipt,
    userId,
    JSON.stringify(source),
    Date.now() + 30 * 86400000,
  );
  return Response.json(
    {
      receipt,
      entry: {
        revisionId,
        rights,
        publicSimulation:
          body.versionId === undefined && current?.public_simulation === 1,
      },
      projectText:
        body.versionId === undefined && current?.public_simulation === 1
          ? withTestbench(row.project_text, row.testbench_text)
          : withoutTestbench(row.project_text),
    },
    { headers: { "cache-control": "no-store" } },
  );
}

export function confirmedSources(
  sql: SqlStorage,
  body: Record<string, unknown>,
) {
  const receipts = body.sourceReceipts;
  if (receipts === undefined) return [];
  if (!Array.isArray(receipts) || receipts.length > 64) return null;
  const sources: GalleryOrigin[] = [];
  for (const receipt of new Set(receipts)) {
    if (typeof receipt !== "string") return null;
    const row = sql
      .exec<{ source: string }>(
        "SELECT source FROM gallery_copies WHERE receipt=? AND user_id=? AND expires>?",
        receipt,
        String(body.userId),
        Date.now(),
      )
      .toArray()[0];
    if (!row) return null;
    const source = JSON.parse(row.source) as GalleryOrigin;
    if (
      !sources.some(
        (s) =>
          s.kind === source.kind &&
          s.entryId === source.entryId &&
          s.revisionId === source.revisionId,
      )
    )
      sources.push(source);
  }
  return sources;
}

export function lineage(sql: SqlStorage, row: EntryRow) {
  if (row.status !== "public" || !row.open_circuit) return {};
  const ledger = grantLedger(row.open_circuit);
  if (!ledger) return {};
  const sources = (ledger.sources ?? []).map((source) =>
    sql
      .exec(
        "SELECT 1 FROM gallery_entries WHERE id=? AND status='public'",
        source.entryId,
      )
      .toArray().length
      ? source
      : { kind: source.kind, unavailable: true },
  );
  // Each detail read checks other cards for derivatives. The grant
  // ledger follows the Project and preview in the full publication row.
  const derivatives = sql
    .exec<{ entryId: string; kind: string; revisionId: string }>(
      `SELECT e.id AS entryId, json_extract(s.value,'$.kind') AS kind,
              json_extract(s.value,'$.revisionId') AS revisionId
       FROM gallery_entries e INDEXED BY idx_gallery_entries_card,
            json_each(e.open_circuit,'$.sources') s
       WHERE e.status='public' AND json_extract(s.value,'$.entryId')=?
       ORDER BY e.id`,
      row.id,
    )
    .toArray();
  return {
    revisionId: ledger.drawing ? (ledger.current ?? undefined) : undefined,
    sources,
    derivatives,
    ...(derivatives.length
      ? { reuseCount: new Set(derivatives.map((d) => d.entryId)).size }
      : {}),
  };
}
