// Reviews of Gallery drawings: who commented on, flagged or passed which
// version of an entry, where and why. Each message retains its own change
// history. An issue or a pass counts while its version is the entry's current
// preview; an update leaves earlier ones in the history, no longer current.
//
// Reviews written since #2871 are public, and an entry's comments and
// issues are numbered in the order they were written, whichever region wrote
// them. Those written before were blind: each reviewer's latest of a version
// counts until they review it in public, and only the readers of that time
// see them.

import {
  type SqlStorage,
  classificationOf,
  isRecord,
  unwrapTags,
} from "./gallery-store";
import { publicationResult } from "./gallery-publication-command";
import { CLASSIFICATION_COLUMNS } from "./gallery-store-classification";
import { allFixers, entryFixes, fixTotals } from "./gallery-store-fixes";
import { publicVersionPreview } from "./gallery-store-versions";

/** A comment never counts; an issue and a pass do. */
const REVIEW_KINDS = ["comment", "issue", "pass"] as const;

/** What a reviewer can flag; the page names them. */
const REVIEW_FLAGS = [
  "wrong",
  "netlist",
  "loose",
  "ugly",
  "overlap",
  "wiring",
  "incomplete",
  "simple",
  "duplicate",
  "other",
] as const;
/** Reviews one account may write in a store each UTC day. */
const REVIEW_DAILY_LIMIT = 300;
export const NOTE_LIMIT = 1000;
export const REVIEW_REPLY_ID_PREFIX = "reply_";

export function installReviews(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS entry_reviews (
      id TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL,
      preview_revision TEXT NOT NULL,
      reviewer_id TEXT NOT NULL,
      reviewer_name TEXT NOT NULL,
      verdict TEXT NOT NULL,
      flags TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      resolved_by TEXT
    ) WITHOUT ROWID
  `);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_entry_reviews_entry
    ON entry_reviews(entry_id, created_at)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_entry_reviews_reviewer
    ON entry_reviews(reviewer_id, created_at)`);
  // Boxes the reviewer drew on the pictures, as JSON (see reviewMarks).
  try {
    sql.exec(
      "ALTER TABLE entry_reviews ADD COLUMN marks TEXT NOT NULL DEFAULT ''",
    );
  } catch {
    // Column already present.
  }
  // 'public' since #2871, else 'blind'; a device the review points at, as
  // JSON (see reviewAnchor).
  for (const column of [
    "visibility TEXT NOT NULL DEFAULT 'blind'",
    "device TEXT NOT NULL DEFAULT ''",
    "inactive INTEGER NOT NULL DEFAULT 0",
    "pass_round INTEGER NOT NULL DEFAULT 0",
    "history TEXT NOT NULL DEFAULT '[]'",
  ])
    try {
      sql.exec(`ALTER TABLE entry_reviews ADD COLUMN ${column}`);
    } catch {
      // Column already present.
    }
  sql.exec(`
    CREATE TABLE IF NOT EXISTS entry_review_replies (
      id TEXT PRIMARY KEY,
      review_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      reviewer_id TEXT NOT NULL,
      reviewer_name TEXT NOT NULL,
      note TEXT NOT NULL,
      reference_revision TEXT,
      created_at TEXT NOT NULL
    ) WITHOUT ROWID
  `);
  for (const column of [
    "inactive INTEGER NOT NULL DEFAULT 0",
    "history TEXT NOT NULL DEFAULT '[]'",
  ]) {
    try {
      sql.exec(`ALTER TABLE entry_review_replies ADD COLUMN ${column}`);
    } catch {
      /* already present */
    }
  }
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_entry_review_replies_review
    ON entry_review_replies(review_id, created_at, id)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_entry_review_replies_reviewer
    ON entry_review_replies(reviewer_id)`);
}

/** A box on one of the two pictures, in fractions of its width and height. */
interface ReviewMark {
  side: "original" | "redraw";
  x: number;
  y: number;
  w: number;
  h: number;
  imageRevision?: string;
}
const MARK_LIMIT = 12;

/**
 * A review's boxes: at most MARK_LIMIT, each on a side and inside its
 * picture, rounded to four places. Null when any is not one.
 */
function reviewMarks(value: unknown): ReviewMark[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MARK_LIMIT) return null;
  const marks: ReviewMark[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const side = item.side;
    const [x, y, w, h] = [item.x, item.y, item.w, item.h].map(Number);
    if (
      (side !== "original" && side !== "redraw") ||
      ![x, y, w, h].every((part) => Number.isFinite(part)) ||
      x! < 0 ||
      y! < 0 ||
      w! <= 0 ||
      h! <= 0 ||
      x! + w! > 1.0001 ||
      y! + h! > 1.0001
    )
      return null;
    const imageRevision = item.imageRevision;
    if (
      side === "original" &&
      imageRevision !== undefined &&
      (typeof imageRevision !== "string" ||
        !/^[a-f0-9]{16}$/u.test(imageRevision))
    )
      return null;
    const round = (part: number) => Math.round(part * 10_000) / 10_000;
    marks.push({
      side,
      x: round(x!),
      y: round(y!),
      w: round(w!),
      h: round(h!),
      ...(side === "original" && typeof imageRevision === "string"
        ? { imageRevision }
        : {}),
    });
  }
  return marks;
}

/** Where a review points: a box on a picture or a device on one side. */
type ReviewAnchor =
  | ({ kind: "box" } & ReviewMark)
  | {
      kind: "device";
      side: ReviewMark["side"];
      instanceId: string;
      name: string;
    };

const label = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 128 &&
  !/\p{Cc}/u.test(value);

/**
 * A review's place: a box inside one picture, a device on one side, or none
 * (null). Undefined when it is none of these.
 */
function reviewAnchor(value: unknown): ReviewAnchor | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return undefined;
  if (value.kind === "box") {
    const [mark] = reviewMarks([value]) ?? [];
    return mark ? { kind: "box", ...mark } : undefined;
  }
  if (
    value.kind !== "device" ||
    (value.side !== "original" && value.side !== "redraw") ||
    !label(value.instanceId) ||
    (value.name !== undefined && !label(value.name))
  )
    return undefined;
  return {
    kind: "device",
    side: value.side,
    instanceId: value.instanceId,
    name: (value.name as string | undefined) ?? value.instanceId,
  };
}

/** An issue's reasons, each once, or null when any is not one. */
function reviewFlags(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (
    !Array.isArray(value) ||
    !value.every((flag) => (REVIEW_FLAGS as readonly unknown[]).includes(flag))
  )
    return null;
  return [...new Set(value as string[])];
}

interface ReviewRow {
  history?: string;
  inactive?: number;
  id: string;
  entry_id: string;
  preview_revision: string;
  reviewer_id: string;
  reviewer_name: string;
  verdict: string;
  flags: string;
  note: string;
  marks?: string;
  visibility?: string;
  device?: string;
  created_at: string;
  resolved_at: string | null;
}

// Concurrent copies of a pass belong to one round. A withdrawal closes
// the whole round, including copies arriving later from another writer.
// Only a fresh submission after observing that withdrawal opens another.
/** What a card counts of a review `r`: public, and an issue only while open. */
const COUNTED_REVIEW =
  "r.visibility = 'public' AND (r.verdict <> 'issue' OR r.resolved_at IS NULL)";

export const activeReviews = `(SELECT a.* FROM entry_reviews a
 WHERE a.inactive=0 AND (a.verdict <> 'pass' OR a.visibility <> 'public' OR NOT EXISTS (
   SELECT 1 FROM entry_reviews p
   WHERE p.entry_id=a.entry_id AND p.preview_revision=a.preview_revision
     AND p.reviewer_id=a.reviewer_id AND p.verdict='pass' AND p.visibility='public'
     AND (p.pass_round > a.pass_round OR (p.pass_round=a.pass_round AND
       (p.inactive=1 OR p.created_at < a.created_at OR (p.created_at=a.created_at AND p.id<a.id))))
 )))`;

/** A device it points at, else its first box (a blind review's may have more). */
function anchorOf(row: ReviewRow): ReviewAnchor | null {
  try {
    if (row.device) return reviewAnchor(JSON.parse(row.device)) ?? null;
    const [mark] = row.marks ? (reviewMarks(JSON.parse(row.marks)) ?? []) : [];
    return mark ? { kind: "box", ...mark } : null;
  } catch {
    return null;
  }
}

interface ReviewReplyRow {
  inactive?: number;
  id: string;
  review_id: string;
  target_id: string;
  reviewer_id: string;
  reviewer_name: string;
  note: string;
  reference_revision: string | null;
  created_at: string;
}

function shownReply(row: ReviewReplyRow, entryId: string, viewerId: string) {
  return {
    id: row.id,
    entryId,
    reviewId: row.review_id,
    targetId: row.target_id,
    reviewer: row.inactive ? "Deleted" : row.reviewer_name,
    mine: !row.inactive && row.reviewer_id === viewerId,
    ...(row.inactive ? { deleted: true } : {}),
    note: row.inactive ? "" : row.note,
    ...(!row.inactive && row.reference_revision
      ? { referenceRevision: row.reference_revision }
      : {}),
    at: row.created_at,
  };
}

/** A review as readers get it; `number` only in its entry's list. */
function shown(
  row: ReviewRow,
  current: string | undefined,
  viewerId = "",
  number: number | null = null,
  replies?: ReturnType<typeof shownReply>[],
) {
  const deleted = !!row.inactive && row.verdict === "comment";
  return {
    id: row.id,
    entryId: row.entry_id,
    revision: row.preview_revision,
    current: row.preview_revision === current,
    kind: row.verdict,
    number,
    public: row.visibility === "public",
    reviewer: deleted ? "Deleted" : row.reviewer_name,
    mine: !deleted && viewerId !== "" && row.reviewer_id === viewerId,
    flags: row.flags ? row.flags.split(",") : [],
    note: deleted ? "" : row.note,
    anchor: row.inactive ? null : anchorOf(row),
    ...(deleted ? { deleted: true } : row.inactive ? { withdrawn: true } : {}),
    ...(!deleted &&
    row.verdict === "comment" &&
    row.history &&
    JSON.parse(row.history).some(
      (change: { action: string }) => change.action === "edit",
    )
      ? { edited: true }
      : {}),
    at: row.created_at,
    resolved: row.resolved_at !== null,
    ...(replies?.length ? { replies } : {}),
  };
}

/**
 * The issues and passes that count, of each entry at its current version:
 * every public issue, each person's first public pass (two regions may each
 * take one before they meet), and each blind reviewer's latest until they
 * review that version in public. `where` narrows them.
 */
function countingReviews(
  sql: SqlStorage,
  where = "",
  ...bindings: unknown[]
): ReviewRow[] {
  return sql
    .exec<ReviewRow>(
      // From the reviews (CROSS JOIN keeps that order), each entry by its
      // card index: never the entries' rows, which hold their drawings.
      `SELECT r.* FROM ${activeReviews} r
       CROSS JOIN gallery_entries e ON e.id = r.entry_id AND e.status = 'public'
         AND r.preview_revision = e.preview_revision
       WHERE r.verdict IN ('issue', 'pass') AND (CASE r.visibility
         WHEN 'public' THEN 1
         ELSE r.created_at = (
           SELECT MAX(created_at) FROM entry_reviews l
           WHERE l.entry_id = r.entry_id AND l.reviewer_id = r.reviewer_id
             AND l.preview_revision = r.preview_revision
             AND l.visibility = 'blind')
           AND NOT EXISTS (
             SELECT 1 FROM entry_reviews q
             WHERE q.entry_id = r.entry_id AND q.reviewer_id = r.reviewer_id
               AND q.preview_revision = r.preview_revision
               AND q.visibility = 'public' AND q.verdict IN ('issue', 'pass'))
         END)
       ${where}`,
      ...bindings,
    )
    .toArray();
}

function canReadBlindReviews(
  sql: SqlStorage,
  entryId: string,
  ownerId: string | null,
  viewerId: string,
  viewerIsOwner: boolean,
): boolean {
  return (
    viewerIsOwner ||
    (viewerId !== "" &&
      (ownerId === viewerId ||
        countingReviews(
          sql,
          "AND r.entry_id = ? AND r.reviewer_id = ?",
          entryId,
          viewerId,
        ).length > 0))
  );
}

export function submitReviewReply(
  sql: SqlStorage,
  body: Record<string, unknown>,
): Response {
  const { entryId, reviewId, targetId, reviewerId, referenceRevision } = body;
  const note = typeof body.note === "string" ? body.note.trim() : "";
  if (
    !label(entryId) ||
    !label(reviewId) ||
    !label(targetId) ||
    !label(reviewerId) ||
    (referenceRevision !== undefined &&
      (typeof referenceRevision !== "string" ||
        !/^[0-9a-f]{64}$/.test(referenceRevision))) ||
    !note ||
    note.length > NOTE_LIMIT
  )
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  const root = sql
    .exec<{ visibility: string; ownerId: string | null }>(
      `SELECT r.visibility, e.owner_user_id AS ownerId
       FROM entry_reviews r JOIN gallery_entries e ON e.id = r.entry_id
       WHERE r.id = ? AND r.entry_id = ? AND e.status = 'public'
         AND r.verdict IN ('comment', 'issue')
         AND ((r.id = ? AND (r.inactive=0 OR r.verdict='issue')) OR EXISTS (
           SELECT 1 FROM entry_review_replies reply
           WHERE reply.id = ? AND reply.review_id = r.id AND reply.inactive=0
         ))`,
      reviewId,
      entryId,
      targetId,
      targetId,
    )
    .toArray()[0];
  if (
    !root ||
    (root.visibility !== "public" &&
      !canReadBlindReviews(
        sql,
        entryId,
        root.ownerId,
        reviewerId,
        body.viewerIsOwner === true,
      ))
  )
    return Response.json({ error: "not-found" }, { status: 404 });
  if (
    referenceRevision &&
    !publicVersionPreview(sql, entryId, referenceRevision)
  )
    return Response.json({ error: "version-unavailable" }, { status: 409 });
  const row: ReviewReplyRow = {
    id: REVIEW_REPLY_ID_PREFIX + crypto.randomUUID(),
    review_id: reviewId,
    target_id: targetId,
    reviewer_id: reviewerId,
    reviewer_name: String(body.reviewerName ?? "").slice(0, 120) || "Reviewer",
    note,
    reference_revision: referenceRevision ?? null,
    created_at: new Date().toISOString(),
  };
  sql.exec(
    `INSERT INTO entry_review_replies
      (id, review_id, target_id, reviewer_id, reviewer_name, note, reference_revision, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.review_id,
    row.target_id,
    row.reviewer_id,
    row.reviewer_name,
    row.note,
    row.reference_revision,
    row.created_at,
  );
  return publicationResult({ reply: shownReply(row, entryId, reviewerId) });
}

/**
 * Add one review of an entry's current version. Its author only comments on
 * it; a second pass of a version by one person answers the first.
 */
export function submitReview(sql: SqlStorage, body: unknown): Response {
  if (!isRecord(body))
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  // The regional route supplies this precondition to the new write. The
  // transaction's receipt lookup precedes it, so an exact retry can reconcile.
  if (body.reviewDrawingReady === false)
    return Response.json(
      { error: "review-version-unconfirmed" },
      { status: 503 },
    );
  const entryId = String(body.entryId ?? "");
  const reviewerId = String(body.reviewerId ?? "");
  // A page cached before #2871 says `verdict` and sends boxes as `marks`.
  const kind = String(body.kind ?? body.verdict ?? "");
  const flags = reviewFlags(body.flags);
  const note = typeof body.note === "string" ? body.note.trim() : "";
  const anchor = reviewAnchor(body.anchor);
  const marks =
    anchor?.kind === "box"
      ? [
          {
            side: anchor.side,
            x: anchor.x,
            y: anchor.y,
            w: anchor.w,
            h: anchor.h,
            ...(anchor.imageRevision
              ? { imageRevision: anchor.imageRevision }
              : {}),
          },
        ]
      : reviewMarks(body.marks);
  const placed = anchor !== null || (marks?.length ?? 0) > 0;
  if (
    anchor === undefined ||
    !marks ||
    !flags ||
    !reviewerId ||
    !(REVIEW_KINDS as readonly string[]).includes(kind) ||
    note.length > NOTE_LIMIT ||
    (kind === "comment" && (!note || flags.length > 0)) ||
    (kind === "issue" && !note && flags.length === 0) ||
    (kind === "pass" && (flags.length > 0 || placed))
  )
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  const entry = sql
    .exec<{ owner_user_id: string | null; preview_revision: string }>(
      "SELECT owner_user_id, preview_revision FROM gallery_entries WHERE id = ? AND status = 'public'",
      entryId,
    )
    .toArray()[0];
  if (!entry) return Response.json({ error: "not-found" }, { status: 404 });
  if (entry.owner_user_id === reviewerId && kind !== "comment")
    return Response.json({ error: "own-entry" }, { status: 403 });
  if (String(body.revision ?? "") !== entry.preview_revision)
    return Response.json(
      { error: "stale", previewRevision: entry.preview_revision },
      { status: 409 },
    );
  const passed =
    kind === "pass" &&
    sql
      .exec<ReviewRow>(
        `SELECT * FROM ${activeReviews} WHERE entry_id = ? AND preview_revision = ?
           AND reviewer_id = ? AND verdict = 'pass' AND visibility = 'public'`,
        entryId,
        entry.preview_revision,
        reviewerId,
      )
      .toArray()[0];
  if (passed)
    return publicationResult({
      review: shown(passed, entry.preview_revision, reviewerId),
    });
  const today = String(body.day ?? "");
  const written = sql
    .exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM entry_reviews WHERE reviewer_id = ? AND created_at >= ?",
      reviewerId,
      today,
    )
    .one().count;
  if (written >= REVIEW_DAILY_LIMIT)
    return Response.json(
      { error: "daily-review-limit", limit: REVIEW_DAILY_LIMIT },
      { status: 429 },
    );
  const passRound =
    kind === "pass"
      ? sql
          .exec<{ next: number }>(
            `SELECT COALESCE(MAX(pass_round)+1,0) AS next FROM entry_reviews
             WHERE entry_id=? AND reviewer_id=? AND preview_revision=? AND visibility='public' AND verdict='pass'`,
            entryId,
            reviewerId,
            entry.preview_revision,
          )
          .one().next
      : 0;
  const row: ReviewRow = {
    id: crypto.randomUUID(),
    entry_id: entryId,
    preview_revision: entry.preview_revision,
    reviewer_id: reviewerId,
    reviewer_name: String(body.reviewerName ?? "").slice(0, 120) || "Reviewer",
    verdict: kind,
    flags: flags.join(","),
    note,
    marks: marks.length ? JSON.stringify(marks) : "",
    visibility: "public",
    device:
      anchor?.kind === "device"
        ? JSON.stringify({
            kind: "device",
            side: anchor.side,
            instanceId: anchor.instanceId,
            name: anchor.name,
          })
        : "",
    created_at: new Date().toISOString(),
    resolved_at: null,
  };
  sql.exec(
    `INSERT INTO entry_reviews (id, entry_id, preview_revision, reviewer_id,
       reviewer_name, verdict, flags, note, marks, visibility, device,
       created_at, pass_round)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.entry_id,
    row.preview_revision,
    row.reviewer_id,
    row.reviewer_name,
    row.verdict,
    row.flags,
    row.note,
    row.marks,
    row.visibility,
    row.device,
    row.created_at,
    passRound,
  );
  // Its number so far: a comment or issue the other region wrote earlier,
  // and not yet here, moves it on by one once it arrives.
  const number =
    kind === "pass"
      ? null
      : sql
          .exec<{ count: number }>(
            `SELECT COUNT(*) AS count FROM entry_reviews
             WHERE entry_id = ? AND visibility = 'public'
               AND verdict IN ('comment', 'issue')`,
            entryId,
          )
          .one().count;
  return publicationResult({
    review: shown(row, entry.preview_revision, reviewerId, number),
  });
}

/**
 * One entry's reviews and fixes, oldest first, for anyone, each public
 * comment and issue numbered and each person's first pass of a version
 * shown once. Blind ones only for those who read them before reviews were
 * public: whoever has an issue or pass of the current version that counts,
 * the drawing's author and the Owner.
 */
export function entryReviews(sql: SqlStorage, body: unknown): Response {
  if (!isRecord(body))
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  const entryId = String(body.entryId ?? "");
  const viewerId = String(body.viewerId ?? "");
  const entry = sql
    .exec<{ preview_revision: string; owner_user_id: string | null }>(
      "SELECT preview_revision, owner_user_id FROM gallery_entries WHERE id = ? AND status = 'public'",
      entryId,
    )
    .toArray()[0];
  if (!entry) return Response.json({ error: "not-found" }, { status: 404 });
  const current = entry.preview_revision;
  const reader = canReadBlindReviews(
    sql,
    entryId,
    entry.owner_user_id,
    viewerId,
    body.viewerIsOwner === true,
  );
  const replies = new Map<string, ReturnType<typeof shownReply>[]>();
  for (const row of sql
    .exec<ReviewReplyRow>(
      `SELECT reply.* FROM entry_reviews root
       JOIN entry_review_replies reply ON reply.review_id = root.id
       WHERE root.entry_id = ? AND (root.visibility = 'public' OR ?)
       ORDER BY reply.created_at, reply.id`,
      entryId,
      Number(reader),
    )
    .toArray()) {
    const reply = shownReply(row, entryId, viewerId);
    const thread = replies.get(reply.reviewId);
    if (thread) thread.push(reply);
    else replies.set(reply.reviewId, [reply]);
  }
  for (const [id, thread] of replies) {
    // Preserve the target chain of every surviving reply, regardless of
    // arrival order. A deleted leaf has no place in the public thread.
    const byId = new Map(thread.map((reply) => [reply.id, reply]));
    const visible = new Set<string>();
    for (const message of thread) {
      if (message.deleted) continue;
      let next: typeof message | undefined = message;
      while (next && !visible.has(next.id)) {
        visible.add(next.id);
        next = byId.get(next.targetId);
      }
    }
    replies.set(
      id,
      thread.filter((reply) => visible.has(reply.id)),
    );
  }
  const items = [];
  let said = 0;

  for (const row of sql
    .exec<ReviewRow>(
      `SELECT * FROM entry_reviews WHERE entry_id=? AND verdict<>'pass'
       UNION ALL SELECT * FROM ${activeReviews} WHERE entry_id=? AND verdict='pass'
       ORDER BY created_at,id`,
      entryId,
      entryId,
    )
    .toArray()) {
    if (row.visibility !== "public") {
      if (reader)
        items.push(shown(row, current, viewerId, null, replies.get(row.id)));
      continue;
    }
    if (row.verdict === "pass") {
      items.push(shown(row, current, viewerId));
    } else {
      said++;
      if (
        row.verdict === "issue" ||
        !row.inactive ||
        replies.get(row.id)?.length
      )
        items.push(shown(row, current, viewerId, said, replies.get(row.id)));
    }
  }
  return Response.json({
    revision: current,
    items,
    fixes: entryFixes(sql, entryId),
  });
}

/**
 * The concepts the Review filter narrows by, as the Gallery's list does:
 * only those a card has, so thousands of cards stay small.
 */
function queueClassification(row: Parameters<typeof classificationOf>[0]): {
  function?: string;
  implementations?: string[];
  attributes?: string[];
} {
  const { function: fn, implementations, attributes } = classificationOf(row);
  return {
    ...(fn ? { function: fn } : {}),
    ...(implementations.length ? { implementations } : {}),
    ...(attributes.length ? { attributes } : {}),
  };
}

/**
 * The review queue, signed in or out: every entry one may review (a
 * dataset's: those with a comparison), unreviewed by the reader first, then
 * those fewest others reviewed. Each carries its Gallery tags, the current
 * version's public open issues, comments and passes, the reader's own latest
 * issue or pass and how many count. A blind review's verdict shows only on
 * the reader's own drawing, whose reviews its author reads anyway: there
 * `outcome` says what the current ones come to (#2129).
 */
export function reviewQueue(sql: SqlStorage, body: unknown): Response {
  const reviewerId = isRecord(body) ? String(body.reviewerId ?? "") : "";
  const compared = isRecord(body) && body.compared === true;
  const entries = sql
    .exec<{
      id: string;
      created_at: string;
      netlistable: number;
      name: string;
      author: string;
      preview_revision: string;
      component_count: number;
      owner_user_id: string | null;
      tags: string | null;
      classification: string | null;
      classification_json: string | null;
      verdict: string | null;
      category: string | null;
      detail: string | null;
      reason: string | null;
      figure_revision: string | null;
      reference_revision: string | null;
    }>(
      // A dataset's queue scans its comparisons' card index first (CROSS
      // JOIN keeps the order), never the rows that hold the figures.
      compared
        ? `SELECT e.id, e.name, e.author, e.preview_revision, e.component_count,
             e.owner_user_id, e.created_at, e.netlistable, e.tags,
             ${CLASSIFICATION_COLUMNS},
             c.verdict, c.category, c.detail, c.reason, c.figure_revision,
             NULL AS reference_revision
           FROM dataset_comparisons c CROSS JOIN gallery_entries e ON e.id = c.id
           WHERE e.status = 'public'`
        : `SELECT e.id, e.name, e.author, e.preview_revision, e.component_count,
             e.owner_user_id, e.created_at, e.netlistable, e.tags,
             ${CLASSIFICATION_COLUMNS}, NULL AS verdict, NULL AS category, NULL AS detail, NULL AS reason,
             NULL AS figure_revision,
             (SELECT r.revision FROM entry_references r
                INDEXED BY idx_entry_references_revision
              WHERE r.entry_id = e.id) AS reference_revision
           FROM gallery_entries e INDEXED BY idx_gallery_entries_card
           WHERE e.status = 'public'`,
    )
    .toArray();
  const mine = new Map(
    sql
      .exec<ReviewRow>(
        `SELECT r.* FROM ${activeReviews} r WHERE r.reviewer_id = ?
           AND r.verdict IN ('issue', 'pass') AND r.created_at = (
             SELECT MAX(created_at) FROM ${activeReviews} l
             WHERE l.entry_id = r.entry_id AND l.reviewer_id = r.reviewer_id
               AND l.verdict IN ('issue', 'pass'))`,
        reviewerId,
      )
      .toArray()
      .map((row) => [row.entry_id, row]),
  );
  const counts = new Map<string, number>();
  const passes = new Set<string>();
  const issues = new Set<string>();
  for (const row of countingReviews(sql)) {
    counts.set(row.entry_id, (counts.get(row.entry_id) ?? 0) + 1);
    if (row.verdict === "pass") passes.add(row.entry_id);
    else if (row.resolved_at === null) issues.add(row.entry_id);
  }
  const said = new Map<string, Record<string, number>>();
  for (const row of sql
    .exec<{ entry_id: string; verdict: string; count: number }>(
      // Each person's pass once, though two regions each took one.
      `SELECT r.entry_id, r.verdict, COUNT(DISTINCT CASE r.verdict
         WHEN 'pass' THEN r.reviewer_id ELSE r.id END) AS count
       FROM ${activeReviews} r
       CROSS JOIN gallery_entries e ON e.id = r.entry_id AND e.status = 'public'
         AND r.preview_revision = e.preview_revision
       WHERE ${COUNTED_REVIEW}
       GROUP BY r.entry_id, r.verdict`,
    )
    .toArray())
    said.set(row.entry_id, {
      ...said.get(row.entry_id),
      [row.verdict]: row.count,
    });
  // An open issue flags a drawing; a pass with none passes it.
  const outcome = (id: string) =>
    issues.has(id) ? "flagged" : passes.has(id) ? "passed" : undefined;
  const likes = new Map(
    sql
      .exec<{ entry_id: string; count: number }>(
        "SELECT entry_id, SUM(hearts) AS count FROM gallery_likes GROUP BY entry_id",
      )
      .toArray()
      .map((row) => [row.entry_id, row.count]),
  );
  const liked = new Set(
    sql
      .exec<{ entry_id: string }>(
        "SELECT entry_id FROM gallery_likes WHERE user_id = ?",
        reviewerId,
      )
      .toArray()
      .map((row) => row.entry_id),
  );
  const fixers = allFixers(sql);
  const cards = entries.map((entry) => {
    const own = mine.get(entry.id);
    return {
      id: entry.id,
      createdAt: entry.created_at,
      netlistable: entry.netlistable === 1,
      name: entry.name,
      author: entry.author,
      ...(fixers.has(entry.id) ? { fixedBy: fixers.get(entry.id) } : {}),
      previewRevision: entry.preview_revision,
      components: entry.component_count,
      tags: unwrapTags(entry.tags),
      classification: queueClassification(entry),
      reviews: counts.get(entry.id) ?? 0,
      issues: said.get(entry.id)?.issue ?? 0,
      comments: said.get(entry.id)?.comment ?? 0,
      passes: said.get(entry.id)?.pass ?? 0,
      likes: likes.get(entry.id) ?? 0,
      likedByViewer: liked.has(entry.id),
      mine: own ? shown(own, entry.preview_revision, reviewerId) : null,
      // Everyone sees every drawing; one's own is there to look at, as
      // others review it.
      ...(reviewerId && entry.owner_user_id === reviewerId
        ? {
            own: true,
            ...(outcome(entry.id) ? { outcome: outcome(entry.id) } : {}),
          }
        : {}),
      ...(entry.reference_revision
        ? { reference: { revision: entry.reference_revision } }
        : {}),
      ...(entry.verdict
        ? {
            comparison: {
              verdict: entry.verdict,
              category: entry.category ?? "",
              detail: entry.detail ?? "",
              reason: entry.reason ?? "",
              figureRevision: entry.figure_revision ?? "",
            },
          }
        : {}),
    };
  });
  const done = (card: (typeof cards)[number]) =>
    card.mine?.current === true || "own" in card;
  cards.sort(
    (a, b) =>
      Number(done(a)) - Number(done(b)) ||
      // A drawing with a reference to compare comes before one without.
      Number(!("reference" in a)) - Number(!("reference" in b)) ||
      a.reviews - b.reviews ||
      a.id.localeCompare(b.id, "en", { numeric: true }),
  );
  return Response.json({ entries: cards });
}

/**
 * Each listed entry's feedback at its current version, for its wall card:
 * the public open issues and comments the queue counts. An entry with
 * neither is absent.
 */
export function feedbackCountsOf(
  sql: SqlStorage,
  ids: readonly string[],
): Map<string, { issues: number; comments: number }> {
  const counts = new Map<string, { issues: number; comments: number }>();
  if (ids.length === 0) return counts;
  for (const row of sql
    .exec<{ entry_id: string; verdict: string; count: number }>(
      // The few reviews first, then each one's entry off the card index.
      `SELECT r.entry_id, r.verdict, COUNT(*) AS count
       FROM entry_reviews r INDEXED BY idx_entry_reviews_entry
       CROSS JOIN gallery_entries e INDEXED BY idx_gallery_entries_card
         ON e.id = r.entry_id AND e.preview_revision = r.preview_revision
       WHERE r.entry_id IN (${ids.map(() => "?").join(", ")})
         AND r.inactive = 0 AND r.verdict <> 'pass' AND ${COUNTED_REVIEW}
       GROUP BY r.entry_id, r.verdict`,
      ...ids,
    )
    .toArray()) {
    const found = counts.get(row.entry_id) ?? { issues: 0, comments: 0 };
    if (row.verdict === "issue") found.issues = row.count;
    else found.comments = row.count;
    counts.set(row.entry_id, found);
  }
  return counts;
}

/**
 * The Owner's lists: open issues at each entry's current version, and the
 * entries whose current reviews disagree.
 */
export function reviewIssues(sql: SqlStorage): Response {
  const rows = countingReviews(sql);
  const byEntry = new Map<string, ReviewRow[]>();
  for (const row of rows)
    byEntry.set(row.entry_id, [...(byEntry.get(row.entry_id) ?? []), row]);
  return Response.json({
    issues: rows
      .filter((row) => row.verdict === "issue" && row.resolved_at === null)
      .map((row) => shown(row, row.preview_revision)),
    disputed: [...byEntry]
      .filter(
        ([, reviews]) =>
          reviews.some((row) => row.verdict === "pass") &&
          reviews.some(
            (row) => row.verdict === "issue" && row.resolved_at === null,
          ),
      )
      .map(([id]) => id)
      .sort(),
  });
}

/** The Owner marks an issue resolved; the row itself stays. */
export function resolveReview(sql: SqlStorage, body: unknown): Response {
  if (!isRecord(body))
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  const found = sql
    .exec<{ id: string }>(
      "SELECT id FROM entry_reviews WHERE id = ? AND entry_id = ? AND verdict = 'issue' AND inactive=0",
      String(body.reviewId ?? ""),
      String(body.entryId ?? ""),
    )
    .toArray()[0];
  if (!found) return Response.json({ error: "not-found" }, { status: 404 });
  sql.exec(
    "UPDATE entry_reviews SET resolved_at = ?, resolved_by = ? WHERE id = ?",
    new Date().toISOString(),
    String(body.resolvedBy ?? ""),
    found.id,
  );
  return Response.json({ ok: true });
}

/** An issue's author changes its reasons; nobody else does. */
export function retagReview(sql: SqlStorage, body: unknown): Response {
  if (!isRecord(body))
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  const flags = reviewFlags(body.flags);
  if (!flags || !Array.isArray(body.flags))
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  const found = sql
    .exec<{ id: string; reviewer_id: string }>(
      `SELECT id, reviewer_id FROM entry_reviews WHERE id = ? AND entry_id = ?
         AND verdict = 'issue' AND inactive=0 AND visibility = 'public'`,
      String(body.reviewId ?? ""),
      String(body.entryId ?? ""),
    )
    .toArray()[0];
  if (!found) return Response.json({ error: "not-found" }, { status: 404 });
  if (found.reviewer_id !== String(body.reviewerId ?? ""))
    return Response.json({ error: "not-yours" }, { status: 403 });
  sql.exec(
    "UPDATE entry_reviews SET flags = ? WHERE id = ?",
    flags.join(","),
    found.id,
  );
  return Response.json({ ok: true });
}

/**
 * Each person's work in this store: reviews written (passes, issues;
 * comments apart) and
 * fixes made (how many, of how many circuits, objects changed, issues
 * answered). Every review and fix counts once, current or not.
 */
export function reviewPeople(sql: SqlStorage): Response {
  const people = new Map<
    string,
    {
      name: string;
      reviews: number;
      passes: number;
      issues: number;
      comments: number;
      fixes: number;
      circuits: number;
      changes: number;
      addressed: number;
    }
  >();
  const person = (id: string, name: string) => {
    const found = people.get(id) ?? {
      name,
      reviews: 0,
      passes: 0,
      issues: 0,
      comments: 0,
      fixes: 0,
      circuits: 0,
      changes: 0,
      addressed: 0,
    };
    people.set(id, found);
    return found;
  };
  for (const row of sql
    .exec<{
      reviewer_id: string;
      reviewer_name: string;
      reviews: number;
      passes: number;
      issues: number;
      comments: number;
    }>(
      `SELECT reviewer_id, MAX(reviewer_name) AS reviewer_name,
         SUM(verdict IN ('pass', 'issue')) AS reviews,
         SUM(verdict = 'pass') AS passes, SUM(verdict = 'issue') AS issues,
         SUM(verdict = 'comment') AS comments
       FROM ${activeReviews} GROUP BY reviewer_id`,
    )
    .toArray())
    Object.assign(person(row.reviewer_id, row.reviewer_name), {
      reviews: row.reviews,
      passes: row.passes,
      issues: row.issues,
      comments: row.comments,
    });
  for (const row of fixTotals(sql))
    Object.assign(person(row.editor_id, row.editor_name), {
      fixes: row.fixes,
      circuits: row.circuits,
      changes: row.devices + row.wires + row.labels,
      addressed: row.addressed,
    });
  return Response.json({
    people: [...people.values()]
      .sort((a, b) => b.reviews + b.fixes - (a.reviews + a.fixes))
      .map(({ name, ...work }) => ({ person: name, ...work })),
  });
}
