import { confirmedSources, lineage } from "./gallery-lineage";
import { recordGrant, repeated } from "./open-circuit";
import {
  aiSeatCursor,
  readAiSeatCursor,
} from "../apps/editor/src/gallery-ai-seat-page";
import {
  publicationFingerprint,
  publicationResult,
} from "./gallery-publication-command";
// One entry: publishing, updating and importing it, reading it and its
// preview, the daily publish quota and the daily allowance of opens.

import { fixersOf, recordFix } from "./gallery-store-fixes";
import { formulaPreviewNeedsRefresh } from "./gallery-preview";
import { sha256Hex } from "@icm/derived";
import {
  CURRENT_PROJECT_FILE_VERSION,
  parseProject,
  serializeCompactProject,
} from "@icm/project-protocol";
import { NETLIST_MARK_RULE_VERSION } from "@icm/netlist";
import { AI_SEATS } from "./auth";
import {
  type DurableObjectStateLike,
  type EntryRow,
  type EntrySummaryRow,
  type GalleryRelatedEntry,
  GALLERY_DAILY_SUBMISSION_LIMIT,
  type SqlStorage,
  advanceCurationRevision,
  countedParts,
  shortId,
  presentationOf,
  summaryOf,
  svgPreviewDimensions,
  withdrawnByCurator,
} from "./gallery-store";
import { snapshotEntry } from "./gallery-store-versions";
import { forgetTransistorCount } from "./gallery-store-stats";
import {
  readSimulationCheck,
  simulationCheckWaiting,
} from "./gallery-store-simulation-checks";
import { sweepRecycledRows } from "./gallery-store-moderation";
import { currentProfileByline } from "./gallery-store-bylines";
import { publicCard } from "./gallery-store-card";
import { feedbackCountsOf } from "./gallery-store-reviews";
import { CARD_VIEWS } from "./gallery-store-views";
import { storedProject, testbenchOf, withTestbench } from "./gallery-testbench";

interface PreviewAccessRow {
  status: string;
  owner_user_id: string | null;
  preview_revision: string;
}

interface PreviewRow extends PreviewAccessRow {
  author: string;
  svg_text: string;
}

/** Public parent entry names for a batch of parent ids, off the card index. */
export function parentEntriesOf(
  sql: SqlStorage,
  ids: readonly string[],
): Map<string, GalleryRelatedEntry> {
  const unique = [...new Set(ids.filter((id) => id.length > 0))];
  if (unique.length === 0) return new Map();
  const rows = sql
    .exec<{ id: string; name: string }>(
      `SELECT id, name FROM gallery_entries INDEXED BY idx_gallery_entries_card
       WHERE status = 'public' AND id IN (${unique.map(() => "?").join(", ")})`,
      ...unique,
    )
    .toArray();
  return new Map(rows.map((row) => [row.id, { id: row.id, name: row.name }]));
}

/** Public subcomponents for a batch of parent ids, off the parent index. */
export function subcomponentsByParentOf(
  sql: SqlStorage,
  parentIds: readonly string[],
): Map<string, GalleryRelatedEntry[]> {
  const unique = [...new Set(parentIds.filter((id) => id.length > 0))];
  if (unique.length === 0) return new Map();
  const rows = sql
    .exec<{ parent_entry_id: string; id: string; name: string }>(
      `SELECT parent_entry_id, id, name
       FROM gallery_entries
       WHERE status = 'public'
         AND parent_entry_id IN (${unique.map(() => "?").join(", ")})
       ORDER BY name COLLATE NOCASE ASC, id ASC`,
      ...unique,
    )
    .toArray();
  const grouped = new Map<string, GalleryRelatedEntry[]>();
  for (const row of rows) {
    const list = grouped.get(row.parent_entry_id) ?? [];
    list.push({ id: row.id, name: row.name });
    grouped.set(row.parent_entry_id, list);
  }
  return grouped;
}

/** Public subcomponents of one parent entry, ordered by name. */
function subcomponentsOf(
  sql: SqlStorage,
  parentEntryId: string,
): GalleryRelatedEntry[] {
  return subcomponentsByParentOf(sql, [parentEntryId]).get(parentEntryId) ?? [];
}

/**
 * Authoritative parent check run inside a DO write transaction: the parent
 * must exist, be public, not be this entry, and not itself be a subcomponent,
 * and this entry must not already have subcomponents of its own (#2658).
 */
function validParentEntry(
  sql: SqlStorage,
  entryId: string,
  parentEntryId: string,
): boolean {
  if (!parentEntryId || parentEntryId === entryId) return false;
  const parent = sql
    .exec<{ status: string; parent_entry_id: string | null }>(
      "SELECT status, parent_entry_id FROM gallery_entries WHERE id = ?",
      parentEntryId,
    )
    .toArray()[0];
  if (!parent || parent.status !== "public" || parent.parent_entry_id)
    return false;
  if (entryId) {
    const hasChild =
      sql
        .exec<{ id: string }>(
          "SELECT id FROM gallery_entries WHERE parent_entry_id = ? LIMIT 1",
          entryId,
        )
        .toArray().length > 0;
    if (hasChild) return false;
  }
  return true;
}

/** A free id, redrawn on the vanishing chance the first one is taken. */
function freeEntryId(sql: SqlStorage): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = shortId();
    const taken = sql
      .exec<{ id: string }>(
        "SELECT id FROM gallery_entries WHERE id = ?",
        candidate,
      )
      .toArray();
    if (taken.length === 0) return candidate;
  }
  // Eight collisions in a row is not chance; fall back to something that
  // cannot collide rather than looping or overwriting an entry.
  return crypto.randomUUID();
}

/** Private publication metadata; never infer a link from names or circuit bytes. */
function publicationBindingError(
  sql: SqlStorage,
  body: Record<string, unknown>,
): Response | null {
  if (body.cloudProjectId === undefined) return null;
  const cloud = sql
    .exec<{ gallery_entry_id: string | null }>(
      "SELECT gallery_entry_id FROM cloud_projects WHERE id = ? AND user_id = ?",
      String(body.cloudProjectId),
      String(body.userId),
    )
    .toArray()[0];
  if (!cloud)
    return Response.json({ error: "cloud-project-not-found" }, { status: 404 });
  if (cloud.gallery_entry_id !== body.expectedGalleryEntryId) {
    return Response.json(
      { error: "publication-link-conflict" },
      { status: 409 },
    );
  }
  return null;
}

function bindPublication(
  sql: SqlStorage,
  body: Record<string, unknown>,
  entryId: string,
): void {
  if (body.cloudProjectId === undefined) return;
  // Changing the source retires only this account's previous draft binding.
  // Private drawings remain intact, and stale tabs fail the expected-link check.
  sql.exec(
    "UPDATE cloud_projects SET gallery_entry_id = NULL WHERE user_id = ? AND gallery_entry_id = ? AND id <> ?",
    String(body.userId),
    entryId,
    String(body.cloudProjectId),
  );
  sql.exec(
    "UPDATE cloud_projects SET gallery_entry_id = ? WHERE id = ? AND user_id = ?",
    entryId,
    String(body.cloudProjectId),
    String(body.userId),
  );
}

export function submit(
  state: DurableObjectStateLike,
  body: Record<string, unknown>,
): Response {
  const sql = state.storage.sql;
  const bindingError = publicationBindingError(sql, body);
  if (bindingError) return bindingError;
  const sources = confirmedSources(sql, body);
  if (!sources)
    return Response.json({ error: "unconfirmed-source" }, { status: 403 });
  const entry = body.entry as EntryRow;
  if (
    body.grant &&
    sql
      .exec<EntryRow>(
        "SELECT open_circuit FROM gallery_entries WHERE created_at>=?",
        new Date(Date.now() - 360000).toISOString(),
      )
      .toArray()
      .some((r) => repeated(r, body.grant))
  )
    return Response.json({ error: "dedication-replayed" }, { status: 409 });
  const previewRevision = sha256Hex(entry.svg_text);
  const previewDimensions = svgPreviewDimensions(entry.svg_text);
  const day = String(body.day);
  // The daily quota is anti-garbage protection for ordinary submitters;
  // admin and moderator sessions are exempt (they curate).
  //
  // It counts the account's own entries for the day rather than a separate
  // tally, so taking work down gives the allowance back. That is
  // deliberate: the quota exists to bound how much a stranger can dump on
  // the wall at once, not to ration how many times someone may change
  // their mind.
  //
  // Withdrawing to the recycle bin therefore counts as taking it down, the
  // same as deleting. The entry has left the wall; making the author wait
  // for a curator to empty the bin would ration the second thought rather
  // than the dumping. Restoring it publishes it again, and the slot is
  // spent again with it.
  //
  // 'recycled' is the whole exemption, and 'rejected' is deliberately not
  // in it: a rejection is the wall's owner turning work away, not the
  // author changing their mind. Refunding it would mean the harder a
  // curator works the more that account may publish, which points the
  // quota away from the submitter it exists to bound.
  const enforceLimit = body.enforceLimit !== false;
  const outcome = state.storage.transactionSync(() => {
    if (
      entry.parent_entry_id &&
      !validParentEntry(sql, "", entry.parent_entry_id)
    ) {
      return { status: "invalid-parent" as const };
    }
    if (enforceLimit) {
      const used = submissionsOn(sql, entry.owner_user_id ?? "", day);
      const limit =
        typeof body.limit === "number"
          ? body.limit
          : GALLERY_DAILY_SUBMISSION_LIMIT;
      if (used >= limit) {
        return { status: "rate-limited" as const };
      }
    }
    entry.id = freeEntryId(sql);
    // A count kept for a deleted entry of the same id is not this one's.
    forgetTransistorCount(sql, entry.id);
    sql.exec(
      `INSERT INTO gallery_entries(
        id, name, author, description, created_at, schema_version,
        status, recycled_at, owner_user_id, submitter_email,
        submitter_provider, tags, project_text, svg_text, netlistable,
        netlistable_version, component_count, component_count_version,
        preview_revision, preview_width, preview_height, ai_generated,
        testbench_text, parent_entry_id, public_simulation,open_circuit
      ) VALUES (?, ?, ?, ?, ?, ?, 'public', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.id,
      entry.name,
      currentProfileByline(sql, entry.owner_user_id, entry.author),
      entry.description,
      entry.created_at,
      entry.schema_version,
      entry.owner_user_id ?? null,
      entry.submitter_email ?? null,
      entry.submitter_provider ?? null,
      entry.tags ?? "",
      entry.project_text,
      entry.svg_text,
      entry.netlistable ?? 0,
      NETLIST_MARK_RULE_VERSION,
      ...countedParts(entry.component_count),
      previewRevision,
      previewDimensions?.width ?? null,
      previewDimensions?.height ?? null,
      entry.ai_generated === 1 ? 1 : 0,
      entry.testbench_text ?? null,
      entry.parent_entry_id ?? null,
      entry.public_simulation === 0 ? 0 : 1,
      recordGrant(entry, body.grant, entry, false, sources),
    );
    saveReport(sql, entry.id, body.report);
    bindPublication(sql, body, entry.id);
    sweepRecycledRows(
      sql,
      typeof body.userId === "string"
        ? body.userId
        : (entry.owner_user_id ?? ""),
    );
    return { status: "stored" as const };
  });
  if (outcome.status === "invalid-parent") {
    return Response.json({ error: "invalid-parent" }, { status: 400 });
  }
  if (outcome.status === "rate-limited") {
    return Response.json({ error: "rate-limited" }, { status: 429 });
  }
  return publicationResult({ id: entry.id, previewRevision });
}

/** Minimum row needed to decide whether an immutable preview cache hit is valid. */
export function previewAccess(sql: SqlStorage, id: string): Response {
  const row = sql
    .exec<
      PreviewAccessRow &
        Pick<
          EntryRow,
          "pinned_at" | "highlighted" | "verified" | "hidden_readings"
        >
    >(
      `SELECT status, owner_user_id, preview_revision, pinned_at, highlighted,
         verified, hidden_readings
       FROM gallery_entries INDEXED BY idx_gallery_entries_card WHERE id = ?`,
      id,
    )
    .toArray()[0];
  if (!row) return Response.json({ error: "not-found" }, { status: 404 });
  return Response.json({
    status: row.status,
    ownerUserId: row.owner_user_id,
    previewRevision: row.preview_revision || "legacy",
    ...presentationOf(row),
  });
}

/** Preview bytes without the unrelated canonical Project payload. */
export function preview(sql: SqlStorage, id: string): Response {
  const row = sql
    .exec<PreviewRow>(
      `SELECT status, owner_user_id, author, preview_revision, svg_text
       FROM gallery_entries WHERE id = ?`,
      id,
    )
    .toArray()[0];
  if (!row) return Response.json({ error: "not-found" }, { status: 404 });
  return Response.json({
    status: row.status,
    ownerUserId: row.owner_user_id,
    author: row.author,
    previewRevision: row.preview_revision || "legacy",
    svgText: row.svg_text,
    ...(formulaPreviewNeedsRefresh(row.svg_text)
      ? {
          projectText: sql
            .exec<{ project_text: string }>(
              "SELECT project_text FROM gallery_entries WHERE id = ?",
              id,
            )
            .one().project_text,
        }
      : {}),
  });
}

/**
 * One browser's view of a public circuit on `day` (#3095): counts only,
 * never who. Its author's own view is not one.
 */
export function recordView(
  sql: SqlStorage,
  entryId: string,
  day: string,
  viewerId: string,
): Response {
  const row = sql
    .exec<{ status: string; owner_user_id: string | null }>(
      "SELECT status, owner_user_id FROM gallery_entries WHERE id = ?",
      entryId,
    )
    .toArray()[0];
  if (row?.status !== "public")
    return Response.json({ error: "not-found" }, { status: 404 });
  if (viewerId && viewerId === row.owner_user_id)
    return Response.json({ recorded: false });
  sql.exec(
    `INSERT INTO gallery_entry_opens (entry_id, day, opens) VALUES (?, ?, 1)
     ON CONFLICT (entry_id, day) DO UPDATE SET opens = opens + 1`,
    entryId,
    day,
  );
  return Response.json({ recorded: true });
}

/**
 * One entry. `submitterEmail`/`submitterProvider`, the private `testbench`
 * and its `simulationCheck` ride along for the caller to gate:
 * `routeGalleryRequest` forwards the first two only to a curator, and puts
 * the testbench back and shows the check only to a reader `readsTestbench`
 * names (the Sim mark, once public, to everyone).
 */
export function entry(
  sql: SqlStorage,
  id: string,
  requiredStatus: string | null,
  viewerId = "",
): Response {
  const row = sql
    .exec<EntryRow>("SELECT * FROM gallery_entries WHERE id = ?", id)
    .toArray()[0];
  if (!row || (requiredStatus !== null && row.status !== requiredStatus)) {
    return Response.json({ error: "not-found" }, { status: 404 });
  }
  const fixedBy = fixersOf(sql, [row.id]).get(row.id);
  const publicTB =
    row.status === "public" &&
    row.public_simulation === 1 &&
    !!testbenchOf(row);
  // As the wall marks it, so a reader asks for the picture only when there
  // is one (#2163).
  const hasReference =
    sql
      .exec(
        "SELECT 1 AS found FROM entry_references WHERE entry_id = ?",
        row.id,
      )
      .toArray().length > 0;
  const parentEntry = row.parent_entry_id
    ? parentEntriesOf(sql, [row.parent_entry_id]).get(row.parent_entry_id)
    : undefined;
  const subcomponents = subcomponentsOf(sql, row.id);
  // As its wall card counts them.
  const feedback =
    row.status === "public"
      ? feedbackCountsOf(sql, [row.id]).get(row.id)
      : undefined;
  const views =
    row.status === "public"
      ? sql
          .exec<{ n: number }>(
            `SELECT ${CARD_VIEWS} AS n FROM gallery_entries e WHERE e.id = ?`,
            row.id,
          )
          .one().n
      : undefined;
  // As the wall counts them: every account's hearts, and this reader's own.
  const hearts = sql
    .exec<{ likes: number; liked_by_viewer: number }>(
      `SELECT COALESCE(SUM(hearts), 0) AS likes,
         COALESCE(MAX(user_id = ?), 0) AS liked_by_viewer
       FROM gallery_likes WHERE entry_id = ?`,
      viewerId,
      row.id,
    )
    .one();
  return Response.json({
    entry: {
      ...summaryOf(
        { ...row, ...hearts, ...(views === undefined ? {} : { views }) },
        true,
      ),
      ...lineage(sql, row),
      publicationFingerprint: publicationFingerprint(sql, id),
      publicationRevision: sql
        .exec<{ seq: number }>(
          "SELECT seq FROM gallery_entry_changes WHERE entry_id=?",
          id,
        )
        .one().seq,
      ...(row.status === "public"
        ? publicCard(sql, row.id, row.hidden_readings)
        : {}),
      ...(publicTB ||
      (row.status === "public" &&
        row.public_simulation === 1 &&
        row.simulation_check_json)
        ? { hasSimulationMaterials: true }
        : {}),
      ...(fixedBy ? { fixedBy } : {}),
      ...(hasReference ? { hasReference: true } : {}),
      ...(parentEntry ? { parentEntry } : {}),
      ...(subcomponents.length > 0 ? { subcomponents } : {}),
      ...(feedback ? { feedback } : {}),
    },
    status: row.status,
    ownerUserId: row.owner_user_id,
    submitterEmail: row.submitter_email,
    submitterProvider: row.submitter_provider,
    rejectReason: row.reject_reason,
    withdrawnByCurator: withdrawnByCurator(row),
    projectText: row.project_text,
    testbench: row.testbench_text,
    simulationCheck: readSimulationCheck(row.simulation_check_json),
    simulationCheckWaiting: simulationCheckWaiting(sql, row.id),
    svgText: row.svg_text,
  });
}

/**
 * One circuit of a reference dataset (#1510), under the id its importer
 * names: inserted, or replaced in place with the version it had saved. A
 * dataset's entry belongs to no account and stays public.
 */
export function importEntry(
  state: DurableObjectStateLike,
  body: Record<string, unknown>,
): Response {
  const sql = state.storage.sql;
  const id = String(body.id);
  const svgText = String(body.svgText);
  const previewRevision = sha256Hex(svgText);
  const previewDimensions = svgPreviewDimensions(svgText);
  const at = String(body.at);
  const row = sql
    .exec<EntryRow>("SELECT * FROM gallery_entries WHERE id = ?", id)
    .toArray()[0];
  const parentEntryId =
    body.parentEntryId === undefined
      ? (row?.parent_entry_id ?? null)
      : typeof body.parentEntryId === "string" && body.parentEntryId.length > 0
        ? body.parentEntryId
        : null;
  const fields = [
    String(body.name),
    String(body.author),
    String(body.description),
    Number(body.schemaVersion),
    typeof body.tags === "string" ? body.tags : "",
    String(body.projectText),
    body.preserveTestbench === true && row
      ? preservedTestbench(row)
      : typeof body.testbench === "string"
        ? body.testbench
        : null,
    svgText,
    Number(body.netlistable) === 1 ? 1 : 0,
    NETLIST_MARK_RULE_VERSION,
    ...countedParts(body.componentCount),
    previewRevision,
    previewDimensions?.width ?? null,
    previewDimensions?.height ?? null,
    parentEntryId,
  ];
  const outcome = state.storage.transactionSync(() => {
    if (parentEntryId && !validParentEntry(sql, id, parentEntryId)) {
      return { status: "invalid-parent" as const };
    }
    forgetTransistorCount(sql, id);
    if (row)
      recordFix(sql, {
        entryId: id,
        fromRevision: row.preview_revision,
        toRevision: previewRevision,
        beforeText: row.project_text,
        afterText: String(body.projectText),
        editorId: body.editorId,
        editorName: body.editorName,
        at,
        ...(body.fixKind === "edit" ? { kind: "edit" as const } : {}),
      });
    if (row) {
      snapshotEntry(sql, row, at);
      sql.exec(
        `UPDATE gallery_entries
         SET name = ?, author = ?, description = ?, schema_version = ?,
             tags = ?, project_text = ?, testbench_text = ?, svg_text = ?,
             netlistable = ?, netlistable_version = ?, component_count = ?,
             component_count_version = ?, preview_revision = ?,
             preview_width = ?, preview_height = ?, parent_entry_id = ?,
             status = 'public', public_simulation = COALESCE(?, public_simulation)
         WHERE id = ?`,
        ...fields,
        typeof body.publicSimulation === "boolean"
          ? Number(body.publicSimulation)
          : null,
        id,
      );
    } else
      sql.exec(
        `INSERT INTO gallery_entries(
          name, author, description, schema_version, tags, project_text,
          testbench_text, svg_text, netlistable, netlistable_version,
          component_count, component_count_version, preview_revision,
          preview_width, preview_height, parent_entry_id, id, created_at,
          status, owner_user_id, ai_generated, public_simulation
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'public', NULL, 0, ?)`,
        ...fields,
        id,
        typeof body.createdAt === "string" ? body.createdAt : at,
        body.publicSimulation === false ? 0 : 1,
      );
    return { status: "stored" as const };
  });
  if (outcome.status === "invalid-parent") {
    return Response.json({ error: "invalid-parent" }, { status: 400 });
  }
  return publicationResult({ id, created: !row, previewRevision });
}

// A region's change sequence belongs to its own feed. Only the replicated
// publication state can be compared at the writer after forwarding.
function publicationChanged(
  sql: SqlStorage,
  id: string,
  body: Record<string, unknown>,
) {
  return (
    body.expectedPublicationFingerprint !== undefined &&
    body.expectedPublicationFingerprint !== publicationFingerprint(sql, id)
  );
}

export function replaceEntry(
  state: DurableObjectStateLike,
  body: Record<string, unknown>,
): Response {
  const sql = state.storage.sql;
  const bindingError = publicationBindingError(sql, body);
  if (bindingError) return bindingError;
  const row = sql
    .exec<EntryRow>(
      "SELECT * FROM gallery_entries WHERE id = ?",
      String(body.id),
    )
    .toArray()[0];
  if (!row) return Response.json({ error: "not-found" }, { status: 404 });
  if (repeated(row, body.grant))
    return Response.json({ error: "dedication-replayed" }, { status: 409 });
  if (publicationChanged(sql, row.id, body))
    return Response.json({ error: "publication-changed" }, { status: 409 });
  const sources = confirmedSources(sql, body);
  if (
    !sources ||
    sources.some((s) => s.entryId === row.id || s.kind === "branch")
  )
    return Response.json({ error: "unconfirmed-source" }, { status: 403 });
  const svgText = String(body.svgText);
  const previewRevision = sha256Hex(svgText);
  const previewDimensions = svgPreviewDimensions(svgText);
  const hasParentUpdate = body.parentEntryId !== undefined;
  const invalidParentValue =
    hasParentUpdate &&
    body.parentEntryId !== null &&
    (typeof body.parentEntryId !== "string" || body.parentEntryId.length === 0);
  const nextParentEntryId = hasParentUpdate
    ? typeof body.parentEntryId === "string"
      ? body.parentEntryId
      : null
    : (row.parent_entry_id ?? null);
  const outcome = state.storage.transactionSync(() => {
    if (
      invalidParentValue ||
      (hasParentUpdate &&
        nextParentEntryId &&
        !validParentEntry(sql, row.id, nextParentEntryId))
    ) {
      return { status: "invalid-parent" as const };
    }
    bindPublication(sql, body, row.id);
    snapshotEntry(sql, row, String(body.at ?? row.created_at));
    recordFix(sql, {
      entryId: row.id,
      fromRevision: row.preview_revision,
      toRevision: previewRevision,
      beforeText: row.project_text,
      afterText: String(body.projectText),
      editorId: body.userId,
      editorName: body.editorName,
      at: String(body.at ?? new Date().toISOString()),
      ...(body.fixKind === "edit" ? { kind: "edit" as const } : {}),
    });
    forgetTransistorCount(sql, row.id);
    // A take-over (#1499): the entry becomes the new AI account's, and a
    // Shelf draft of the former one no longer publishes as it.
    if (typeof body.ownerUserId === "string") {
      sql.exec(
        "UPDATE gallery_entries SET owner_user_id = ? WHERE id = ?",
        body.ownerUserId,
        row.id,
      );
      sql.exec(
        `UPDATE cloud_projects SET gallery_entry_id = NULL
         WHERE gallery_entry_id = ? AND user_id <> ?`,
        row.id,
        body.ownerUserId,
      );
    }
    sql.exec(
      `UPDATE gallery_entries
       SET name = ?, author = ?, description = ?, project_text = ?,
           testbench_text = ?, svg_text = ?, schema_version = ?,
           tags = ?, netlistable = ?, netlistable_version = ?,
           component_count = ?, component_count_version = ?,
           preview_revision = ?, preview_width = ?, preview_height = ?,
           curation_json = ?, ai_generated = COALESCE(?, ai_generated),
           parent_entry_id = ?, public_simulation = COALESCE(?, public_simulation),open_circuit=?
       WHERE id = ?`,
      String(body.name),
      currentProfileByline(
        sql,
        body.ownerUserId ?? row.owner_user_id,
        String(body.author),
      ),
      String(body.description),
      String(body.projectText),
      body.preserveTestbench === true
        ? preservedTestbench(row)
        : typeof body.testbench === "string"
          ? body.testbench
          : null,
      svgText,
      Number(body.schemaVersion),
      typeof body.tags === "string" ? body.tags : "",
      Number(body.netlistable) === 1 ? 1 : 0,
      NETLIST_MARK_RULE_VERSION,
      ...countedParts(body.componentCount),
      previewRevision,
      previewDimensions?.width ?? null,
      previewDimensions?.height ?? null,
      advanceCurationRevision(row, String(body.at ?? row.created_at)),
      typeof body.aiGenerated === "boolean" ? Number(body.aiGenerated) : null,
      nextParentEntryId,
      typeof body.publicSimulation === "boolean"
        ? Number(body.publicSimulation)
        : null,
      recordGrant(
        row,
        body.grant,
        {
          ...row,
          name: String(body.name),
          description: String(body.description),
          tags: typeof body.tags === "string" ? body.tags : "",
          project_text: String(body.projectText),
          testbench_text:
            typeof body.testbench === "string" ? body.testbench : null,
        },
        body.preserveTestbench === true,
        sources,
      ),
      row.id,
    );
    // Check the old bytes inside the transaction: an intervening edit voids the proof.
    if (
      row.simulation_check_json &&
      row.public_simulation === 1 &&
      body.publicSimulation === true &&
      body.priorProject === row.project_text &&
      body.priorTestbench === row.testbench_text &&
      body.priorCheck === row.simulation_check_json &&
      body.retained &&
      body.userId === row.owner_user_id
    ) {
      sql.exec(
        "UPDATE gallery_entries SET simulation_check_json = ? WHERE id = ?",
        JSON.stringify(body.retained),
        row.id,
      );
    }
    saveReport(sql, row.id, body.report);
    return { status: "stored" as const };
  });
  if (outcome.status === "invalid-parent") {
    return Response.json({ error: "invalid-parent" }, { status: 400 });
  }
  return publicationResult({ id: row.id, status: row.status, previewRevision });
}

/**
 * An entry's name and description changed alone: its drawing, preview and
 * marks stay. The version before is kept, as an update keeps it.
 */
export function updateEntryDetails(
  state: DurableObjectStateLike,
  body: Record<string, unknown>,
): Response {
  const sql = state.storage.sql;
  const row = sql
    .exec<EntryRow>(
      "SELECT * FROM gallery_entries WHERE id = ?",
      String(body.id),
    )
    .toArray()[0];
  if (!row) return Response.json({ error: "not-found" }, { status: 404 });
  if (repeated(row, body.grant))
    return Response.json({ error: "dedication-replayed" }, { status: 409 });
  if (publicationChanged(sql, row.id, body))
    return Response.json({ error: "publication-changed" }, { status: 409 });
  const name = String(body.name);
  const description = String(body.description);
  if (name !== row.name || description !== row.description)
    state.storage.transactionSync(() => {
      snapshotEntry(sql, row, String(body.at ?? row.created_at));
      sql.exec(
        "UPDATE gallery_entries SET name = ?, description = ?,open_circuit=? WHERE id = ?",
        name,
        description,
        recordGrant(row, body.grant, { ...row, name, description }),
        row.id,
      );
    });
  return Response.json({ id: row.id, name, description });
}

/** Keep current private content, migrating old folder shapes with their Project. */
function preservedTestbench(row: EntryRow): string | null {
  const testbench = testbenchOf(row);
  if (!testbench || row.schema_version === CURRENT_PROJECT_FILE_VERSION)
    return testbench;
  return storedProject(
    serializeCompactProject(
      parseProject(withTestbench(row.project_text, testbench)),
    ),
  ).testbench;
}

/** How many public circuits an account has contributed. */
export function contributions(sql: SqlStorage, ownerUserId: string): Response {
  return Response.json({
    count: Number(
      sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM gallery_entries
           WHERE owner_user_id = ? AND status = 'public'`,
          ownerUserId,
        )
        .one().count,
    ),
  });
}

/** The day's allowance, counted as a submission counts it. */
export function quota(
  sql: SqlStorage,
  ownerUserId: string,
  day: string,
): Response {
  return Response.json({ used: submissionsOn(sql, ownerUserId, day) });
}

/** An account's entries created on a UTC day, the bin's excepted. */
function submissionsOn(
  sql: SqlStorage,
  ownerUserId: string,
  day: string,
): number {
  return Number(
    sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM gallery_entries
         WHERE owner_user_id = ? AND substr(created_at, 1, 10) = ?
           AND status <> 'recycled'`,
        ownerUserId,
        day,
      )
      .one().count,
  );
}

type OwnedEntryRow = EntrySummaryRow &
  Pick<
    EntryRow,
    "status" | "reject_reason" | "reviewed_by" | "reviewed_at" | "recycled_at"
  > & { likes: number };

/** Entries as their owner sees them: hidden ones too, and why. */
function ownedEntries(
  rows: readonly OwnedEntryRow[],
  page?: { total: number; nextCursor: string | null },
): Response {
  return Response.json({
    ...page,
    entries: rows.map((row) => ({
      ...summaryOf(row),
      status: row.status,
      rejectReason: row.reject_reason,
      // When it was withdrawn. Not a deadline: nothing expires by time.
      recycledAt: row.recycled_at,
      // Only a curator puts it back, as after a rejection (#1540).
      ...(withdrawnByCurator(row) ? { withdrawnByCurator: true } : {}),
    })),
  });
}

/** Owned rows with the likes they hold, as the wall counts them. */
const OWNED_ROWS = `SELECT e.id, e.name, e.author, e.description, e.created_at,
    e.owner_user_id, e.schema_version, e.tags, e.curation_json, e.netlistable,
    e.preview_revision, e.preview_width, e.preview_height, e.ai_generated,
    e.component_count, e.component_count_version, e.parent_entry_id, e.status, e.pinned_at, e.highlighted, e.verified, e.hidden_readings, e.open_circuit,e.public_simulation,
    e.reject_reason, e.reviewed_by, e.reviewed_at, e.recycled_at,
    (SELECT COALESCE(SUM(hearts), 0) FROM gallery_likes WHERE entry_id = e.id)
      AS likes
  FROM gallery_entries e`;

export function mine(sql: SqlStorage, ownerUserId: string): Response {
  return ownedEntries(
    sql
      .exec<OwnedEntryRow>(
        `${OWNED_ROWS} WHERE e.owner_user_id = ?
         ORDER BY e.created_at DESC, e.id DESC`,
        ownerUserId,
      )
      .toArray(),
  );
}

/**
 * Every AI account's entries (isAiSeatEntry), as `mine` lists one account's:
 * where an AI account finds another's rejected work to redo (#1540).
 */
export function aiSeatEntries(
  sql: SqlStorage,
  body: Record<string, unknown>,
): Response {
  const where =
    "(" +
    AI_SEATS.map(() => "(e.owner_user_id = ? AND e.author IN (?, ?))").join(
      " OR ",
    ) +
    ")";
  const bindings: string[] = AI_SEATS.flatMap((seat) => [
    seat.userId,
    seat.displayName,
    seat.formerName ?? seat.displayName,
  ]);
  let filter = where;
  const status = body.status;
  if (status !== undefined) {
    if (status !== "public" && status !== "rejected" && status !== "recycled")
      return Response.json({ error: "invalid-status" }, { status: 400 });
    filter += " AND e.status = ?";
    bindings.push(status);
  }
  const query = `${OWNED_ROWS} WHERE ${filter}`;
  const order = " ORDER BY e.created_at DESC, e.id DESC";
  if (
    body.limit === undefined &&
    body.cursor === undefined &&
    status === undefined
  )
    return ownedEntries(
      sql.exec<OwnedEntryRow>(query + order, ...bindings).toArray(),
    );
  const limit = Number(body.limit ?? 30);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 60)
    return Response.json({ error: "invalid-limit" }, { status: 400 });
  let after = "";
  const tail: string[] = [];
  let offset: number | undefined;
  if (body.cursor !== undefined) {
    const position =
      typeof body.cursor === "string"
        ? readAiSeatCursor(body.cursor, status)
        : null;
    if (!position)
      return Response.json({ error: "invalid-cursor" }, { status: 400 });
    if ("offset" in position) offset = position.offset;
    else {
      after = " AND (e.created_at, e.id) < (?, ?)";
      tail.push(position.createdAt, position.id);
    }
  }
  const total = sql
    .exec<{ total: number }>(
      `SELECT COUNT(*) AS total FROM gallery_entries e WHERE ${filter}`,
      ...bindings,
    )
    .one().total;
  const rows = sql
    .exec<OwnedEntryRow>(
      query +
        after +
        order +
        (offset === undefined ? " LIMIT ?" : " LIMIT ? OFFSET ?"),
      ...bindings,
      ...tail,
      limit + 1,
      ...(offset === undefined ? [] : [offset]),
    )
    .toArray();
  const more = rows.length > limit;
  if (more) rows.pop();
  const last = rows.at(-1);
  return ownedEntries(rows, {
    total,
    nextCursor:
      more && last
        ? aiSeatCursor({ createdAt: last.created_at, id: last.id }, status)
        : null,
  });
}

export function updateEntry(
  sql: SqlStorage,
  body: Record<string, unknown>,
): Response {
  const row = sql
    .exec<EntryRow>(
      "SELECT * FROM gallery_entries WHERE id = ?",
      String(body.id),
    )
    .toArray()[0];
  if (!row) return Response.json({ error: "not-found" }, { status: 404 });
  const svgText = String(body.svgText);
  const previewRevision = sha256Hex(svgText);
  const previewDimensions = svgPreviewDimensions(svgText);
  sql.exec(
    `UPDATE gallery_entries
     SET project_text = ?, schema_version = ?, svg_text = ?,
         preview_revision = ?, preview_width = ?, preview_height = ?, curation_json = ?
     WHERE id = ?`,
    String(body.projectText),
    Number(body.schemaVersion),
    svgText,
    previewRevision,
    previewDimensions?.width ?? null,
    previewDimensions?.height ?? null,
    advanceCurationRevision(row, String(body.at ?? row.created_at)),
    String(body.id),
  );
  forgetTransistorCount(sql, row.id);
  return Response.json({ id: row.id, previewRevision });
}

function saveReport(sql: SqlStorage, id: string, report: unknown) {
  if (!report || typeof report !== "object") return;
  const row = sql
    .exec<EntryRow>(
      "SELECT project_text,testbench_text,simulation_check_json FROM gallery_entries WHERE id = ?",
      id,
    )
    .toArray()[0];
  if (!row?.testbench_text) return;
  const current = readSimulationCheck(row.simulation_check_json);
  if (
    current &&
    ((current.origin !== "author" && current.applicability !== "reassessed") ||
      Date.parse(current.checkedAt) >
        Date.parse(String((report as { checkedAt: string }).checkedAt)))
  )
    return;
  sql.exec(
    "UPDATE gallery_entries SET simulation_check_json = ? WHERE id = ?",
    JSON.stringify({
      ...report,
      origin: "author",
      rule: 0,
      projectDigest: sha256Hex(row.project_text),
      testbenchDigest: sha256Hex(row.testbench_text),
    }),
    id,
  );
}
