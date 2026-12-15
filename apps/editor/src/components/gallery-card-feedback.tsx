/**
 * A circuit's feedback on its opened card: what readers and reusers said
 * about this version, read by anyone and added to by a signed-in reader,
 * through Review's own feedback requests, drafts and message actions.
 * Pointing at a part, boxing a region, passing and the reference stay in
 * Review, one link away.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { announceGalleryChange } from "../gallery-client";
import { dateLabel } from "../date-label";
import {
  feedbackCounts,
  flagLabel,
  openIssue,
  readableFeedback,
  reviewAddress,
  type ReviewAnchor,
  type ShownReview,
  type ShownReviewReply,
} from "../review-queue";
import {
  setFeedbackCounts,
  type FeedbackEntry,
} from "./gallery-card-feedback-counts";
import { AddFeedback } from "./gallery-feedback-button";
import { useFeedback } from "./review-feedback";
import {
  readReviewDraft,
  saveReviewDraft,
  submitReviewDraft,
  type ReviewSubmission,
} from "./review-draft";
import { useReviewReplyDraft } from "./review-reply-draft";
import {
  ReviewMessageActions,
  useReviewActions,
  type ReviewActions,
} from "./review-actions";
import { sendControl } from "./review-icon";
import "./gallery-card-feedback.css";

type Message = ShownReview | ShownReviewReply;
type ReplyDrafts = ReturnType<typeof useReviewReplyDraft>;

function FlagIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="13"
      height="13"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5 21V4h11l-2 4 2 4H5" />
    </svg>
  );
}

function Byline({ message }: { message: Message }) {
  return (
    <span className="gcf-by">
      <strong>{message.mine ? "You" : message.reviewer}</strong>
      <time dateTime={message.at} title={message.at}>
        {dateLabel(message.at)}
      </time>
      {"edited" in message && message.edited ? <span>· Edited</span> : null}
    </span>
  );
}

/** Reply, and the writer's own Edit, Delete or Withdraw behind ⋯. */
function MessageTools({
  item,
  reply,
  signedIn,
  actions,
  drafts,
}: {
  item: ShownReview;
  reply?: ShownReviewReply;
  signedIn: boolean;
  actions: ReviewActions;
  drafts: ReplyDrafts;
}) {
  const [open, setOpen] = useState(false);
  const message = reply ?? item;
  if (!signedIn || message.deleted) return null;
  const changeable =
    item.public &&
    message.mine &&
    (!!reply || !(item.withdrawn || item.resolved));
  const replying =
    drafts.draft?.reviewId === item.id && drafts.draft.targetId === message.id;
  return (
    <>
      <button
        type="button"
        className="gcf-link"
        disabled={drafts.sending || (!replying && !!drafts.draft?.note.trim())}
        onClick={() =>
          drafts.change(
            replying
              ? null
              : {
                  id: crypto.randomUUID(),
                  reviewId: item.id,
                  targetId: message.id,
                  note: "",
                  unconfirmed: false,
                },
          )
        }
      >
        Reply
      </button>
      {changeable ? (
        <button
          type="button"
          className="gcf-link"
          aria-label="More"
          title="More"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          ⋯
        </button>
      ) : null}
      <ReviewMessageActions
        item={item}
        reply={reply}
        actions={actions}
        open={open}
        close={() => setOpen(false)}
      />
    </>
  );
}

function ReplyForm({ drafts }: { drafts: ReplyDrafts }) {
  const { draft, change, submit, sending, error } = drafts;
  if (!draft) return null;
  const button = sendControl("reply", sending, draft.unconfirmed);
  return (
    <form
      className="gcf-reply"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <textarea
        autoFocus
        rows={1}
        maxLength={1000}
        aria-label="Reply"
        placeholder="Reply…"
        value={draft.note}
        readOnly={sending || draft.unconfirmed}
        onChange={(event) => change({ ...draft, note: event.target.value })}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey))
            void submit();
          // Esc drops the reply; the card stays open.
          if (event.key === "Escape" && !sending) {
            event.preventDefault();
            event.stopPropagation();
            change(null);
          }
        }}
      />
      <button
        type="submit"
        className="gcf-send"
        disabled={sending || !draft.note.trim()}
      >
        {button.icon === "send" ? "Reply" : button.label}
      </button>
      {error || draft.unconfirmed ? (
        <span role="alert" className="gcf-error">
          {error ?? "The last reply could not be confirmed. Try again."}
        </span>
      ) : null}
    </form>
  );
}

export default function GalleryCardFeedback({
  entry,
  viewerId,
  own,
  startWriting,
  compactWhenEmpty = false,
  onSignIn,
}: {
  entry: FeedbackEntry;
  viewerId: string | null | undefined;
  /** The reader drew it: they comment and reply, but raise no issue. */
  own: boolean;
  /** Opened from the bubble: the reader came to write. */
  startWriting: boolean;
  compactWhenEmpty?: boolean;
  /** Close the card and offer the header's sign-in choices. */
  onSignIn: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const viewer = viewerId ?? undefined;
  // A server mid-rollout may list no version, and a newer one may have been
  // published since the wall was read; a refused post learns the current one.
  const listed = entry.previewRevision ?? "";
  const [newer, setNewer] = useState<{ from: string; to: string } | null>(null);
  const version = newer?.from === listed ? newer.to : listed;
  const feedback = useFeedback(entry.id, version, fetch, viewer, onSignIn);
  const actions = useReviewActions(
    entry.id,
    viewer,
    fetch,
    feedback.reloadAfterChange,
    onSignIn,
  );
  const drafts = useReviewReplyDraft(
    entry.id,
    viewerId ?? null,
    feedback.sendReply,
    feedback.rememberReply,
  );
  const inReview = (message?: string) => reviewAddress(entry.id, message);

  // Review's own draft of this circuit, so the words, and a place picked
  // there, carry between this card and Review, a reload and a sign-in.
  const draftKey = viewerId
    ? `canvas-review-draft:${viewerId}:${entry.id}`
    : null;
  const [text, setText] = useState("");
  const [issue, setIssue] = useState(false);
  const kind = issue && !own ? "issue" : "comment";
  const [anchor, setAnchor] = useState<ReviewAnchor | null>(null);
  const [wroteOn, setWroteOn] = useState<string | null>(null);
  const [anchorOn, setAnchorOn] = useState<string | null>(null);
  const [pending, setPending] = useState<ReviewSubmission | null>(null);
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [restored, setRestored] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const clearDraft = () => {
    setText("");
    setIssue(false);
    setAnchor(null);
    setWroteOn(null);
    setAnchorOn(null);
  };
  useLayoutEffect(() => {
    const saved = draftKey ? readReviewDraft(draftKey) : null;
    setText(saved?.body.note ?? "");
    setIssue(saved?.body.kind === "issue");
    setAnchor(saved?.body.anchor ?? null);
    setWroteOn(saved?.wroteOn ?? null);
    setAnchorOn(saved?.body.anchor ? (saved.anchorOn ?? saved.wroteOn) : null);
    setPending(saved?.pending ? saved.body : null);
    setStatus(
      saved?.pending ? "Awaiting confirmation. Send again to confirm." : null,
    );
    setRestored(draftKey);
  }, [draftKey]);
  useLayoutEffect(() => {
    if (!draftKey || restored !== draftKey || pending || sending) return;
    saveReviewDraft(
      draftKey,
      text || anchor || issue
        ? {
            body: { kind, revision: version, note: text, anchor },
            wroteOn: wroteOn ?? version,
            anchorOn: anchor ? anchorOn : null,
            pending: false,
          }
        : null,
    );
  }, [
    draftKey,
    restored,
    pending,
    sending,
    text,
    issue,
    kind,
    anchor,
    wroteOn,
    anchorOn,
    version,
  ]);
  // A place picked on an earlier drawing may have moved: Review checks it.
  const placeMoved = !pending && !!anchor && anchorOn !== version;

  const { items, readStatus } = feedback;
  useEffect(() => {
    if (readStatus !== "ready") return;
    const { issues, comments } = feedbackCounts(items, version);
    setFeedbackCounts(entry, { issues, comments });
  }, [entry, items, readStatus, version]);

  const said = readableFeedback(
    items.filter((item) => item.entryId === entry.id),
  );
  const current = said.filter((item) => item.revision === version);
  const earlier = said.length - current.length;

  useEffect(() => {
    if (startWriting && viewerId && readStatus === "ready" && !current.length)
      field.current?.focus({ preventScroll: true });
    // Once, when the list first arrives empty.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startWriting, viewerId, readStatus]);

  async function send() {
    if (!draftKey || sending || placeMoved) return;
    const body = pending ?? {
      kind,
      revision: version,
      note: text.trim(),
      anchor,
    };
    if (!body.note) return;
    setSending(true);
    setStatus(null);
    try {
      const result = await submitReviewDraft(
        draftKey,
        {
          body,
          wroteOn: wroteOn ?? body.revision,
          anchorOn: body.anchor ? anchorOn : null,
        },
        feedback.send,
      );
      if ("item" in result) {
        setPending(null);
        clearDraft();
        feedback.refresh();
        announceGalleryChange({ entryId: entry.id });
        return;
      }
      setPending(result.pending ? body : null);
      if (result.revision) setNewer({ from: listed, to: result.revision });
      setStatus(
        result.revision
          ? "This circuit has a newer version. Send again to post on it, or open it in Review first."
          : result.error,
      );
    } finally {
      setSending(false);
    }
  }
  const button = sendControl(kind, sending, !!pending);

  const message = (item: ShownReview) => (
    <article
      key={item.id}
      className={`gcf-item is-${item.kind}${openIssue(item) ? " is-open" : ""}`}
      data-testid="gallery-feedback-item"
    >
      <div className="gcf-item-head">
        <span
          className="gcf-num"
          title={
            item.kind === "issue"
              ? openIssue(item)
                ? "Open issue"
                : item.withdrawn
                  ? "Withdrawn issue"
                  : "Resolved issue"
              : "Comment"
          }
        >
          {item.number}
        </span>
        {item.deleted ? (
          <span className="gcf-by">Deleted</span>
        ) : (
          <Byline message={item} />
        )}
      </div>
      {item.deleted ? null : <p className="gcf-note">{item.note}</p>}
      <div className="gcf-item-foot">
        {item.kind === "issue" && !item.deleted ? (
          <span className="gcf-flag">
            {openIssue(item)
              ? item.flags.map(flagLabel).join(", ") || "Issue"
              : item.withdrawn
                ? "Withdrawn"
                : "Resolved"}
          </span>
        ) : null}
        {item.anchor && !item.deleted ? (
          <a
            className="gcf-where"
            href={inReview(item.id)}
            title="Show where in Review"
          >
            {item.anchor.kind === "device" ? item.anchor.name : "Boxed area"}
          </a>
        ) : null}
        <MessageTools
          item={item}
          signedIn={!!viewerId}
          actions={actions}
          drafts={drafts}
        />
      </div>
      {drafts.draft?.reviewId === item.id &&
      drafts.draft.targetId === item.id ? (
        <ReplyForm drafts={drafts} />
      ) : null}
      {item.replies?.length ? (
        <ol className="gcf-replies">
          {item.replies.map((reply) => (
            <li key={reply.id}>
              {reply.deleted ? (
                <span className="gcf-by">Deleted</span>
              ) : (
                <>
                  <Byline message={reply} />
                  <p className="gcf-note">{reply.note}</p>
                  <div className="gcf-item-foot">
                    <MessageTools
                      item={item}
                      reply={reply}
                      signedIn={!!viewerId}
                      actions={actions}
                      drafts={drafts}
                    />
                  </div>
                </>
              )}
              {drafts.draft?.reviewId === item.id &&
              drafts.draft.targetId === reply.id ? (
                <ReplyForm drafts={drafts} />
              ) : null}
            </li>
          ))}
        </ol>
      ) : null}
    </article>
  );

  if (
    compactWhenEmpty &&
    !expanded &&
    !current.length &&
    readStatus !== "failed"
  ) {
    return <AddFeedback onClick={() => setExpanded(true)} />;
  }
  return (
    <aside
      className="gallery-card-feedback"
      aria-label="Feedback"
      data-testid={`gallery-feedback-${entry.id}`}
      onKeyDown={(event) => {
        // Esc in words being written leaves the card open around them.
        if (
          event.key === "Escape" &&
          event.target instanceof HTMLTextAreaElement &&
          event.target.value.trim()
        )
          event.preventDefault();
      }}
    >
      <header className="gcf-head">
        <span className="gcf-title">Feedback</span>
        <a
          className="gcf-review"
          href={inReview()}
          title="Point at a part, box a region or compare with the reference"
        >
          Open in Review
        </a>
      </header>
      <div className="gcf-list">
        {actions.notice}
        {readStatus === "failed" ? (
          <p className="gcf-quiet">
            Feedback could not be read.{" "}
            <button type="button" className="gcf-link" onClick={feedback.retry}>
              Retry
            </button>
          </p>
        ) : readStatus === "loading" && !items.length ? (
          <p className="gcf-quiet" aria-busy="true">
            …
          </p>
        ) : current.length === 0 ? (
          <p className="gcf-quiet">Nothing said about this version yet.</p>
        ) : (
          current.map(message)
        )}
        {earlier ? (
          <a className="gcf-earlier" href={inReview()}>
            {earlier} on earlier versions
          </a>
        ) : null}
      </div>
      {viewerId ? (
        <form
          className={`gcf-composer${kind === "issue" ? " is-issue" : ""}`}
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <textarea
            ref={field}
            rows={1}
            maxLength={1000}
            aria-label={kind === "issue" ? "Describe the issue" : "Comment"}
            placeholder={
              kind === "issue" ? "What is wrong with it?" : "Add a comment…"
            }
            value={pending?.note ?? text}
            readOnly={sending || !!pending}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey))
                void send();
            }}
          />
          <div className="gcf-tools">
            {own ? null : (
              <button
                type="button"
                className="gcf-issue-toggle"
                aria-pressed={kind === "issue"}
                disabled={sending || !!pending}
                title={
                  kind === "issue"
                    ? "Send it as a comment instead"
                    : "Report it as an issue"
                }
                onClick={() => setIssue((now) => !now)}
              >
                <FlagIcon />
                Issue
              </button>
            )}
            {anchor ? (
              <span className="gcf-place">
                {anchor.kind === "device" ? `at ${anchor.name}` : "Boxed area"}
                <button
                  type="button"
                  className="gcf-link"
                  aria-label="Remove where it points"
                  disabled={sending || !!pending}
                  onClick={() => {
                    setAnchor(null);
                    setAnchorOn(null);
                  }}
                >
                  ×
                </button>
              </span>
            ) : null}
            {status || placeMoved ? (
              <span role="alert" className="gcf-error">
                {status ??
                  "It points at an earlier version: check it in Review, or remove it."}
              </span>
            ) : null}
            <button
              type="submit"
              className="gcf-send"
              disabled={sending || placeMoved || !(pending ?? text.trim())}
            >
              {button.label}
            </button>
          </div>
        </form>
      ) : (
        <div className="gcf-composer is-signed-out">
          <button type="button" className="gcf-link" onClick={onSignIn}>
            Sign in to comment
          </button>
        </div>
      )}
    </aside>
  );
}
