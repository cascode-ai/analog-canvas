import { changeReview } from "./gallery-review-changes";
import { sha256Hex } from "@icm/derived";
import type { SessionUser } from "./auth";
import type { DurableObjectStateLike } from "./gallery-store";
import { ensureGalleryCommandReceipts } from "./gallery-lifecycle-command";
import { resolveReview, retagReview } from "./gallery-store-reviews";

/**
 * Authority (the Owner resolves an issue; its author, with `flags`, changes
 * its reasons), the change and its retry receipt share the review writer's
 * transaction.
 */
export function reviewCommand(
  state: DurableObjectStateLike,
  body: Record<string, unknown>,
  apply: boolean,
): Response {
  const sql = state.storage.sql;
  const user = body.user as SessionUser | undefined;
  if (body.change && user)
    return state.storage.transactionSync(() =>
      changeReview(sql, body, user.id, apply),
    );
  const retag = Array.isArray(body.flags);
  if (!user || (!retag && !user.isOwner))
    return Response.json({ error: "owner-only" }, { status: 403 });
  ensureGalleryCommandReceipts(sql);
  return state.storage.transactionSync(() => {
    const read = () =>
      sql
        .exec<{
          resolved_at: string | null;
          resolved_by: string | null;
          flags: string;
          reviewer_id: string;
          visibility: string;
        }>(
          "SELECT resolved_at,resolved_by,flags,reviewer_id,visibility FROM entry_reviews WHERE id=? AND entry_id=? AND verdict='issue' AND inactive=0",
          String(body.reviewId),
          String(body.entryId),
        )
        .toArray()[0];
    const row = read();
    if (!row || (retag && row.visibility !== "public"))
      return Response.json({ error: "not-found" }, { status: 404 });
    if (retag && row.reviewer_id !== user.id)
      return Response.json({ error: "not-yours" }, { status: 403 });
    const signature = (value: typeof row) =>
      retag
        ? "review-flags:" + sha256Hex(value.flags)
        : "review:" +
          sha256Hex(JSON.stringify([value.resolved_at, value.resolved_by]));
    if (!apply)
      return Response.json({
        state: signature(row),
        resolved: row.resolved_at !== null,
      });
    const previous = sql
      .exec<{ binding: string; status: string }>(
        "SELECT binding,status FROM gallery_lifecycle_commands WHERE user_id=? AND command_id=?",
        user.id,
        String(body.commandId),
      )
      .toArray()[0];
    if (previous && previous.binding !== body.binding)
      return Response.json({ error: "command-reused" }, { status: 409 });
    if (previous)
      return Response.json({
        state: signature(row),
        superseded: previous.status !== signature(row),
      });
    if (
      sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM gallery_lifecycle_commands WHERE user_id=?",
          user.id,
        )
        .toArray()[0]!.n >= 10000
    )
      return Response.json({ error: "command-receipts-full" }, { status: 503 });
    if (retag) {
      const result = retagReview(sql, {
        entryId: body.entryId,
        reviewId: body.reviewId,
        reviewerId: user.id,
        flags: body.flags,
      });
      if (!result.ok) return result;
    } else if (row.resolved_at === null) {
      const result = resolveReview(sql, {
        entryId: body.entryId,
        reviewId: body.reviewId,
        resolvedBy: user.displayName,
      });
      if (!result.ok) return result;
    }
    const receipt = signature(read()!);
    sql.exec(
      "INSERT INTO gallery_lifecycle_commands VALUES (?,?,?,?,?)",
      user.id,
      String(body.commandId),
      String(body.binding),
      String(body.entryId),
      receipt,
    );
    return Response.json({ state: receipt, superseded: false });
  });
}
