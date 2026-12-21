// A list row's tags that name a concept its classification holds (#2751): the
// card shows each by the concept's canonical tag and filters by the concept,
// so the wall still holds the card. Other tags stay as the author wrote them.

import {
  resolveGalleryTag,
  type GalleryClassification,
} from "../apps/editor/src/gallery-concepts";

/** A tag's concept on a list row: its id and canonical tag. */
export interface GalleryTagConcept {
  id: string;
  tag: string;
}

/** The tags naming a concept `classification` holds; undefined when none. */
export function galleryTagConcepts(
  tags: readonly string[],
  classification: Pick<
    GalleryClassification,
    "function" | "implementations" | "attributes"
  >,
): Record<string, GalleryTagConcept> | undefined {
  const held = new Set([
    ...(classification.function ? [classification.function] : []),
    ...classification.implementations,
    ...classification.attributes,
  ]);
  const named = tags.flatMap((tag) => {
    const concept = resolveGalleryTag(tag);
    return concept && held.has(concept.id)
      ? [[tag, { id: concept.id, tag: concept.tag }] as const]
      : [];
  });
  return named.length ? Object.fromEntries(named) : undefined;
}
