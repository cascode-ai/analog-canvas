export const GALLERY_PINNED_LIMIT = 6;

/** Newest pin first, followed by unpinned entries. The id breaks a tie. */
export function comparePresentationOrder(
  left: { id: string; pinnedAt?: string },
  right: { id: string; pinnedAt?: string },
): number {
  const a = left.pinnedAt ?? "";
  const b = right.pinnedAt ?? "";
  if (a !== b) return a < b ? 1 : -1;
  return left.id === right.id ? 0 : left.id < right.id ? 1 : -1;
}
