import { useMemo, useCallback } from "react";
import { galleryTagGroup } from "../gallery-taxonomy";
// Review groups raw author tags itself, through every alias (its own chunk).
import aliases from "../gallery-taxonomy-aliases.json";
import {
  hasReference,
  matchesMine,
  matchesReviewSearch,
  MINE_FILTERS,
  reviewAuthors,
  tagged,
  type MineFilter,
  type ReviewCard,
} from "../review-queue";
import type { useReviewFilters } from "./review-browse";

export function useReviewList(
  ordered: ReviewCard[],
  ready: Record<string, ReviewCard[]>,
  {
    scope,
    author,
    mine,
    tags,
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
  // The author, one's own drawings, the tags and the search narrow every
  // list alike; the reference filter is each list's own: the one chosen
  // has it as set, any other as choosing it would set it.
  const narrowed = useCallback(
    (
      list: readonly ReviewCard[],
      references: boolean,
      own: MineFilter | null = mine,
      byAuthor = author,
      selectedTags = tags,
    ) =>
      list.filter(
        (each) =>
          matchesNetlist(each) &&
          (!references || hasReference(each)) &&
          (!byAuthor || each.author === byAuthor) &&
          (!own || matchesMine(each, own)) &&
          tagged(each, selectedTags) &&
          matchesReviewSearch(each, search),
      ),
    [author, search, mine, tags, matchesNetlist],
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
  // The Gallery's tags over this list as the other filters leave it: each
  // tag counts its drawings, each group the drawings with any of its tags.
  const tagCounts = useMemo(() => {
    const byTag = new Map<string, number>();
    const byGroup = new Map<string, number>();
    for (const each of narrowed(all, referencesOnly, mine, author, [])) {
      const own = new Set((each.tags ?? []).map((tag) => tag.toLowerCase()));
      for (const tag of own) byTag.set(tag, (byTag.get(tag) ?? 0) + 1);
      for (const group of new Set(
        [...own].map((tag) => galleryTagGroup(tag, aliases)),
      ))
        byGroup.set(group, (byGroup.get(group) ?? 0) + 1);
    }
    return {
      tags: [...byTag].map(([tag, count]) => ({
        tag,
        count,
        group: galleryTagGroup(tag, aliases),
      })),
      groups: Object.fromEntries(byGroup),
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
