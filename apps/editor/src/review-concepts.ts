// Gallery Review's Filter applies the Gallery's concept selection (#2751) to
// the queue it holds, as the Worker does to the wall: concepts of one kind
// match any of them, kinds and custom tags narrow together. Kept out of the
// Gallery's first paint, which only sends the selection.

import {
  GALLERY_CONCEPT_FILTERS,
  type GalleryConceptFilter,
  type GalleryConceptSelection,
  type GalleryEntryConcepts,
} from "./gallery-concept-selection";
import { ANY_CUSTOM_TAG } from "./gallery-tag-label";

/** One kind's concepts of an entry. */
export function conceptsOf(
  entry: GalleryEntryConcepts | undefined,
  filter: GalleryConceptFilter,
): readonly string[] {
  if (filter === "functions") return entry?.function ? [entry.function] : [];
  return entry?.[filter] ?? [];
}

/**
 * Whether an entry is kept: for every kind chosen, one of its concepts of
 * that kind is chosen; for custom tags, one of its tags, or any that names no
 * concept. `leaveOut` skips one kind, for that kind's own counts.
 */
export function matchesGalleryConcepts(
  entry: GalleryEntryConcepts | undefined,
  tags: readonly string[],
  selection: GalleryConceptSelection,
  leaveOut?: GalleryConceptFilter | "tags",
  isCustomTag: (tag: string) => boolean = () => false,
): boolean {
  for (const filter of GALLERY_CONCEPT_FILTERS) {
    if (filter === leaveOut || selection[filter].length === 0) continue;
    if (!conceptsOf(entry, filter).some((id) => selection[filter].includes(id)))
      return false;
  }
  if (leaveOut === "tags" || selection.tags.length === 0) return true;
  const own = new Set(tags.map((tag) => tag.toLowerCase()));
  return selection.tags.some((tag) =>
    tag === ANY_CUSTOM_TAG
      ? [...own].some(isCustomTag)
      : own.has(tag.toLowerCase()),
  );
}
