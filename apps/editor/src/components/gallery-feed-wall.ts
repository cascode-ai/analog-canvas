import { gallerySearchQuery } from "../gallery-search";
/**
 * What the wall holds and how it loads: the first page and every later one,
 * the tag counts beside it, refreshes, likes, and entries taken off it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { galleryLikeRequest } from "../gallery-like-request";
import {
  announceGalleryChange,
  removeGalleryAuthorEntry,
  galleryFeedQueryKey,
  loadGalleryFeed,
  galleryTagScope,
  loadGalleryTagSummary,
  subscribeGalleryRefresh,
  type GalleryFeedEntry,
  type GalleryFeedPage,
  type GalleryChange,
  type GalleryFeedQuery,
  type GalleryFeedState,
  type GalleryLandingPreload,
  withLoadedTail,
  type GalleryQuickFilterCounts,
  type GalleryTagSummary,
} from "../gallery-client";
import { isRequestFailure, requestFailureOf } from "../request-failure";
import { requestSignIn } from "./sign-in-request";

/**
 * The eager landing request is one-use: the wall takes it only for its first
 * load, and only when it asks exactly the query the preload asked (an older
 * preload with no recorded query asked the unfiltered wall). Never replay it
 * after the reader changes the wall query or the wall refreshes.
 */
export function canReuseGalleryLandingFeed(
  refreshSignal: number,
  loadedQuery: string | null,
  preloadedQuery: string | undefined,
  query: GalleryFeedQuery,
): boolean {
  return (
    refreshSignal === 0 &&
    loadedQuery === null &&
    (preloadedQuery ?? "") === galleryFeedQueryKey(query)
  );
}

/** The pair counts the Worker sent, with one entry taken off the wall. */
function pairCountsWithout(
  counts: GalleryQuickFilterCounts,
  entry: GalleryFeedEntry,
  removed: boolean,
): Pick<
  GalleryQuickFilterCounts,
  | "withoutNetlist"
  | "ai"
  | "human"
  | "subcomponents"
  | "topLevel"
  | "withoutReference"
  | "sim"
> {
  const less = (
    key:
      | "withoutNetlist"
      | "ai"
      | "human"
      | "subcomponents"
      | "topLevel"
      | "withoutReference"
      | "sim",
    matches: boolean,
  ) =>
    counts[key] === undefined
      ? {}
      : { [key]: counts[key]! - Number(removed && matches) };
  return {
    ...less("withoutNetlist", entry.netlistable !== true),
    ...less("withoutReference", entry.hasReference !== true),
    ...less("sim", entry.simVerified === true),
    ...less("ai", entry.aiGenerated === true),
    ...less("human", entry.aiGenerated !== true),
    ...less("subcomponents", entry.parentEntryId !== undefined),
    ...less("topLevel", entry.parentEntryId === undefined),
  };
}

/** The reason counts once one entry has left the wall. */
function attentionKindsWithout(
  counts: Record<string, number> | undefined,
  entry: GalleryFeedEntry,
  removed: boolean,
): { attentionKinds?: Record<string, number> } {
  if (!counts) return {};
  if (!removed || entry.attention?.status !== "needs-attention")
    return { attentionKinds: counts };
  const next = { ...counts };
  for (const kind of new Set(entry.attention.issues.map((i) => i.kind)))
    if (next[kind]) next[kind] -= 1;
  return { attentionKinds: next };
}

/**
 * The wall once the server answered a thumb: the entry's own count, or,
 * when Liked narrows the wall and the like was taken back, the wall without
 * it, its total, contributors and quick-filter counts one entry less.
 */
export function withGalleryLike(
  previous: GalleryFeedState,
  entryId: string,
  result: { likes?: number; likedByViewer?: boolean },
  likedOnly: boolean,
): GalleryFeedState {
  const entry = previous.entries.find((item) => item.id === entryId);
  if (!entry) return previous;
  const liked = result.likedByViewer === true;
  const removed = likedOnly && !liked;
  return {
    ...previous,
    entries: removed
      ? previous.entries.filter((item) => item.id !== entryId)
      : previous.entries.map((item): GalleryFeedEntry =>
          item.id === entryId
            ? {
                ...item,
                likes: result.likes ?? item.likes ?? 0,
                likedByViewer: liked,
              }
            : item,
        ),
    total:
      removed && previous.total !== null ? previous.total - 1 : previous.total,
    ...(removed && previous.authors
      ? { authors: removeGalleryAuthorEntry(previous.authors, entry) }
      : {}),
    ...(previous.filterCounts
      ? {
          filterCounts: {
            attention:
              previous.filterCounts.attention -
              Number(removed && entry.attention?.status === "needs-attention"),
            netlistable:
              previous.filterCounts.netlistable -
              Number(removed && entry.netlistable === true),
            ...pairCountsWithout(previous.filterCounts, entry, removed),
            liked:
              previous.filterCounts.liked +
              Number(liked) -
              Number(entry.likedByViewer === true),
            ...attentionKindsWithout(
              previous.filterCounts.attentionKinds,
              entry,
              removed,
            ),
          },
        }
      : {}),
  };
}

/** Keep a directly located tile interactive at the end of the ranked prefix
 * until a server page supplies its proper place. */
function rankedPage(
  previous: GalleryFeedState,
  page: GalleryFeedPage,
  append: boolean,
) {
  const last = previous.entries.at(-1);
  const linked = last?.id === previous.linkedTailId ? last : undefined;
  const ranked = linked ? previous.entries.slice(0, -1) : previous.entries;
  const next = append
    ? {
        ...page,
        entries: [
          ...ranked,
          ...page.entries.filter(
            (entry) => !ranked.some((shown) => shown.id === entry.id),
          ),
        ],
      }
    : withLoadedTail(
        { entries: ranked, nextCursor: previous.nextCursor },
        page,
      );
  return linked &&
    page.nextCursor !== null &&
    !next.entries.some((entry) => entry.id === linked.id)
    ? { ...next, entries: [...next.entries, linked], linkedTailId: linked.id }
    : { ...next, linkedTailId: undefined };
}

export function useGalleryWall({
  active,
  preload,
  feedQuery,
  searchQuery,
  serverSearch,
  likedOnly,
  reportLikeFailure,
}: {
  active: boolean;
  preload: GalleryLandingPreload | undefined;
  feedQuery: GalleryFeedQuery;
  searchQuery: string;
  serverSearch: string;
  likedOnly: boolean;
  reportLikeFailure: (message: string | null) => void;
}) {
  const [tagOptions, setTagOptions] = useState<
    { tag: string; count: number }[]
  >([]);
  const [tagGroupCounts, setTagGroupCounts] = useState<Record<string, number>>(
    {},
  );
  // Which wall filters the shown tag counts answer; counts for any other
  // combination show as loading rather than as stale numbers.
  const [tagCountsScope, setTagCountsScope] = useState<string | null>(null);
  const tagScope = galleryTagScope(feedQuery);
  const [refreshSignal, setRefreshSignal] = useState(0);
  // A like taken back under Liked removes its drawing from the wall without
  // reloading it; this recounts the tags beside it.
  const [tagCountsRefresh, setTagCountsRefresh] = useState(0);

  // Keyed by the scope, not the query: choosing a tag changes the wall but
  // not the counts beside it.
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const apply = (payload: GalleryTagSummary) => {
      setTagOptions(payload.tags);
      setTagGroupCounts(
        Object.fromEntries(
          payload.groups.map(({ group, count }) => [group, count]),
        ),
      );
      setTagCountsScope(tagScope);
    };
    const request =
      refreshSignal === 0 &&
      tagCountsRefresh === 0 &&
      tagCountsScope === null &&
      preload &&
      (preload.tagsScope ?? "") === tagScope
        ? preload.tags
        : loadGalleryTagSummary(fetch, feedQuery);
    void request.then((payload) => {
      if (!cancelled) apply(payload);
    });
    return () => {
      cancelled = true;
    };
  }, [active, preload, refreshSignal, tagCountsRefresh, tagScope]);
  const [state, setState] = useState<GalleryFeedState>({
    status: "loading",
    entries: [],
    nextCursor: null,
    total: null,
  });
  // The tiles on screen when the filters changed, held dimmed until the new
  // combination answers, so the wall never blanks between two of them.
  const [heldWall, setHeldWall] = useState<GalleryFeedEntry[]>([]);
  const shownWallRef = useRef<GalleryFeedEntry[]>([]);
  const loadingMoreRef = useRef(false);
  const firstPageLoadingRef = useRef(true);
  const feedGenerationRef = useRef(0);
  const loadedQueryRef = useRef<string | null>(null);

  const refreshWall = useCallback((change: GalleryChange | null) => {
    // Invalidate an older first-page or cursor request immediately. The
    // effect triggered below will claim a fresh generation.
    feedGenerationRef.current += 1;
    firstPageLoadingRef.current = true;
    loadingMoreRef.current = false;
    const previewRevision = change?.previewRevision;
    // A pin moves entries across page boundaries. Restart from the server's first cursor.
    if (change?.pinned !== undefined) loadedQueryRef.current = null;
    if (
      change &&
      (previewRevision !== undefined || change.highlighted !== undefined)
    ) {
      setState((previous) => ({
        ...previous,
        entries: previous.entries.map((entry) =>
          entry.id === change.entryId
            ? {
                ...entry,
                ...(previewRevision !== undefined ? { previewRevision } : {}),
                ...(change.highlighted !== undefined
                  ? { highlighted: change.highlighted }
                  : {}),
              }
            : entry,
        ),
      }));
    }
    setRefreshSignal((previous) => previous + 1);
  }, []);
  useEffect(() => subscribeGalleryRefresh(refreshWall), [refreshWall]);

  /**
   * One thumb per account, taken back by pressing again; the Owner's
   * accounts add a heart each press and `take` one back. The server owns the
   * count; this applies what it returns rather than guessing, so two tabs
   * cannot drift apart.
   */
  async function toggleLike(entryId: string, take = false): Promise<void> {
    const failure = "Could not confirm the like. Try again.";
    reportLikeFailure(null);
    let response: Response;
    try {
      response = await galleryLikeRequest(entryId, take);
    } catch {
      reportLikeFailure(failure);
      return;
    }
    // Signed out: the header's sign-in choices, every way this site offers,
    // never one provider picked for the reader (#2157). The wall stays.
    if (response.status === 401) {
      requestSignIn();
      return;
    }
    if (!response.ok) {
      reportLikeFailure((await requestFailureOf(response, failure)).message);
      return;
    }
    const result = (await response.json().catch(() => null)) as {
      likes?: number;
      likedByViewer?: boolean;
    } | null;
    if (!result) {
      reportLikeFailure(failure);
      return;
    }
    setState((previous) =>
      withGalleryLike(previous, entryId, result, likedOnly),
    );
    if (likedOnly) setTagCountsRefresh((previous) => previous + 1);
    announceGalleryChange({ entryId });
  }

  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const generation = ++feedGenerationRef.current;
    firstPageLoadingRef.current = true;
    loadingMoreRef.current = false;
    const queryKey = galleryFeedQueryKey(feedQuery);
    const changingQuery = loadedQueryRef.current !== queryKey;
    if (changingQuery) {
      setHeldWall(shownWallRef.current);
      setState({
        status: "loading",
        entries: [],
        nextCursor: null,
        total: null,
      });
    }
    const request =
      preload?.feed &&
      canReuseGalleryLandingFeed(
        refreshSignal,
        loadedQueryRef.current,
        preload.feedQuery,
        feedQuery,
      )
        ? preload.feed
        : loadGalleryFeed(fetch, feedQuery);
    void request.then((page) => {
      if (cancelled || generation !== feedGenerationRef.current) return;
      firstPageLoadingRef.current = false;
      setHeldWall([]);
      if (isRequestFailure(page)) {
        if (!changingQuery) return;
        loadedQueryRef.current = queryKey;
        setState({
          status: "unavailable",
          failure: page.message,
          entries: [],
          nextCursor: null,
          total: null,
        });
      } else if (page) {
        loadedQueryRef.current = queryKey;
        // Only a server that says it searched has answered the search; any
        // other page is narrowed here, by the same rule, as it loads.
        const search = page.search ?? "";
        // The same wall refreshed (the window came back into focus, another
        // tab published) keeps the older pages it had loaded.
        setState((previous) =>
          !changingQuery && previous.status === "ready"
            ? {
                status: "ready",
                ...rankedPage(previous, page, false),
                search,
              }
            : { status: "ready", ...page, search },
        );
      }
    });
    return () => {
      cancelled = true;
      feedGenerationRef.current += 1;
    };
  }, [active, feedQuery, preload, refreshSignal]);

  // Appends the page after `cursor` unless a page is already on its way, and
  // says whether it started one. The sentinel calls it as the wall's end comes
  // into view; a linked circuit's search calls it until that circuit loads.
  const loadPageAfterRef = useRef<(cursor: string) => boolean>(() => false);
  loadPageAfterRef.current = (cursor: string): boolean => {
    if (!active) return false;
    if (firstPageLoadingRef.current) return false;
    if (loadingMoreRef.current) return false;
    // Words the server has not been asked yet: it will answer them over the
    // whole Gallery, so reading older pages for them now is wasted.
    if (gallerySearchQuery(searchQuery) !== serverSearch) return false;
    loadingMoreRef.current = true;
    const generation = feedGenerationRef.current;
    void loadGalleryFeed(fetch, { ...feedQuery, cursor }).then((page) => {
      if (generation !== feedGenerationRef.current) return;
      loadingMoreRef.current = false;
      if (isRequestFailure(page)) {
        // The wall stays; the reader sees why it stopped and retries.
        setState((previous) =>
          previous.status === "ready" && previous.nextCursor === cursor
            ? { ...previous, failure: page.message }
            : previous,
        );
        return;
      }
      setState((previous) =>
        previous.status === "ready" && previous.nextCursor === cursor
          ? {
              ...previous,
              failure: undefined,
              ...rankedPage(previous, page, true),
              total: page.total ?? previous.total,
              ...(page.authors ? { authors: page.authors } : {}),
              ...(page.sources ? { sources: page.sources } : {}),
              ...(page.filterCounts ? { filterCounts: page.filterCounts } : {}),
            }
          : previous,
      );
    });
    return true;
  };

  // The sentinel appends the next newest-first page as it comes into view.
  // Once the server returns no cursor, the wall is complete and stops.
  const { nextCursor } = state;
  useEffect(() => {
    if (!active) return;
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    if (nextCursor === null) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((observed) => {
      if (!observed.some((entry) => entry.isIntersecting)) return;
      loadPageAfterRef.current(nextCursor);
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [active, nextCursor, feedQuery]);

  function removeManagedEntry(entry: GalleryFeedEntry): void {
    setState((previous) => ({
      ...previous,
      linkedTailId:
        previous.linkedTailId === entry.id ? undefined : previous.linkedTailId,
      entries: previous.entries.filter(
        (candidate) => candidate.id !== entry.id,
      ),
      total: previous.total === null ? null : previous.total - 1,
      ...(previous.authors
        ? { authors: removeGalleryAuthorEntry(previous.authors, entry) }
        : {}),
      ...(previous.filterCounts
        ? {
            filterCounts: {
              attention:
                previous.filterCounts.attention -
                Number(entry.attention?.status === "needs-attention"),
              netlistable:
                previous.filterCounts.netlistable -
                Number(entry.netlistable === true),
              ...pairCountsWithout(previous.filterCounts, entry, true),
              liked:
                previous.filterCounts.liked -
                Number(entry.likedByViewer === true),
              ...attentionKindsWithout(
                previous.filterCounts.attentionKinds,
                entry,
                true,
              ),
            },
          }
        : {}),
    }));
    const removedTags = new Set(entry.tags ?? []);
    if (removedTags.size > 0) {
      setTagOptions((previous) =>
        previous
          .map((option) =>
            removedTags.has(option.tag)
              ? { ...option, count: option.count - 1 }
              : option,
          )
          .filter((option) => option.count > 0),
      );
    }
  }
  return {
    tagOptions,
    refreshWall,
    tagGroupCounts,
    tagCountsScope,
    tagScope,
    setRefreshSignal,
    state,
    setState,
    heldWall,
    // Whether the wall held is the answer to the current query, rather than
    // to the one before it while the new one is about to be asked.
    answersQuery: loadedQueryRef.current === galleryFeedQueryKey(feedQuery),
    shownWallRef,
    sentinelRef,
    toggleLike,
    removeManagedEntry,
    /** Asks for the next page; false when none could start now. */
    loadNextPage: () =>
      state.status === "ready" &&
      state.nextCursor !== null &&
      loadPageAfterRef.current(state.nextCursor),
    retryNextPage: () => {
      if (state.nextCursor === null) return;
      // The reason stays unless a request has started in its place.
      if (loadPageAfterRef.current(state.nextCursor))
        setState((previous) => ({ ...previous, failure: undefined }));
    },
  };
}
