import { NOTE_LIMIT, REVIEW_REPLY_ID_PREFIX } from "./gallery-store-reviews";
import { sha256Hex } from "@icm/derived";
import { isRecord, type SqlStorage } from "./gallery-store";

const UNDO_WINDOW_MS = 30000;
const fail = (error: string, status = 409) =>
  Response.json({ error }, { status });
type Change = {
  key: string;
  binding: string;
  action: string;
  before: string;
  at: number;
};
type Message = {
  reviewer_id: string;
  preview_revision: string;
  verdict: string;
  note: string;
  history: string;
  inactive: number;
  resolved_at: string | null;
};

// Keep the audit trail on the writer-owned row so the interaction stream,
// account erasure and Reviews backups carry exactly the same history.
export function changeReview(
  sql: SqlStorage,
  body: Record<string, unknown>,
  actor: string,
  apply: boolean,
) {
  const { change, commandId, entryId, reviewId } = body;
  if (!isRecord(change) || typeof commandId !== "string")
    return fail("invalid-fields", 400);
  const reply =
    typeof reviewId === "string" && reviewId.startsWith(REVIEW_REPLY_ID_PREFIX);
  const row = sql
    .exec<Message>(
      reply
        ? `SELECT m.*,r.preview_revision,'reply' AS verdict FROM entry_review_replies m
 JOIN entry_reviews r ON r.id=m.review_id JOIN gallery_entries e ON r.entry_id=e.id
 WHERE r.entry_id=? AND m.id=? AND r.visibility='public' AND e.status='public'`
        : `SELECT r.* FROM entry_reviews r JOIN gallery_entries e ON r.entry_id=e.id
 WHERE r.entry_id=? AND r.id=? AND r.visibility='public' AND e.status='public'`,
      entryId,
      reviewId,
    )
    .toArray()[0];
  if (!row) return fail("not-found", 404);
  if (row.reviewer_id !== actor) return fail("not-yours", 403);
  if (change.revision !== row.preview_revision) return fail("wrong-revision");
  const { action } = change;
  let note = typeof change.note === "string" ? change.note.trim() : "";
  if (typeof action !== "string") return fail("invalid-fields", 400);
  const comment = row.verdict === "comment";
  const allowed =
    action === "withdraw"
      ? row.verdict === "issue" || row.verdict === "pass"
      : action === "edit"
        ? comment && note && note.length <= NOTE_LIMIT
        : (action === "delete" || action === "undo") && (comment || reply);
  if (!allowed) return fail("invalid-fields", 400);
  const history = JSON.parse(row.history) as Change[];
  const binding = sha256Hex(JSON.stringify([action, note, change.deletion]));
  const prior = history.find((event) => event.key === commandId);
  if (prior && prior.binding !== binding) return fail("command-reused");
  const result = () => {
    const last = history.at(-1);
    return Response.json({
      ok: true,
      state: sha256Hex(JSON.stringify(history)),
      superseded: !!prior && last !== prior,
      ...(last?.action === "delete"
        ? { undoMs: Math.max(0, last.at + UNDO_WINDOW_MS - Date.now()) }
        : {}),
    });
  };
  if (!apply || prior) return result();
  if (action === "undo") {
    const last = history.at(-1);
    if (
      last?.action !== "delete" ||
      last.key !== change.deletion ||
      Date.now() - last.at > UNDO_WINDOW_MS
    )
      return fail("undo-unavailable");
    note = last.before;
  } else if (row.inactive) return fail("action-superseded");
  if (action === "withdraw") {
    if (row.resolved_at) return fail("already-resolved");
    note = row.note;
  }
  if (action === "delete") note = "";
  history.push({
    key: commandId,
    binding,
    action,
    before: row.note,
    at: Date.now(),
  });
  const journal = JSON.stringify(history);
  // Keep room for a deletion and its Undo below the store's row limit.
  if (
    new TextEncoder().encode(journal).length > 1024 * 1024 &&
    action === "edit"
  )
    return fail("history-full", 409);
  sql.exec(
    `UPDATE ${reply ? "entry_review_replies" : "entry_reviews"} SET note=?,inactive=?,history=? WHERE id=?`,
    note,
    Number(action === "delete" || action === "withdraw"),
    journal,
    reviewId,
  );
  return result();
}
