import { ReviewIcon, sendControl } from "./review-icon";
import { ReviewMessageActions, type ReviewActions } from "./review-actions";
import { dateTimeLabel } from "../date-label";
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

type Message = ShownReview | ShownReviewReply;
const author = (message: Message) => (message.mine ? "You" : message.reviewer);

export function MessageByline({ message }: { message: Message }) {
  if (message.deleted) return null;
  return (
    <span className="review-byline">
      <strong>{author(message)}</strong>{" "}
      <time dateTime={message.at} title={message.at}>
        {dateTimeLabel(message.at)}
      </time>
      {"edited" in message && message.edited ? " · Edited" : null}
    </span>
  );
}

function CopyMessageLink({ entryId, id }: { entryId: string; id: string }) {
  const [result, setResult] = useState("");
  const copy = async () => {
    const url = new URL(window.location.href);
    url.hash = "";
    url.searchParams.set("id", entryId);
    url.searchParams.set("message", id);
    try {
      await navigator.clipboard.writeText(url.href);
      setResult("Link copied");
    } catch {
      setResult(url.href);
    }
  };
  return (
    <>
      <button
        type="button"
        aria-label="Copy link"
        title="Copy link"
        onClick={() => void copy()}
        onBlur={() => {
          if (result === "Link copied") setResult("");
        }}
      >
        <svg
          viewBox="0 0 20 20"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        >
          <path d="M8 6l3-3a4.25 4.25 0 0 1 6 6l-3 3M6 8l-3 3a4.25 4.25 0 0 0 6 6l3-3M7 13l6-6" />
        </svg>
      </button>
      {result === "Link copied" ? (
        <span role="status">{result}</span>
      ) : result ? (
        <input
          readOnly
          aria-label="Message link"
          onFocus={(e) => e.target.select()}
          value={result}
        />
      ) : null}
    </>
  );
}

function MessageActions({
  item,
  message,
  reply,
  actions,
}: {
  item: ShownReview;
  message: Message;
  actions: ReviewActions | undefined;
  reply: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  return (
    <div
      className="review-message-actions"
      data-message-id={message.id}
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          event.stopPropagation();
          setOpen(false);
          toggle.current?.focus();
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      {reply}
      {item.public ? (
        <CopyMessageLink entryId={item.entryId} id={message.id} />
      ) : null}
      <button
        type="button"
        ref={toggle}
        aria-label="More"
        title="More"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <svg viewBox="0 0 20 20" aria-hidden="true" fill="currentColor">
          {[4, 10, 16].map((x) => (
            <circle key={x} cx={x} cy="10" r="1.6" />
          ))}
        </svg>
      </button>
      {open ? (
        <div role="group" aria-label="Message actions">
          <a
            href={
              versionPath(item.entryId) +
              "/" +
              encodeURIComponent(item.revision) +
              "/preview.svg"
            }
            target="_blank"
            rel="noopener"
            title={item.revision}
          >
            View version {short(item.revision)} ↗
          </a>
        </div>
      ) : null}
      {actions ? (
        <ReviewMessageActions
          item={item}
          reply={"reviewId" in message ? message : undefined}
          actions={actions}
          open={open}
          close={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}

function quotedMessage(message: ShownReview | ShownReviewReply): string {
  const words =
    message.note ||
    ("flags" in message ? message.flags.map(flagLabel).join(", ") : "");
  return words.length <= 160 ? words : words.slice(0, 159) + "…";
}

export function ReplyComposer({
  draft,
  item,
  onOpen,
  entryId,
  currentRevision,
  linkVersions,
  fetchLike,
  drafts,
}: {
  draft: ReplyDraft;
  item: ShownReview | undefined;
  onOpen: () => void;
  entryId: string;
  currentRevision: string;
  linkVersions: boolean;
  fetchLike: typeof fetch;
  drafts: ReturnType<typeof useReviewReplyDraft>;
}) {
  const { sending, error, change: onDraft, submit: onSubmit } = drafts;
  const sendButton = sendControl("reply", sending, draft.unconfirmed);
  const candidate =
    item?.id === draft.targetId
      ? item
      : item?.replies?.find((reply) => reply.id === draft.targetId);
  const target = candidate?.deleted ? undefined : candidate;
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
        {target && item ? (
          <a href={"#" + reviewMessageId(target.id)} onClick={onOpen}>
            {author(target)}
          </a>
        ) : (
          "an unavailable message"
        )}
        {item ? " · version " + short(item.revision) : null}
      </span>
      {target ? <blockquote>{quotedMessage(target)}</blockquote> : null}
      <div className="review-input">
        <textarea
          ref={input}
          className="review-note"
          aria-label={target ? "Reply to " + author(target) : "Reply draft"}
          maxLength={1000}
          rows={2}
          value={draft.note}
          readOnly={sending || draft.unconfirmed}
          onChange={(event) => onDraft({ ...draft, note: event.target.value })}
        />
        <div className="review-send-tools">
          <button
            type="button"
            title="Cancel"
            aria-label="Cancel"
            disabled={sending}
            onClick={() => onDraft(null)}
          >
            <ReviewIcon name="close" />
          </button>
          <button
            type="submit"
            className="review-send"
            title={sendButton.label}
            aria-label={sendButton.label}
            disabled={sending || !draft.note.trim() || !target}
          >
            <ReviewIcon name={sendButton.icon} />
          </button>
        </div>
      </div>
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
  actions,
  drafts,
  onOpen,
}: {
  item: ShownReview;
  expanded: boolean;
  signedIn: boolean;
  actions: ReviewActions;
  drafts: ReturnType<typeof useReviewReplyDraft>;
  onOpen: () => void;
}) {
  const { draft, change, sending } = drafts;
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
        aria-label="Reply"
        title="Reply"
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
        <svg
          viewBox="0 0 20 20"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M8 4 2 9l6 5M3 9h7q7 0 7 8" />
        </svg>
      </button>
    );
  };
  return (
    <>
      <div className="review-conversation-summary">
        <MessageActions
          item={item}
          message={item}
          actions={signedIn ? actions : undefined}
          reply={signedIn && !item.deleted ? replyAction(item.id) : null}
        />
        {replies.length ? (
          <span aria-live="polite">
            {count} {count === 1 ? "reply" : "replies"}
          </span>
        ) : null}
      </div>
      {expanded && replies.length ? (
        <ul className="review-replies" aria-label="Replies">
          {replies.map((reply) => {
            if (reply.deleted)
              return (
                <li
                  key={reply.id}
                  id={reviewMessageId(reply.id)}
                  data-testid="review-reply"
                  tabIndex={-1}
                >
                  Deleted
                </li>
              );
            const answered = message.get(reply.targetId);

            return (
              <li
                key={reply.id}
                id={reviewMessageId(reply.id)}
                data-testid="review-reply"
                tabIndex={-1}
              >
                <MessageByline message={reply} />{" "}
                {reply.targetId !== item.id ? (
                  <p className="review-reply-target">
                    {answered ? (
                      <a href={`#${reviewMessageId(answered.id)}`}>
                        In reply to {author(answered)}
                      </a>
                    ) : (
                      "In reply to an unavailable message"
                    )}
                  </p>
                ) : null}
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
                <MessageActions
                  item={item}
                  message={reply}
                  actions={signedIn ? actions : undefined}
                  reply={signedIn ? replyAction(reply.id) : null}
                />
              </li>
            );
          })}
        </ul>
      ) : null}
    </>
  );
}
