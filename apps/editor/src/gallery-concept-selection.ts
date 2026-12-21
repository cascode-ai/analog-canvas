// What a reader chose in the Gallery's concept tree (#2751), and what it
// keeps: concepts of one kind match any of them, kinds and custom tags
// narrow together. The Gallery asks the Worker for exactly this; Review
// applies it to the queue it holds (review-concepts.ts). No taxonomy here:
// the tree loads beside the wall (loadGalleryConceptTree), off its first
// paint.

import type { GalleryConceptTree } from "./gallery-concept-tree";

export type GalleryConceptFilter =
  "functions" | "implementations" | "attributes";
export const GALLERY_CONCEPT_FILTERS: readonly GalleryConceptFilter[] = [
  "functions",
  "implementations",
  "attributes",
];

/** Chosen concept ids by kind, and custom tags matched exactly. */
export interface GalleryConceptSelection {
  functions: string[];
  implementations: string[];
  attributes: string[];
  tags: string[];
}

/** An entry's classification as lists and Review's queue return it. */
export interface GalleryEntryConcepts {
  function?: string | null;
  implementations?: readonly string[];
  attributes?: readonly string[];
}

/**
 * A function chosen or let go. Letting it go also lets go the
 * implementations that only it offered, so nothing hidden stays chosen.
 */
export function toggleGalleryFunction(
  selection: GalleryConceptSelection,
  id: string,
  tree: GalleryConceptTree | null,
): Partial<GalleryConceptSelection> {
  if (!selection.functions.includes(id))
    return { functions: [...selection.functions, id] };
  const functions = selection.functions.filter((each) => each !== id);
  if (!tree) return { functions };
  const offered = new Set(
    tree.groups.flatMap((group) =>
      group.functions
        .filter((fn) => functions.includes(fn.id))
        .flatMap((fn) => fn.implementations.map((each) => each.id)),
    ),
  );
  const own = new Set(
    tree.groups
      .flatMap((group) => group.functions)
      .find((fn) => fn.id === id)
      ?.implementations.map((each) => each.id) ?? [],
  );
  return {
    functions,
    implementations: selection.implementations.filter(
      (each) => !own.has(each) || offered.has(each),
    ),
  };
}

let loading: Promise<GalleryConceptTree> | undefined;
/** The concept tree, loaded once beside the wall; a failed load retries. */
export function loadGalleryConceptTree(): Promise<GalleryConceptTree> {
  return (loading ??= import("./gallery-concept-tree").then(
    (module) => module.galleryConceptTree(),
    (error: unknown) => {
      loading = undefined;
      throw error;
    },
  ));
}
