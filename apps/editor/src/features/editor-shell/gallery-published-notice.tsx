import { useEffect, useRef } from "react";

import type { HiddenEntryStatus } from "./gallery-publish";

export interface GalleryPublishedNoticeState {
  id: string;
  name: string;
  updated: boolean;
  /** Updated while withdrawn or rejected: it is on no wall yet. */
  hidden?: HiddenEntryStatus;
}

/**
 * Says that a publish or an update reached the Gallery, and links to the
 * circuit there: the Gallery wall opens and scrolls to its tile. The dialog
 * closes on success, and a line in the status bar alone was easy to miss.
 */
export function GalleryPublishedNotice({
  notice,
  onDismiss,
}: {
  notice: GalleryPublishedNoticeState;
  onDismiss: () => void;
}) {
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    const timer = setTimeout(() => dismiss.current(), 10_000);
    return () => clearTimeout(timer);
  }, [notice]);
  return (
    <aside
      className="gallery-published-notice"
      data-testid="gallery-published-notice"
      aria-label="Gallery publication"
    >
      <span role="status">
        <span className="gallery-published-notice-mark" aria-hidden="true">
          ✓
        </span>{" "}
        {notice.hidden === "recycled"
          ? `Saved “${notice.name}”. It is withdrawn, so the Gallery does not show it until it is restored.`
          : notice.hidden === "rejected"
            ? `Saved “${notice.name}”. The Gallery does not show it until the Owner restores it.`
            : `${notice.updated ? `Updated “${notice.name}” in the Gallery.` : `Published “${notice.name}” to the Gallery.`} Find it under All circuits if it is not in Verified.`}
      </span>
      <a
        href={
          notice.hidden ? "/mine" : `/?entry=${encodeURIComponent(notice.id)}`
        }
        target="_blank"
        rel="noreferrer"
      >
        {notice.hidden ? "See your circuits" : "View in Gallery"}
      </a>
      <button
        type="button"
        aria-label="Dismiss publication notice"
        onClick={() => dismiss.current()}
      >
        ×
      </button>
    </aside>
  );
}
