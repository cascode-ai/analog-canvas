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

/** A drawing's feedback, which anyone reads and a signed-in reader adds to. */
export function useFeedback(
  entryId: string,
  revision: string,
  fetchLike: typeof fetch,
  viewerId: string | undefined,
  onAccountChanged: () => void,
) {
  const base = `/api/gallery/${encodeURIComponent(entryId)}/reviews`;
  const [items, setItems] = useState<ShownReview[] | null>(null);
  const [fixes, setFixes] = useState<EntryFix[]>([]);
  const [failed, setFailed] = useState(false);
  const readGeneration = useRef(0);
  const read = useCallback(async () => {
    const response = await fetchLike(base, { credentials: "same-origin" });
    if (!response.ok) throw new Error(String(response.status));
    return (await response.json()) as {
      items: ShownReview[];
      fixes?: EntryFix[];
    };
  }, [base, fetchLike]);
  const show = useCallback((loaded: Awaited<ReturnType<typeof read>>) => {
    setItems(loaded.items);
    setFixes(loaded.fixes ?? []);
    setFailed(false);
  }, []);
  const refresh = useCallback(() => {
    const generation = ++readGeneration.current;
    void read()
      .then((loaded) => {
        if (generation === readGeneration.current) show(loaded);
      })
      .catch(() => undefined);
  }, [read, show]);
  useEffect(() => {
    const generation = ++readGeneration.current;
    setItems(null);
    setFixes([]);
    setFailed(false);
    void read()
      .then((loaded) => {
        if (generation === readGeneration.current) show(loaded);
      })
      .catch(() => {
        if (generation !== readGeneration.current) return;
        setItems([]);
        setFailed(true);
      });
    return () => {
      readGeneration.current++;
    };
    // A new drawing or reader needs its own feedback snapshot.
  }, [read, revision, viewerId, show]);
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
              readGeneration.current++;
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
        if (!replayed)
          setItems((current) =>
            !current || current.some((each) => each.id === item.id)
              ? current
              : [...current, item],
          );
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
      refresh();
      setItems((current) =>
        (current ?? []).map((each) => (each.id === id ? done(each) : each)),
      );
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
  return { items, fixes, failed, send, refresh, retag, resolve };
}
