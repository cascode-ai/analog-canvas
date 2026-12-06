/** Asks an opened card to close, then runs `then` once it has. */
export type CloseReading = (then?: () => void) => void;

/**
 * The history entry a wall card opened into itself adds (#2758), so the
 * browser's Back closes it. The wall card adds it on the click; the opened
 * card, loaded on demand, reads it.
 */
export function pushReadingEntry(entryId: string): void {
  window.history.pushState(
    { ...(window.history.state as object | null), galleryReading: entryId },
    "",
  );
}

/** Whether the current history entry is the one `entryId`'s card added. */
export function readsEntry(entryId: string): boolean {
  return (
    (window.history.state as { galleryReading?: unknown } | null)
      ?.galleryReading === entryId
  );
}
