import { useSyncExternalStore } from "react";
import type { GalleryFeedEntry } from "../gallery-client";

export interface CardFeedbackCounts {
  /** Open issues on the current version. */
  issues: number;
  /** Comments on the current version. */
  comments: number;
}

const NONE: CardFeedbackCounts = { issues: 0, comments: 0 };
const same = (a: CardFeedbackCounts, b: CardFeedbackCounts) =>
  a.issues === b.issues && a.comments === b.comments;
export type FeedbackEntry = Pick<
  GalleryFeedEntry,
  "id" | "previewRevision" | "feedback"
>;
const keyOf = (entry: FeedbackEntry) => `${entry.id}@${entry.previewRevision}`;

// What an opened card's own feedback read found, and the wall's count it
// replaced. It holds until the wall reads a different count for that
// version, which is newer still.
const reads = new Map<
  string,
  { wall: CardFeedbackCounts; read: CardFeedbackCounts }
>();
const listeners = new Set<() => void>();

export function setFeedbackCounts(
  entry: FeedbackEntry,
  read: CardFeedbackCounts,
): void {
  const wall = entry.feedback ?? NONE;
  const known = reads.get(keyOf(entry));
  if (known && same(known.wall, wall) && same(known.read, read)) return;
  reads.set(keyOf(entry), { wall, read });
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A card's open issues and comments: the wall's, or its card's newer read. */
export function useFeedbackCounts(entry: GalleryFeedEntry): CardFeedbackCounts {
  const wall = entry.feedback ?? NONE;
  const read = () => reads.get(keyOf(entry));
  // A page drawn on the server has read nothing yet: the wall's count.
  const known = useSyncExternalStore(subscribe, read, () => undefined);
  return known && same(known.wall, wall) ? known.read : wall;
}
