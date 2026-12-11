// A drawing's feedback on /review: read by anyone, added to by a signed-in
// reader; an issue's author changes its reasons and the Owner resolves it.

import { useCallback, useEffect, useRef, useState } from "react";

import { galleryPublicationRequest } from "../gallery-publication-request";
import type { EntryFix, ShownReview } from "../review-queue";
import type { ReviewSubmission } from "./review-draft";

/** A post's outcome: the item saved, or why not (a newer version, maybe). */
export type Sent =
  { item: ShownReview } | { error: string; revision?: string; pending?: true };

export const REVIEW_AWAITING_CONFIRMATION =
  "Awaiting confirmation. Retry to confirm this feedback.";

const UNCONFIRMED = {
  error: REVIEW_AWAITING_CONFIRMATION,
  pending: true as const,
};

function reviewHeaders(viewerId?: string) {
  return {
    "content-type": "application/json",
    ...(viewerId ? { "x-canvas-reviewer": viewerId } : {}),
  };
}

type FeedbackEdit = (items: ShownReview[]) => ShownReview[];

interface FeedbackRead {
  controller: AbortController;
  generation: number;
  // A read may omit records confirmed by a write while it was in flight.
  edits: FeedbackEdit[];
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
  useEffect(() => {
    const controller = new AbortController();
    read.current = { controller, generation: 0, edits: [] };
    setItems([]);
    setFixes([]);
    refresh(true);
    return () => controller.abort();
  }, [refresh, revision, viewerId]);
  const send = useCallback(
    async (body: ReviewSubmission, confirmed: () => void): Promise<Sent> => {
      try {
        let replayed = false;
        // One intent across a lost reply or a reload, so a retry never
        // posts twice; on the China site it names the writer.
        const response = await galleryPublicationRequest(
          base,
          {
            method: "POST",
            credentials: "same-origin",
            headers: reviewHeaders(viewerId),
            body: JSON.stringify(body),
          },
          fetchLike,
          {
            accountId: viewerId,
            onConfirmed: (reusedIntent) => {
              replayed = reusedIntent;
              confirmed();
            },
          },
        );
        if (response.status === 401)
          return { error: "Sign in (top right) to post.", pending: true };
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
          read.current?.edits.push(insert);
          setItems(insert);
        }
        return { item };
      } catch {
        return UNCONFIRMED;
      }
    },
    [base, fetchLike, viewerId, onAccountChanged],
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
      if (!response?.ok) return false;
      setItems((current) =>
        current.map((each) => (each.id === id ? done(each) : each)),
      );
      refresh();
      return true;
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
    send,
    refresh,
    retag,
    resolve,
  };
}
