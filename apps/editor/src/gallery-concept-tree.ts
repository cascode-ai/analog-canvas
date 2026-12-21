// The Gallery's one concept tree (#2751), as the Gallery and Review sidebars
// show it: each group's functions, each function's implementations, the
// design attributes, and the tags that name no concept. Read off
// gallery-concepts.ts, the same rule the Worker filters and counts by; it
// loads beside the wall, never on its first paint (loadGalleryConceptTree).

import {
  GALLERY_CONCEPTS,
  GALLERY_GROUPS,
  resolveGalleryTag,
  type GalleryConcept,
  type GalleryConceptKind,
} from "./gallery-concepts";
import { compareGalleryLabels } from "./gallery-tag-label";
import type {
  GalleryConceptFilter,
  GalleryConceptSelection,
} from "./gallery-concept-selection";

export interface GalleryTreeConcept {
  id: string;
  label: string;
  /** The canonical tag: what a card shows for any spelling of it. */
  tag: string;
}

export interface GalleryTreeFunction extends GalleryTreeConcept {
  /** The implementations the sidebar offers once the function is chosen. */
  implementations: GalleryTreeConcept[];
}

export interface GalleryConceptTree {
  /** Function groups, in the taxonomy's order, each with its functions. */
  groups: { name: string; functions: GalleryTreeFunction[] }[];
  /** The Design Attributes group. */
  attributes: { name: string; concepts: GalleryTreeConcept[] };
  /** A concept by id, with the filter its kind belongs to. */
  conceptOf(
    id: string,
  ): (GalleryTreeConcept & { filter: GalleryConceptFilter }) | null;
  /** The concept a tag names, with its filter; null for a custom tag. */
  resolveTag(
    tag: string,
  ): (GalleryTreeConcept & { filter: GalleryConceptFilter }) | null;
  /**
   * A chosen tag that names a concept, as an older link or a kept choice
   * spells it, chosen as that concept instead: the tree lists only tags that
   * name none. Null when there is none to move.
   */
  tagsAsConcepts(
    selection: GalleryConceptSelection,
  ): Partial<GalleryConceptSelection> | null;
}

const FILTER_OF: Record<GalleryConceptKind, GalleryConceptFilter> = {
  function: "functions",
  implementation: "implementations",
  attribute: "attributes",
};

const node = ({ id, label, tag }: GalleryConcept): GalleryTreeConcept => ({
  id,
  label,
  tag,
});
const byLabel = (a: GalleryTreeConcept, b: GalleryTreeConcept) =>
  compareGalleryLabels(a.label, b.label);

function buildTree(): GalleryConceptTree {
  const ofKind = (kind: GalleryConceptKind) =>
    GALLERY_CONCEPTS.filter((concept) => concept.kind === kind);
  const implementations = ofKind("implementation");
  const attributes = ofKind("attribute");
  const attributeGroup = attributes[0]?.group ?? "Design Attributes";
  const groups = GALLERY_GROUPS.filter((name) => name !== attributeGroup).map(
    (name) => ({
      name,
      functions: ofKind("function")
        .filter((concept) => concept.group === name)
        .map((concept) => ({
          ...node(concept),
          implementations: implementations
            .filter((each) => each.appliesTo?.includes(concept.id))
            .map(node)
            .sort(byLabel),
        }))
        .sort(byLabel),
    }),
  );
  const byId = new Map(
    GALLERY_CONCEPTS.map((concept) => [concept.id, concept]),
  );
  const withFilter = (concept: GalleryConcept | null | undefined) =>
    concept ? { ...node(concept), filter: FILTER_OF[concept.kind] } : null;
  const resolveTag = (tag: string) => withFilter(resolveGalleryTag(tag));
  function tagsAsConcepts(
    selection: GalleryConceptSelection,
  ): Partial<GalleryConceptSelection> | null {
    const patch: Partial<GalleryConceptSelection> = {};
    const tags: string[] = [];
    for (const tag of selection.tags) {
      const concept = resolveTag(tag);
      if (!concept) {
        tags.push(tag);
        continue;
      }
      const chosen = patch[concept.filter] ?? [...selection[concept.filter]];
      if (!chosen.includes(concept.id)) chosen.push(concept.id);
      patch[concept.filter] = chosen;
    }
    return tags.length === selection.tags.length ? null : { ...patch, tags };
  }
  return {
    groups,
    attributes: {
      name: attributeGroup,
      concepts: attributes.map(node).sort(byLabel),
    },
    conceptOf: (id) => withFilter(byId.get(id)),
    resolveTag,
    tagsAsConcepts,
  };
}

let tree: GalleryConceptTree | undefined;
export function galleryConceptTree(): GalleryConceptTree {
  return (tree ??= buildTree());
}
