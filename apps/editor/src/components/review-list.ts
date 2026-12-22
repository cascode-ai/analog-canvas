import { useMemo, useCallback } from "react";
import { galleryOriginTagMark } from "../gallery-origin-tags";
import { galleryTagGroup } from "../gallery-taxonomy";
// Review groups raw author tags itself, through every alias (its own chunk).
import aliases from "../gallery-taxonomy-aliases.json";
import {
  GALLERY_CONCEPT_FILTERS,
  type GalleryConceptFilter,
} from "../gallery-concept-selection";
import { conceptsOf, matchesGalleryConcepts } from "../review-concepts";
import {
  hasReference,
  matchesMine,
  matchesReviewSearch,
  MINE_FILTERS,
  reviewAuthors,
  type MineFilter,
  type ReviewCard,
} from "../review-queue";
import type { useReviewFilters } from "./review-browse";

const isCustomTag = (tag: string) =>
  !galleryOriginTagMark(tag) &&
  galleryTagGroup(tag, aliases) === "Custom & legacy";

export function useReviewList(
  ordered: ReviewCard[],
  ready: Record<string, ReviewCard[]>,
  {
    scope,
    author,
    mine,
    tags,
    concepts,
    search,
    referencesFor,
    referencesOnly,
    netlist,
  }: ReturnType<typeof useReviewFilters>,
) {
  const byScope = useMemo<Record<string, ReviewCard[]>>(
    () => ({
      all: ordered,
      ...ready,
    }),
    [ready, ordered],
  );
  const all = useMemo(
    () =>
      scope === "all"
        ? ordered
        : ordered.filter((card) => card.scope === scope),
    [ordered, scope],
  );
  const matchesNetlist = useCallback(
    (card: ReviewCard) =>
      netlist === "any" || card.netlistable === (netlist === "with"),
    [netlist],
  );
  // The author, one's own drawings, the concept tree and the search narrow
  // every list alike; the reference filter is each list's own: the one
  // chosen has it as set, any other as choosing it would set it. The tree
  // keeps the Gallery's rule (#2751): any of a kind, every kind together;
  // `leaveOut` drops one kind, for that kind's own counts.
  const selection = useMemo(() => ({ ...concepts, tags }), [concepts, tags]);
  const narrowed = useCallback(
    (
      list: readonly ReviewCard[],
      references: boolean,
      own: MineFilter | null = mine,
      byAuthor = author,
      leaveOut?: GalleryConceptFilter | "tags",
    ) =>
      list.filter(
        (each) =>
          matchesNetlist(each) &&
          (!references || hasReference(each)) &&
          (!byAuthor || each.author === byAuthor) &&
          (!own || matchesMine(each, own)) &&
          matchesGalleryConcepts(
            each.classification,
            each.tags ?? [],
            selection,
            leaveOut,
            isCustomTag,
          ) &&
          matchesReviewSearch(each, search),
      ),
    [author, search, mine, selection, matchesNetlist],
  );
  // Each row's count: what choosing it would show.
  const counts = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(byScope).map(([key, list]) => [
          key,
          narrowed(list, referencesFor(key)).length,
        ]),
      ),
    [byScope, referencesFor, narrowed],
  );
  const cards = useMemo(
    () => narrowed(all, referencesOnly),
    [all, referencesOnly, narrowed],
  );
  const hiddenCommunityWorks = useMemo(
    () =>
      referencesOnly
        ? narrowed(
            all.filter(
              (each) => each.scope === "community" && !hasReference(each),
            ),
            false,
          ).length
        : 0,
    [all, narrowed, referencesOnly],
  );
  // The Gallery's tree over this list as the other filters leave it: each
  // concept counts its drawings with its own kind's choice left out, each
  // custom tag with the tags' left out, as the Gallery's counts do.
  const tagCounts = useMemo(() => {
    const byTag = new Map<string, number>();
    const byGroup = new Map<string, number>();
    for (const each of narrowed(all, referencesOnly, mine, author, "tags")) {
      const own = new Set((each.tags ?? []).map((tag) => tag.toLowerCase()));
      for (const tag of own) byTag.set(tag, (byTag.get(tag) ?? 0) + 1);
      for (const group of new Set(
        [...own]
          .filter((tag) => !galleryOriginTagMark(tag))
          .map((tag) => galleryTagGroup(tag, aliases)),
      ))
        byGroup.set(group, (byGroup.get(group) ?? 0) + 1);
    }
    let attributed = 0;
    const concepts = Object.fromEntries(
      GALLERY_CONCEPT_FILTERS.map((filter) => {
        const counts: Record<string, number> = {};
        for (const each of narrowed(
          all,
          referencesOnly,
          mine,
          author,
          filter,
        )) {
          const ids = conceptsOf(each.classification, filter);
          for (const id of ids) counts[id] = (counts[id] ?? 0) + 1;
          if (filter === "attributes" && ids.length) attributed++;
        }
        return [filter, counts];
      }),
    ) as Record<GalleryConceptFilter, Record<string, number>>;
    return {
      tags: [...byTag].map(([tag, count]) => ({ tag, count })),
      ...concepts,
      attributed,
      ...(byGroup.has("Custom & legacy")
        ? { custom: byGroup.get("Custom & legacy")! }
        : {}),
    };
  }, [all, referencesOnly, author, mine, narrowed]);
  // The authors of this list as the other filters leave it.
  const authors = useMemo(
    () => reviewAuthors(narrowed(all, referencesOnly, null, null)),
    [all, referencesOnly, narrowed],
  );
  // Choosing one of My drawings keeps the search and tags, clears the
  // author and includes drawings without references.
  const mineCounts = useMemo(() => {
    if (!all.some((each) => each.own)) return null;
    return Object.fromEntries(
      MINE_FILTERS.map(({ key }) => [
        key,
        narrowed(all, key === mine && referencesOnly, key, null).length,
      ]),
    ) as Record<MineFilter, number>;
  }, [all, narrowed, mine, referencesOnly]);

  const references = useMemo(
    () => (all.length ? narrowed(all, true).length : null),
    [all, narrowed],
  );
  return {
    cards,
    counts,
    authors,
    hiddenCommunityWorks,
    tagCounts,
    mineCounts,
    references,
    empty: !all.length,
  };
}
