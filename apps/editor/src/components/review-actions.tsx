import { useEffect, useRef, useState } from "react";
import type { ShownReview, ShownReviewReply } from "../review-queue";
import "../styles/review-actions.css";

type Intent = {
  id: string;
  revision: string;
  action: "edit" | "delete" | "withdraw" | "undo";
  note?: string;
  deletion?: string;
};
type Attempt = Intent & { key: string };
type Recovery = { attempt: Attempt; until?: number; declined?: boolean };

function read(key: string): Recovery | null {
  try {
    const saved = JSON.parse(
      sessionStorage.getItem(key) ?? "null",
    ) as Recovery | null;
    const a = saved?.attempt;
    if (
      a &&
      typeof a.key === "string" &&
      typeof a.id === "string" &&
      typeof a.revision === "string" &&
      ["edit", "delete", "withdraw", "undo"].includes(a.action) &&
      (!saved?.until || saved.until > Date.now())
    )
      return saved;
  } catch {
    /* Storage may be unavailable. */
  }
  return null;
}

// One recoverable command per viewer and drawing. Retrying after a lost
// response uses the original target, revision, words and idempotency key.
export function useReviewActions(
  entryId: string,
  viewerId: string | undefined,
  fetchLike: typeof fetch,
  reload: () => void,
  onAccountChanged: () => void,
) {
  const storageKey = `review-action:${viewerId}:${entryId}`;
  const [local, setLocal] = useState(() => ({
    storageKey,
    saved: read(storageKey),
  }));
  const saved = local.storageKey === storageKey ? local.saved : null;
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState("");
  const busy = useRef<Attempt | null>(null);
  if (local.storageKey !== storageKey) {
    setLocal({ storageKey, saved: read(storageKey) });
    setNotice("");
    setSending(false);
  }
  function persist(value: Recovery | null) {
    setLocal((current) =>
      current.storageKey === storageKey
        ? { storageKey, saved: value }
        : current,
    );
    try {
      if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
      else sessionStorage.removeItem(storageKey);
    } catch {
      /* The action remains recoverable in this view. */
    }
  }
  useEffect(() => {
    return () => {
      busy.current = null;
    };
  }, [storageKey]);
  useEffect(() => {
    if (!saved?.until) return;
    const timer = window.setTimeout(
      () => persist(null),
      Math.max(0, saved.until - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [saved]);
  async function send(attempt: Attempt) {
    if (!viewerId || busy.current) return;
    const { id, key, ...body } = attempt;
    busy.current = attempt;
    setSending(true);
    setNotice("");
    persist({ attempt });
    try {
      const response = await fetchLike(
        `/api/gallery/${encodeURIComponent(entryId)}/reviews/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: {
            "content-type": "application/json",
            "idempotency-key": key,
            "x-canvas-reviewer": viewerId,
          },
          body: JSON.stringify(body),
        },
      );
      const result = (await response.json()) as {
        ok?: boolean;
        error?: string;
        undoMs?: number;
      };
      // A late response may belong to an account that left this drawing.
      if (busy.current !== attempt) return;
      if (response.ok && result.ok) {
        persist(
          body.action === "delete" && result.undoMs !== 0
            ? {
                attempt,
                until: Date.now() + Math.min(result.undoMs ?? 15000, 15000),
              }
            : null,
        );
        if (result.undoMs === 0) setNotice("Deleted. Undo has expired.");
        reload();
      } else if (
        result.error === "account-changed" ||
        response.status === 401
      ) {
        onAccountChanged();
      } else if ([400, 403, 404, 409].includes(response.status)) {
        if (body.action === "edit") {
          persist({ attempt, declined: true });
          reload();
          return;
        }
        persist(null);
        setNotice(
          result.error === "undo-unavailable"
            ? "Undo has expired."
            : "Change declined. Check the latest feedback.",
        );
        reload();
      }
    } catch {
      /* Keep the same intent available for retry. */
    } finally {
      if (busy.current === attempt) {
        busy.current = null;
        setSending(false);
      }
    }
  }
  const submit = (intent: Intent) =>
    void send({ ...intent, key: crypto.randomUUID() });
  const status = sending
    ? "Saving change…"
    : saved?.until
      ? "Deleted. Undo restores this message."
      : saved?.declined
        ? "Edit declined. Copy your text before dismissing."
        : saved
          ? "Change unconfirmed."
          : notice;
  return {
    disabled: !viewerId || sending || !!(saved && !saved.until),
    submit,
    notice: status ? (
      <div role="status" className="review-action-notice">
        {status}
        {!sending && saved?.until ? (
          <button
            type="button"
            onClick={() =>
              submit({
                id: saved.attempt.id,
                revision: saved.attempt.revision,
                action: "undo",
                deletion: saved.attempt.key,
              })
            }
          >
            Undo
          </button>
        ) : !sending && saved ? (
          <>
            {saved.declined ? (
              <textarea
                aria-label="Unsaved edit"
                className="review-note"
                readOnly
                value={saved.attempt.note}
              />
            ) : (
              <button type="button" onClick={() => void send(saved.attempt)}>
                Retry change
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                persist(null);
                reload();
              }}
            >
              Dismiss
            </button>
          </>
        ) : null}
        {notice ? (
          <button type="button" onClick={() => setNotice("")}>
            Dismiss
          </button>
        ) : null}
      </div>
    ) : null,
  };
}

type Actions = ReturnType<typeof useReviewActions>;

export function ReviewMessageActions({
  item,
  reply,
  actions,
}: {
  item: ShownReview;
  reply?: ShownReviewReply;
  actions: Actions;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const message = reply ?? item;
  if (
    !item.public ||
    !message.mine ||
    message.deleted ||
    (!reply && (item.withdrawn || item.resolved || item.kind === "pass"))
  )
    return null;
  const target = { id: message.id, revision: item.revision };
  const comment = !reply && item.kind === "comment";
  const issue = !reply && item.kind === "issue";
  const label = reply ? "Reply" : issue ? "Issue" : "Comment";
  return (
    <div
      className="review-message-actions"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          setOpen(false);
          setText(null);
        }
      }}
    >
      {text !== null ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim()) {
              actions.submit({ ...target, action: "edit", note: text.trim() });
              setText(null);
            }
          }}
        >
          <textarea
            aria-label="Edit comment"
            autoFocus
            maxLength={1000}
            rows={3}
            className="review-note"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          <button type="submit" disabled={actions.disabled || !text.trim()}>
            Save edit
          </button>
          <button type="button" onClick={() => setText(null)}>
            Cancel
          </button>
        </form>
      ) : (
        <>
          <button
            type="button"
            aria-label={label + " actions"}
            aria-expanded={open}
            disabled={actions.disabled}
            onClick={() => setOpen(!open)}
          >
            ⋯
          </button>
          {open ? (
            <div role="group" aria-label={label + " options"}>
              {comment ? (
                <button
                  type="button"
                  disabled={actions.disabled}
                  onClick={() => {
                    setOpen(false);
                    setText(item.note);
                  }}
                >
                  Edit comment
                </button>
              ) : null}
              <button
                type="button"
                disabled={actions.disabled}
                onClick={() => {
                  setOpen(false);
                  actions.submit({
                    ...target,
                    action: issue ? "withdraw" : "delete",
                  });
                }}
              >
                {issue
                  ? "Withdraw issue"
                  : reply
                    ? "Delete reply"
                    : "Delete comment"}
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

export function ReviewPassAction({
  items,
  actions,
}: {
  items: readonly ShownReview[];
  actions: Actions;
}) {
  const pass = items.find(
    (item) => item.public && item.mine && item.kind === "pass",
  );
  return pass ? (
    <button
      type="button"
      className="review-reply-button"
      disabled={actions.disabled}
      aria-label={"Withdraw pass for version " + pass.revision.slice(0, 7)}
      onClick={() =>
        actions.submit({
          id: pass.id,
          revision: pass.revision,
          action: "withdraw",
        })
      }
    >
      Withdraw pass
    </button>
  ) : null;
}
