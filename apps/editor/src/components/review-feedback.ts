// A drawing's feedback on /review: read by anyone, added to by a signed-in
// reader; an issue's author changes its reasons and the Owner resolves it.

import { useCallback, useEffect, useRef, useState } from "react";

import {
  galleryPublicationRequest,
  prepareGallerySubmission,
} from "../gallery-publication-request";
import type {
  EntryFix,
  ReviewAnchor,
  ShownReview,
  ShownReviewReply,
} from "../review-queue";

/** A post's outcome: the item saved, or why not (a newer version, maybe). */
export type Sent = { item: ShownReview } | { error: string; revision?: string };

type FeedbackEdit = (items: ShownReview[]) => ShownReview[];

export type ReplySubmission = {
  targetId: string;
  note: string;
  referenceRevision?: string;
};
export type ReplyIntent = {
  key: string | undefined;
  reviewerId: string;
  onPrepared(key: string): void;
};
export type SentReply =
  { reply: ShownReviewReply } | { error: string; unconfirmed: boolean };

const unconfirmedReply = {
  error: "The reply could not be confirmed. Try again.",
  unconfirmed: true,
};

function withReply(items: ShownReview[], reply: ShownReviewReply) {
  return items.map((item) =>
    item.id !== reply.reviewId ||
    item.replies?.some((each) => each.id === reply.id)
      ? item
      : { ...item, replies: [...(item.replies ?? []), reply] },
  );
}

/** A drawing's feedback, which anyone reads and a signed-in reader adds to. */
export function useFeedback(
  entryId: string,
  revision: string,
  fetchLike: typeof fetch,
) {
  const base = `/api/gallery/${encodeURIComponent(entryId)}/reviews`;
  const [items, setItems] = useState<ShownReview[]>([]);
  const [fixes, setFixes] = useState<EntryFix[]>([]);
  const [readStatus, setReadStatus] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const [attempt, setAttempt] = useState(0);
  // A read can return a snapshot from before a write acknowledged during it.
  const pendingReadEdits = useRef<FeedbackEdit[] | null>(null);
  const editItems = useCallback((edit: FeedbackEdit) => {
    pendingReadEdits.current?.push(edit);
    setItems(edit);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const edits: FeedbackEdit[] = [];
    pendingReadEdits.current = edits;
    setReadStatus("loading");
    void fetchLike(base, {
      credentials: "same-origin",
      priority: "low",
      signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        return (await response.json()) as {
          items: ShownReview[];
          fixes?: EntryFix[];
        };
      })
      .then((loaded) => {
        if (signal.aborted) return;
        pendingReadEdits.current = null;
        setItems(edits.reduce((current, edit) => edit(current), loaded.items));
        setFixes(loaded.fixes ?? []);
        setReadStatus("ready");
      })
      .catch(() => {
        if (signal.aborted) return;
        pendingReadEdits.current = null;
        setReadStatus("failed");
      });
    return () => {
      controller.abort();
      pendingReadEdits.current = null;
    };
    // A new version (a refused post names it) brings what was said of it.
  }, [base, revision, attempt, fetchLike]);
  const send = useCallback(
    async (body: {
      kind: ShownReview["kind"];
      revision: string;
      note: string;
      anchor: ReviewAnchor | null;
    }): Promise<Sent> => {
      try {
        // One intent across a lost reply or a reload, so a retry never
        // posts twice; on the China site it names the writer.
        const response = await galleryPublicationRequest(
          base,
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
          fetchLike,
        );
        if (response.status === 401)
          return { error: "Sign in (top right) to post." };
        const payload = (await response.json().catch(() => ({}))) as {
          review?: ShownReview;
          error?: string;
          previewRevision?: string;
        };
        if (payload.error === "stale" && payload.previewRevision)
          return { error: "stale", revision: payload.previewRevision };
        if (!response.ok || !payload.review)
          return {
            error:
              payload.error === "own-entry"
                ? "Others judge your drawing; you can comment on it."
                : payload.error === "daily-review-limit"
                  ? "That is today's limit of feedback here. Thank you!"
                  : "Not saved: the server turned it down.",
          };
        const item = payload.review;
        editItems((current) => {
          // A read may already contain this receipt with canonical numbering.
          if (current.some((each) => each.id === item.id)) return current;
          const later = current.findIndex(
            (each) =>
              each.at > item.at || (each.at === item.at && each.id > item.id),
          );
          if (later < 0) return [...current, item];
          return [...current.slice(0, later), item, ...current.slice(later)];
        });
        return { item };
      } catch {
        return { error: "Not saved: the connection failed." };
      }
    },
    [base, editItems, fetchLike],
  );
  const sendReply = useCallback(
    async (
      reviewId: string,
      body: ReplySubmission,
      intent: ReplyIntent,
    ): Promise<SentReply> => {
      try {
        const path = `${base}/${encodeURIComponent(reviewId)}/replies`;
        let key = intent.key;
        if (!key) {
          const prepared = await prepareGallerySubmission(path, fetchLike);
          if (typeof prepared !== "string")
            return {
              error:
                prepared.status === 401
                  ? "Sign in (top right) to reply."
                  : "The reply could not be prepared. Try again.",
              unconfirmed: false,
            };
          key = prepared;
          intent.onPrepared(key);
        }
        const response = await fetchLike(path + "/commit", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify({
            ...body,
            expectedReviewerId: intent.reviewerId,
          }),
        });
        if (response.status === 401)
          return { error: "Sign in (top right) to reply.", unconfirmed: true };
        const payload = (await response.json()) as {
          reply?: ShownReviewReply;
          error?: string;
        } | null;
        if (response.status === 409 && payload?.error === "reviewer-changed")
          return {
            error: "Your account changed. Sign back in to post this reply.",
            unconfirmed: true,
          };
        // The writer checks its receipt before refusing an unavailable version.
        if (response.status === 409 && payload?.error === "version-unavailable")
          return {
            error:
              "That published version is unavailable. Change or clear the version and try again.",
            unconfirmed: false,
          };
        const reply = payload?.reply;
        return response.ok &&
          typeof reply?.id === "string" &&
          reply.id !== "" &&
          reply.entryId === entryId &&
          reply.reviewId === reviewId &&
          reply.targetId === body.targetId &&
          reply.note === body.note &&
          reply.referenceRevision === body.referenceRevision &&
          typeof reply.reviewer === "string" &&
          typeof reply.at === "string" &&
          reply.mine === true
          ? { reply }
          : unconfirmedReply;
      } catch {
        return unconfirmedReply;
      }
    },
    [base, entryId, fetchLike],
  );
  const rememberReply = useCallback(
    (reply: ShownReviewReply) => editItems((items) => withReply(items, reply)),
    [editItems],
  );
  const change = useCallback(
    async (
      id: string,
      body: object,
      done: (item: ShownReview) => ShownReview,
    ) => {
      const response = await fetchLike(`${base}/${encodeURIComponent(id)}`, {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }).catch(() => null);
      if (!response?.ok) return false;
      editItems((current) =>
        current.map((each) => (each.id === id ? done(each) : each)),
      );
      return true;
    },
    [base, editItems, fetchLike],
  );
  // An issue's author changes its reasons; the Owner resolves it.
  const retag = useCallback(
    (id: string, flags: string[]) =>
      change(id, { flags }, (item) => ({ ...item, flags })),
    [change],
  );
  const resolve = useCallback(
    (id: string) =>
      change(id, { resolved: true }, (item) => ({ ...item, resolved: true })),
    [change],
  );
  return {
    items,
    fixes,
    readStatus,
    retry: () => setAttempt((previous) => previous + 1),
    send,
    sendReply,
    rememberReply,
    retag,
    resolve,
  };
}
