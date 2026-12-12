import { useEffect, useState } from "react";
import { galleryPreviewUrl } from "../gallery-client";
import type { ReviewCard } from "../review-queue";

function preview({ id, previewRevision }: ReviewCard) {
  const url = galleryPreviewUrl(id, previewRevision);
  return url.includes("?")
    ? url + "&exact=1"
    : url + "?v=" + encodeURIComponent(previewRevision) + "&exact=1";
}

// The visible image, geometry and speculative reads use the same immutable URL.
// Let the browser cache own the bytes. Cancel both the delay and stale transfers.
export function useReviewPreviews(
  card: ReviewCard,
  previous: ReviewCard | undefined,
  next: ReviewCard | undefined,
  fetchLike: typeof fetch,
) {
  const current = preview(card);
  const before = previous && preview(previous);
  const after = next && preview(next);
  const [ready, setReady] = useState<string>();
  useEffect(() => {
    if (ready !== current) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      for (const url of [after, before]) {
        if (url)
          void fetchLike(url, {
            credentials: "same-origin",
            priority: "low",
            signal: controller.signal,
          })
            .then((response) => response.blob())
            .catch(() => {
              /* Browsing never depends on speculative work. */
            });
      }
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [before, after, current, ready, fetchLike]);
  return { src: current, onReady: () => setReady(current) };
}
