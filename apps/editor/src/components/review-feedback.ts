// A drawing's feedback on /review: read by anyone, added to by a signed-in
// reader; an issue's author changes its reasons and the Owner resolves it.

import { useCallback, useEffect, useState } from "react";

import { galleryPublicationRequest } from "../gallery-publication-request";
import type { EntryFix, ReviewAnchor, ShownReview } from "../review-queue";

/** A post's outcome: the item saved, or why not (a newer version, maybe). */
export type Sent = { item: ShownReview } | { error: string; revision?: string };

/** A drawing's feedback, which anyone reads and a signed-in reader adds to. */
export function useFeedback(
  entryId: string,
  revision: string,
  fetchLike: typeof fetch,
) {
  const base = `/api/gallery/${encodeURIComponent(entryId)}/reviews`;
  const [items, setItems] = useState<ShownReview[] | null>(null);
  const [fixes, setFixes] = useState<EntryFix[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setItems(null);
    setFixes([]);
    setFailed(false);
    void fetchLike(base, { credentials: "same-origin" })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        return (await response.json()) as {
          items: ShownReview[];
          fixes?: EntryFix[];
        };
      })
      .then((loaded) => {
        if (cancelled) return;
        setItems(loaded.items);
        setFixes(loaded.fixes ?? []);
      })
      .catch(() => {
        if (cancelled) return;
        setItems([]);
        setFailed(true);
      });
    return () => {
      cancelled = true;
    };
    // A new version (a refused post names it) brings what was said of it.
  }, [base, revision, fetchLike]);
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
        // A second pass of a version answers the first.
        setItems((current) => [
          ...(current ?? []).filter((each) => each.id !== item.id),
          item,
        ]);
        return { item };
      } catch {
        return { error: "Not saved: the connection failed." };
      }
    },
    [base, fetchLike],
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
      setItems((current) =>
        (current ?? []).map((each) => (each.id === id ? done(each) : each)),
      );
      return true;
    },
    [base, fetchLike],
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
  return { items, fixes, failed, send, retag, resolve };
}
