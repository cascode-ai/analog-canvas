import { ReviewMessageActions, type useReviewActions } from "./review-actions";
import { useEffect, useRef, useState } from "react";
import {
  flagLabel,
  type ShownReview,
  type ShownReviewReply,
} from "../review-queue";
import type { ReplyDraft, useReviewReplyDraft } from "./review-reply-draft";

const short = (revision: string) => revision.slice(0, 7);
export const reviewMessageId = (id: string) => `review-message-${id}`;
const versionPath = (entryId: string) =>
  `/api/gallery/${encodeURIComponent(entryId)}/reviews/versions`;

function quotedMessage(message: ShownReview | ShownReviewReply): string {
  if (message.deleted) return "";
  const words =
    message.note ||
    ("flags" in message ? message.flags.map(flagLabel).join(", ") : "");
  return words.length <= 160 ? words : words.slice(0, 159) + "…";
}

function ReplyComposer({
  draft,
  target,
  entryId,
  currentRevision,
  linkVersions,
  fetchLike,
  sending,
  error,
  onDraft,
  onSubmit,
}: {
  draft: ReplyDraft;
  target: { reviewer: string; quote: string; href?: string };
  entryId: string;
  currentRevision: string;
  linkVersions: boolean;
  fetchLike: typeof fetch;
  sending: boolean;
  error: string | null;
  onDraft: (draft: ReplyDraft | null) => void;
  onSubmit: () => Promise<void>;
}) {
  const [revisions, setRevisions] = useState<string[]>([]);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    if (!linkVersions) return;
    const abort = new AbortController();
    void fetchLike(versionPath(entryId), {
      credentials: "same-origin",
      signal: abort.signal,
    })
      .then(async (response) => {
        if (!response.ok) return;
        const payload = (await response.json()) as { revisions?: string[] };
        if (!abort.signal.aborted && Array.isArray(payload.revisions))
          setRevisions(
            payload.revisions.filter(
              (revision) => typeof revision === "string",
            ),
          );
      })
      .catch(() => {
        // The current revision is already known from the drawing.
      });
    return () => abort.abort();
  }, [entryId, fetchLike, linkVersions]);
  const options = new Set([currentRevision, ...revisions]);
  if (draft.referenceRevision) options.add(draft.referenceRevision);
  const notice =
    error ??
    (draft.unconfirmed && !sending
      ? "The last reply could not be confirmed. Try again."
      : null);

  return (
    <form
      className="review-reply-compose"
      data-testid="review-reply-compose"
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit();
      }}
    >
      <span>
        Replying to{" "}
        {target.href ? (
          <a href={target.href}>{target.reviewer}</a>
        ) : (
          <strong>{target.reviewer}</strong>
        )}
      </span>
      {target.quote ? <blockquote>{target.quote}</blockquote> : null}
      <textarea
        ref={input}
        className="review-note"
        aria-label={`Reply to ${target.reviewer}`}
        maxLength={1000}
        rows={3}
        value={draft.note}
        readOnly={sending || draft.unconfirmed}
        onChange={(event) => onDraft({ ...draft, note: event.target.value })}
      />
      {linkVersions || draft.referenceRevision ? (
        <label>
          Published version
          <select
            value={draft.referenceRevision ?? ""}
            disabled={sending || draft.unconfirmed}
            onChange={(event) => {
              const { referenceRevision: _previous, ...rest } = draft;
              const revision = event.target.value;
              onDraft(
                revision ? { ...rest, referenceRevision: revision } : rest,
              );
            }}
          >
            <option value="">No version linked</option>
            {[...options].map((revision) => (
              <option key={revision} value={revision}>
                {short(revision)}
                {revision === currentRevision ? " (current)" : ""}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <div className="review-reply-actions">
        <button type="submit" disabled={sending || !draft.note.trim()}>
          {sending ? "Posting…" : "Post reply"}
        </button>
        <button type="button" disabled={sending} onClick={() => onDraft(null)}>
          Cancel
        </button>
      </div>
      {notice ? (
        <span role="alert" className="review-message error">
          {notice}
        </span>
      ) : null}
    </form>
  );
}

export function ReviewConversation({
  item,
  expanded,
  signedIn,
  drawingOwner,
  currentRevision,
  fetchLike,
  drafts,
  actions,
  onOpen,
}: {
  item: ShownReview;
  expanded: boolean;
  signedIn: boolean;
  drawingOwner: boolean;
  currentRevision: string;
  fetchLike: typeof fetch;
  actions: ReturnType<typeof useReviewActions>;
  drafts: ReturnType<typeof useReviewReplyDraft>;
  onOpen: () => void;
}) {
  const { draft, change, submit, sending, error } = drafts;
  const replies = item.replies ?? [];
  const count = replies.filter((reply) => !reply.deleted).length;
  const message = new Map<string, ShownReviewReply | ShownReview>([
    [item.id, item],
    ...replies.map((reply) => [reply.id, reply] as const),
  ]);
  const replyAction = (targetId: string) => {
    const sameTarget =
      draft?.reviewId === item.id && draft.targetId === targetId;
    const busy = sending || (!sameTarget && !!draft?.note.trim());
    return (
      <button
        type="button"
        className="review-reply-button"
        disabled={busy}
        onClick={() => {
          onOpen();
          if (!sameTarget)
            change({
              id: crypto.randomUUID(),
              reviewId: item.id,
              targetId,
              note: "",
              unconfirmed: false,
            });
        }}
      >
        Reply
      </button>
    );
  };
  const draftHere = draft?.reviewId === item.id ? draft : null;
  const target = draftHere ? message.get(draftHere.targetId) : null;
  return (
    <>
      {signedIn || replies.length ? (
        <div className="review-conversation-summary">
          {signedIn && !item.deleted ? replyAction(item.id) : null}
          {replies.length ? (
            <span aria-live="polite">
              {count} {count === 1 ? "reply" : "replies"}
            </span>
          ) : null}
        </div>
      ) : null}
      {expanded && replies.length ? (
        <ul className="review-replies" aria-label="Replies">
          {replies.map((reply) => {
            const answered = message.get(reply.targetId);
            const quote = answered ? quotedMessage(answered) : "";
            return (
              <li
                key={reply.id}
                id={reviewMessageId(reply.id)}
                data-testid="review-reply"
                tabIndex={-1}
              >
                {reply.deleted ? (
                  <span>Deleted</span>
                ) : (
                  <>
                    <strong>{reply.mine ? "You" : reply.reviewer}</strong>
                    <p className="review-reply-target">
                      {answered ? (
                        <a href={`#${reviewMessageId(answered.id)}`}>
                          In reply to {answered.reviewer}
                        </a>
                      ) : (
                        "In reply to an unavailable message"
                      )}
                      {quote ? <q>{quote}</q> : null}
                    </p>
                    <p className="review-reply-text">{reply.note}</p>
                    {reply.referenceRevision ? (
                      <a
                        className="review-reply-version"
                        href={`${versionPath(item.entryId)}/${encodeURIComponent(reply.referenceRevision)}/preview.svg`}
                        target="_blank"
                        rel="noopener"
                        title={reply.referenceRevision}
                      >
                        Published version {short(reply.referenceRevision)} ↗
                      </a>
                    ) : null}
                    {signedIn ? replyAction(reply.id) : null}
                    {signedIn ? (
                      <ReviewMessageActions
                        item={item}
                        reply={reply}
                        actions={actions}
                      />
                    ) : null}
                  </>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {expanded && signedIn && draftHere ? (
        <ReplyComposer
          key={draftHere.targetId}
          draft={draftHere}
          target={
            target
              ? {
                  reviewer: target.reviewer,
                  quote: quotedMessage(target),
                  href: `#${reviewMessageId(target.id)}`,
                }
              : { reviewer: "an unavailable message", quote: "" }
          }
          entryId={item.entryId}
          currentRevision={currentRevision}
          linkVersions={drawingOwner && item.revision !== currentRevision}
          fetchLike={fetchLike}
          sending={sending}
          error={error}
          onDraft={change}
          onSubmit={submit}
        />
      ) : null}
    </>
  );
}
