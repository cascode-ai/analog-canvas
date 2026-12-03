import { galleryEntryIdOfPath } from "./page-routes";

/** The selection board sends Gallery entry IDs to its editor window. */
export const BOARD_EDITOR = {
  target: "analog-canvas-board-editor",
  queue: "icm.board-editor-queue.v1",
  event: "icm-board-editor-open",
} as const;

function boardGalleryQueue(): string[] {
  if (window.name !== BOARD_EDITOR.target) return [];
  let pending: string | null;
  try {
    pending = window.sessionStorage.getItem(BOARD_EDITOR.queue);
  } catch {
    return [];
  }
  if (!pending) return [];
  return pending
    .split(" ")
    .map((id) => galleryEntryIdOfPath("/g/" + id))
    .filter((id): id is string => id !== null);
}

export function pendingBoardGalleryEntry(): string | null {
  return boardGalleryQueue()[0] ?? null;
}

export function takeBoardGalleryEntry(): string | null {
  const [next, ...remaining] = boardGalleryQueue();
  if (!next) return null;
  if (remaining.length)
    window.sessionStorage.setItem(BOARD_EDITOR.queue, remaining.join(" "));
  else window.sessionStorage.removeItem(BOARD_EDITOR.queue);
  return next;
}
