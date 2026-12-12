// A drawing's feedback on /review: read by anyone, added to by a signed-in
// reader; an issue's author changes its reasons and the Owner resolves it.

import { actionMessage, requestFailureOf } from "../request-failure";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  galleryPublicationRequest,
  prepareGallerySubmission,
} from "../gallery-publication-request";
import type { EntryFix, ShownReview, ShownReviewReply } from "../review-queue";
import type { ReviewSubmission } from "./review-draft";

/** A post's outcome: the item saved, or why not (a newer version, maybe). */
export type Sent =
  | { item: ShownReview; replayed: boolean }
  | { error: string; revision?: string; pending?: true };

export const REVIEW_AWAITING_CONFIRMATION =
  "Awaiting confirmation. Retry to confirm this feedback.";

const NOT_SENT = { error: "Not sent. Check your connection and try again." };

const UNCONFIRMED = {
  error: REVIEW_AWAITING_CONFIRMATION,
  pending: true as const,
};

/** A commit can lose its small receipt before or after the headers arrive. */
async function tryFeedbackCommit(
  fetchLike: typeof fetch,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
) {
  const response = await fetchLike(input, init).catch(() => null);
  if (!response) return null;
  try {
    // Wait for the body here. The publication client still validates the
    // receipt and keeps a complete but invalid response for manual recovery.
    if (response.ok) await response.clone().arrayBuffer();
    if (response.status === 503) {
      const failure = await response.clone().json();
      if (
        failure?.error === "review-version-unconfirmed" ||
        failure?.error === "action-propagation-pending" ||
        failure?.error === "action-unconfirmed"
      )
        return null;
    }
    return response;
  } catch (error) {
    // A complete but malformed error response needs explicit confirmation.
    return error instanceof SyntaxError ? response : null;
  }
}

function reviewHeaders(viewerId?: string) {
  return {
    "content-type": "application/json",
    ...(viewerId ? { "x-canvas-reviewer": viewerId } : {}),
  };
}

type FeedbackEdit = (items: ShownReview[]) => ShownReview[];

interface FeedbackRead {
  controller: AbortController;
  viewerId: string | undefined;
  generation: number;
  // A read may omit records confirmed by a write while it was in flight.
  edits: FeedbackEdit[];
}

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
  viewerId: string | undefined,
  onAccountChanged: () => void,
) {
  const base = `/api/gallery/${encodeURIComponent(entryId)}/reviews`;
  const [items, setItems] = useState<ShownReview[]>([]);
  const [fixes, setFixes] = useState<EntryFix[]>([]);
  const [readStatus, setReadStatus] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const read = useRef<FeedbackRead | null>(null);
  const refresh = useCallback(
    (showLoading = false) => {
      const current = read.current;
      if (!current) return;
      const generation = ++current.generation;
      const { signal } = current.controller;
      if (showLoading) setReadStatus("loading");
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
          if (signal.aborted || generation !== current.generation) return;
          setItems(
            current.edits.reduce((items, edit) => edit(items), loaded.items),
          );
          current.edits = [];
          setFixes(loaded.fixes ?? []);
          setReadStatus("ready");
        })
        .catch(() => {
          if (signal.aborted || generation !== current.generation) return;
          setReadStatus("failed");
        });
    },
    [base, fetchLike],
  );
  const editItems = useCallback(
    (edit: FeedbackEdit) => {
      const current = read.current;
      if (!current || current.controller.signal.aborted) return;
      if (current.viewerId !== viewerId) {
        // Read the accepted item with the current viewer's permissions and labels.
        refresh();
        return;
      }
      current.edits.push(edit);
      setItems(edit);
    },
    [refresh, viewerId],
  );
  useEffect(() => {
    const controller = new AbortController();
    read.current = { controller, viewerId, generation: 0, edits: [] };
    setItems([]);
    setFixes([]);
    refresh(true);
    return () => controller.abort();
  }, [refresh, revision, viewerId]);
  const send = useCallback(
    async (body: ReviewSubmission, confirmed: () => void): Promise<Sent> => {
      let attempted = false;
      try {
        let replayed = false;
        // One intent across a lost reply or a reload, so a retry never
        // posts twice; on the China site it names the writer.
        const commit: typeof fetch = async (input, init) => {
          if (input !== base + "/commit") return fetchLike(input, init);
          attempted = true;
          if (body.kind === "pass") return fetchLike(input, init);
          const response = await tryFeedbackCommit(fetchLike, input, init);
          if (response) return response;
          // A region can catch up during this pause. Reuse the original body,
          // account and command key, even if the first write already landed.
          await new Promise((resolve) => setTimeout(resolve, 600));
          replayed = true;
          return fetchLike(input, init);
        };
        const response = await galleryPublicationRequest(
          base,
          {
            method: "POST",
            credentials: "same-origin",
            headers: reviewHeaders(viewerId),
            body: JSON.stringify(body),
          },
          commit,
          {
            accountId: viewerId,
            onConfirmed: (reusedIntent) => {
              replayed ||= reusedIntent;
              confirmed();
            },
          },
        );
        if (response.status === 401) {
          onAccountChanged();
          return {
            error: "Sign in (top right) to post.",
            ...(attempted ? { pending: true as const } : {}),
          };
        }
        if (!attempted) return NOT_SENT;
        const payload = (await response.json().catch(() => ({}))) as {
          review?: ShownReview;
          error?: string;
          previewRevision?: string;
        };
        if (payload.error === "account-changed") {
          onAccountChanged();
          return {
            error: "Your account changed. Switch back to retry this feedback.",
            pending: true,
          };
        }
        if (payload.error === "stale" && payload.previewRevision)
          return { error: "stale", revision: payload.previewRevision };
        if (payload.error === "own-entry")
          return { error: "Others judge your drawing; you can comment on it." };
        if (payload.error === "daily-review-limit")
          return {
            error: "That is today's limit of feedback here. Thank you!",
          };
        if (response.status === 400 && payload.error === "invalid-fields")
          return {
            error:
              "The server declined this feedback. Check the text and location.",
          };
        if (payload.error === "review-version-unconfirmed")
          return {
            error: "Can’t verify this version yet. Retry to confirm.",
            pending: true,
          };
        if (payload.error === "action-propagation-pending")
          return {
            error: "Feedback is syncing. Retry to confirm.",
            pending: true,
          };
        if (!response.ok || !payload.review) return UNCONFIRMED;
        const item = payload.review;
        // A retry receipt may predate a later retag or resolution.
        if (!replayed) {
          const insert: FeedbackEdit = (current) => {
            if (current.some((each) => each.id === item.id)) return current;
            const later = current.findIndex(
              (each) =>
                each.at > item.at || (each.at === item.at && each.id > item.id),
            );
            if (later < 0) return [...current, item];
            return [...current.slice(0, later), item, ...current.slice(later)];
          };
          editItems(insert);
        }
        return { item, replayed };
      } catch {
        return attempted ? UNCONFIRMED : NOT_SENT;
      }
    },
    [base, editItems, fetchLike, viewerId, onAccountChanged],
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
          if (typeof prepared !== "string") {
            if (prepared.status === 401) onAccountChanged();
            return {
              error:
                prepared.status === 401
                  ? "Sign in (top right) to reply."
                  : "The reply could not be prepared. Try again.",
              unconfirmed: false,
            };
          }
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
        if (response.status === 401) {
          onAccountChanged();
          return { error: "Sign in (top right) to reply.", unconfirmed: true };
        }
        const payload = (await response.json()) as {
          reply?: ShownReviewReply;
          error?: string;
        } | null;
        if (response.status === 409 && payload?.error === "reviewer-changed") {
          onAccountChanged();
          return {
            error: "Your account changed. Sign back in to post this reply.",
            unconfirmed: true,
          };
        }
        // The writer checks its receipt before refusing an unavailable version.
        if (response.status === 409 && payload?.error === "version-unavailable")
          return {
            error:
              "That published version is unavailable. Change or clear the version and try again.",
            unconfirmed: false,
          };
        const outcome = actionMessage(payload?.error);
        if (outcome)
          return {
            error: outcome,
            unconfirmed: payload?.error !== "action-superseded",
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
    [base, entryId, fetchLike, onAccountChanged],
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
      const response = await galleryPublicationRequest(
        `${base}/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: reviewHeaders(viewerId),
          body: JSON.stringify(body),
        },
        fetchLike,
        { accountId: viewerId },
      ).catch(() => null);
      if (!response) return actionMessage("action-unconfirmed")!;
      if (!response.ok) return (await requestFailureOf(response)).message;
      setItems((current) =>
        current.map((each) => (each.id === id ? done(each) : each)),
      );
      refresh();
      return null;
    },
    [base, fetchLike, viewerId, refresh],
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
    retry: () => refresh(true),
    reloadAfterChange: () => {
      if (read.current) read.current.edits = [];
      setItems([]);
      refresh(true);
    },
    send,
    refresh,
    sendReply,
    rememberReply,
    retag,
    resolve,
  };
}
