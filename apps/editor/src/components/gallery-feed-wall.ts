import { galleryReaderScope } from "../gallery-reader-scope";
import { ACCOUNT_CHANGED_EVENT, readSessionUser } from "./account";
import {
  followWallPosition,
  saveWallReturn,
  takeWallReturn,
  wallPosition,
  type WallReturn,
  type WallPosition,
} from "./gallery-wall-return";
import { galleryFocusEntryId } from "../gallery-focus";
import { gallerySearchQuery } from "../gallery-search";
/**
 * What the wall holds and how it loads: the first page and every later one,
 * the tag counts beside it, refreshes, likes, and entries taken off it.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  announceGalleryChange,
  GALLERY_ENTRY_MISSING,
  GALLERY_READER_CHANGED,
  galleryFeedQueryKey,
  loadGalleryFeed,
  loadGalleryEntry,
  loadGalleryWall,
  galleryTagScope,
  loadGalleryTagSummary,
  subscribeGalleryRefresh,
  type GalleryFeedEntry,
  type GalleryChange,
  type GalleryFeedQuery,
  type GalleryFeedState,
  type GalleryLandingPreload,
  type GalleryWallPage,
  withRefreshedPage,
  type GalleryQuickFilterCounts,
  type GalleryTagSummary,
} from "../gallery-client";
import { removeGalleryAuthorEntry } from "../gallery-contributor-order";
import { isRequestFailure, requestFailureOf } from "../request-failure";
import { requestSignIn } from "./sign-in-request";

const presentationReads = () => import("../gallery-presentation-request");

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
  const key = galleryFeedQueryKey(query);
  return (
    refreshSignal === 0 &&
    loadedQuery === null &&
    (preloadedQuery === undefined
      ? key === "" || key === "tier=auto"
      : preloadedQuery === key)
  );
}

export function canReuseGalleryLandingTags(
  preloadedScope: string | undefined,
  tagScope: string,
): boolean {
  return preloadedScope === undefined
    ? tagScope === "" || tagScope === "tier=auto"
    : preloadedScope === tagScope;
}

/** The pair counts the Worker sent, with one entry taken off the wall. */
function pairCountsWithout(
  counts: GalleryQuickFilterCounts,
  entry: GalleryFeedEntry,
  removed: boolean,
  unpublished = false,
): Pick<
  GalleryQuickFilterCounts,
  | "withoutNetlist"
  | "ai"
  | "human"
  | "subcomponents"
  | "topLevel"
  | "withoutReference"
  | "sim"
  | "verified"
  | "netlistTier"
  | "allTiers"
  | "totalVerified"
> {
  const less = (
    key:
      | "withoutNetlist"
      | "ai"
      | "human"
      | "subcomponents"
      | "topLevel"
      | "withoutReference"
      | "sim"
      | "verified"
      | "netlistTier"
      | "allTiers",
    matches: boolean,
  ) => {
    const current = counts[key];
    return current === undefined
      ? {}
      : { [key]: current - Number(removed && matches) };
  };
  return {
    ...less("withoutNetlist", entry.netlistable !== true),
    ...less("withoutReference", entry.hasReference !== true),
    ...less("sim", entry.simVerified === true),
    ...less("ai", entry.aiGenerated === true),
    ...less("human", entry.aiGenerated !== true),
    ...less("subcomponents", entry.parentEntryId !== undefined),
    ...less("topLevel", entry.parentEntryId === undefined),
    ...less("verified", entry.verified === true),
    ...less(
      "netlistTier",
      entry.verified === true || entry.netlistable === true,
    ),
    ...less("allTiers", true),
    ...(counts.totalVerified === undefined
      ? {}
      : {
          totalVerified: unpublished
            ? Math.max(
                0,
                counts.totalVerified -
                  Number(removed && entry.verified === true),
              )
            : counts.totalVerified,
        }),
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

function updateWallTiles(
  wall: GalleryFeedState,
  id: string,
  update: (entry: GalleryFeedEntry) => GalleryFeedEntry | undefined,
): GalleryFeedState {
  const updateGroup = (entries: GalleryFeedEntry[]) =>
    entries.flatMap((entry) => {
      if (entry.id !== id) return [entry];
      const next = update(entry);
      return next ? [next] : [];
    });
  return {
    ...wall,
    pages: wall.pages.map(updateGroup),
    pinned: updateGroup(wall.pinned),
    linkedEntry:
      wall.linkedEntry?.id === id ? update(wall.linkedEntry) : wall.linkedEntry,
  };
}

/** A circuit's likes as the server answers a thumb. */
export type GalleryLike = Required<
  Pick<GalleryFeedEntry, "likes" | "likedByViewer">
>;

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
  const entry =
    previous.pinned.find((item) => item.id === entryId) ??
    (previous.linkedEntry?.id === entryId ? previous.linkedEntry : undefined) ??
    previous.pages.flat().find((item) => item.id === entryId);
  if (!entry) return previous;
  const liked = result.likedByViewer === true;
  const removed = likedOnly && !liked;
  return {
    ...updateWallTiles(previous, entryId, (item) =>
      removed
        ? undefined
        : {
            ...item,
            likes: result.likes ?? item.likes ?? 0,
            likedByViewer: liked,
          },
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

/** The wall after withdrawing or rejecting an entry out of public status. */
export function withoutManagedGalleryEntry(
  previous: GalleryFeedState,
  entry: GalleryFeedEntry,
): GalleryFeedState {
  return {
    ...updateWallTiles(previous, entry.id, () => undefined),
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
            ...pairCountsWithout(previous.filterCounts, entry, true, true),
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
  };
}

const EMPTY_TAG_OPTIONS: GalleryTagSummary["tags"] = [];
const EMPTY_GROUP_COUNTS: Record<string, number> = {};
/** Circuits under each concept (#2751), by kind; the attribute group's own count. */
const EMPTY_CONCEPT_COUNTS: {
  functions: Record<string, number>;
  implementations: Record<string, number>;
  attributes: Record<string, number>;
  attributed?: number;
} = { functions: {}, implementations: {}, attributes: {} };

const EMPTY_WALL: GalleryFeedState = {
  status: "loading",
  pages: [],
  pinned: [],
  firstCursor: null,
  nextCursor: null,
  total: null,
};

/** The first page can leave a former head entry behind in an older page. */
function promotedEntriesToRefresh(
  previous: GalleryFeedState,
  next: GalleryFeedState,
  retry: string[],
): string[] {
  const fresh = new Set(
    [...next.pinned, ...(next.pages[0] ?? [])].map(({ id }) => id),
  );
  const tail = new Set(
    next.pages
      .slice(1)
      .flat()
      .map(({ id }) => id),
  );
  const linked = next.linkedEntry?.id;
  const refresh = new Set(
    [...previous.pinned.map(({ id }) => id), ...retry].filter(
      (id) => !fresh.has(id) && (tail.has(id) || id === linked),
    ),
  );
  if (linked && next.firstCursor === null && !fresh.has(linked))
    refresh.add(linked);
  return [...refresh];
}

async function revalidateReturnedWall(
  previous: GalleryFeedState,
  page: GalleryWallPage,
  query: GalleryFeedQuery,
  cancelled: () => boolean,
) {
  if (page.incompletePinHead)
    return {
      failure: "server-error",
      message: "Could not refresh pinned circuits.",
    } as const;
  const fresh = withRefreshedPage(undefined, page);
  while (fresh.nextCursor && fresh.pages.length < previous.pages.length) {
    const tail = await loadGalleryFeed(
      fetch,
      {
        ...query,
        cursor: fresh.nextCursor,
      },
      "reader-changed",
    );
    if (cancelled()) return null;
    if (isRequestFailure(tail)) return tail;
    if (tail.readerScope !== fresh.readerScope) return GALLERY_READER_CHANGED;
    fresh.pages.push(tail.entries);
    fresh.nextCursor = tail.nextCursor;
  }
  const id = previous.linkedEntry?.id;
  if (id) {
    const linked =
      fresh.pinned.find((e) => e.id === id) ??
      fresh.pages.flat().find((e) => e.id === id) ??
      (await loadGalleryEntry(fetch, id));
    if (linked !== GALLERY_ENTRY_MISSING) {
      if (isRequestFailure(linked)) return linked;
      fresh.linkedEntry = linked;
    }
  }
  return fresh;
}

export function useGalleryWall({
  active,
  preload,
  feedQuery,
  searchQuery,
  serverSearch,
  likedOnly,
  reportLikeFailure,
  reportPinReadFailure,
}: {
  active: boolean;
  preload: GalleryLandingPreload | undefined;
  feedQuery: GalleryFeedQuery;
  searchQuery: string;
  serverSearch: string;
  likedOnly: boolean;
  reportLikeFailure: (message: string | null) => void;
  reportPinReadFailure: (retry: () => void) => void;
}) {
  const [tagOptions, setTagOptions] = useState(EMPTY_TAG_OPTIONS);
  const [tagGroupCounts, setTagGroupCounts] = useState(EMPTY_GROUP_COUNTS);
  const [conceptCounts, setConceptCounts] = useState(EMPTY_CONCEPT_COUNTS);
  // Which wall filters the shown tag counts answer; counts for any other
  // combination show as loading rather than as stale numbers.
  const [tagCountsScope, setTagCountsScope] = useState<string | null>(null);
  const tagScope = galleryTagScope(feedQuery);
  const tagLandingAvailable = useRef(true);
  const [refreshSignal, setRefreshSignal] = useState(0);
  // A like taken back under Liked removes its drawing from the wall without
  // reloading it; this recounts the tags beside it.
  const [tagCountsRefresh, setTagCountsRefresh] = useState(0);

  // Keyed by the scope, not the query: choosing a tag changes the wall but
  // not the counts beside it.
  useEffect(() => {
    if (!active) {
      tagLandingAvailable.current = false;
      setTagOptions(EMPTY_TAG_OPTIONS);
      setTagGroupCounts(EMPTY_GROUP_COUNTS);
      setConceptCounts(EMPTY_CONCEPT_COUNTS);
      setTagCountsScope(null);
      return;
    }
    let cancelled = false;
    const apply = (payload: GalleryTagSummary) => {
      setTagOptions(payload.tags);
      setTagGroupCounts(
        Object.fromEntries(
          payload.groups.map(({ group, count }) => [group, count]),
        ),
      );
      const byId = (list: GalleryTagSummary["functions"]) =>
        Object.fromEntries((list ?? []).map(({ id, count }) => [id, count]));
      setConceptCounts({
        functions: byId(payload.functions),
        implementations: byId(payload.implementations),
        attributes: byId(payload.attributes),
        ...(payload.attributed !== undefined
          ? { attributed: payload.attributed }
          : {}),
      });
      setTagCountsScope(tagScope);
    };
    const request =
      tagLandingAvailable.current &&
      refreshSignal === 0 &&
      tagCountsRefresh === 0 &&
      tagCountsScope === null &&
      preload &&
      canReuseGalleryLandingTags(preload.tagsScope, tagScope)
        ? preload.tags
        : loadGalleryTagSummary(fetch, feedQuery);
    void request.then((payload) => {
      if (!cancelled) {
        tagLandingAvailable.current = false;
        apply(payload);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [active, preload, refreshSignal, tagCountsRefresh, tagScope]);
  const [state, setState] = useState(EMPTY_WALL);
  const latestWall = useRef(state);
  latestWall.current = state;
  const queryKey = galleryFeedQueryKey(feedQuery);
  const loadingMoreRef = useRef(false);
  const retryReturn = useRef(false);
  const firstPageLoadingRef = useRef(true);
  const feedGenerationRef = useRef(0);
  const loadedQueryRef = useRef<string | null>(null);
  const shelfReturn = useRef<WallReturn | null>(null);
  const pendingPosition = useRef<WallPosition | null>(null);

  function rememberWall(destination: "tab" | "shelf") {
    if (
      !active ||
      state.readerScope === undefined ||
      state.status !== "ready" ||
      loadedQueryRef.current !== queryKey
    )
      return;
    const record = {
      reader: state.readerScope,
      query: queryKey,
      wall: state,
      position: wallPosition(),
    };
    if (destination === "tab") saveWallReturn(record);
    else shelfReturn.current = record;
  }
  useEffect(() => {
    const leave = (event: PageTransitionEvent) => {
      rememberWall("tab");
      if (event.persisted)
        document
          .querySelector<HTMLElement>(".gallery-shell")
          ?.style.setProperty("visibility", "hidden");
    };
    window.addEventListener("pagehide", leave);
    return () => window.removeEventListener("pagehide", leave);
  });
  useLayoutEffect(() => {
    if (active && pendingPosition.current && state.status === "ready") {
      const position = pendingPosition.current;
      pendingPosition.current = null;
      return followWallPosition(position);
    }
  }, [active, state]);
  const landingAvailable = useRef(true);
  const promotionRetries = useRef<string[]>([]);
  const pinRead = useRef<AbortController | null>(null);
  const pinHeadNeedsConfirmation = useRef(false);
  const flagReads = useRef(new Map<string, AbortController>());
  const latestQuery = useRef(feedQuery);
  latestQuery.current = feedQuery;
  const reportPinFailure = useRef(reportPinReadFailure);
  reportPinFailure.current = reportPinReadFailure;

  const refreshPinHead = useCallback(function readPinHead() {
    pinRead.current?.abort();
    const read = new AbortController();
    pinRead.current = read;
    void presentationReads()
      .then(({ readConfirmedPinHead }) =>
        readConfirmedPinHead(latestQuery.current, read.signal),
      )
      .catch(() => undefined)
      .then((pinned) => {
        if (read.signal.aborted) return;
        pinRead.current = null;
        if (!pinned) {
          reportPinFailure.current(readPinHead);
          return;
        }
        pinHeadNeedsConfirmation.current = false;
        setState((previous) => ({ ...previous, pinned }));
      });
  }, []);

  const refreshWall = useCallback(
    function refresh(change: GalleryChange | null) {
      const previewRevision = change?.previewRevision;
      const pinChanged =
        change?.pinnedAt !== undefined || change?.pinned !== undefined;
      if (change?.rereadPresentation) {
        const { entryId, rereadPresentation: field } = change;
        const key = `${entryId}:${field}`;
        flagReads.current.get(key)?.abort();
        const read = new AbortController();
        flagReads.current.set(key, read);
        void presentationReads()
          .then(({ readConfirmedFlag }) =>
            readConfirmedFlag(entryId, field, read.signal),
          )
          .catch(() => null)
          .then((result) => {
            if (read.signal.aborted) return;
            flagReads.current.delete(key);
            if (!result || isRequestFailure(result)) {
              if (result === GALLERY_ENTRY_MISSING) refresh(null);
              else reportPinFailure.current(() => refresh(change));
              return;
            }
            refresh(result);
          });
        return;
      }
      if (change && pinChanged) {
        flagReads.current.get(`${change.entryId}:pinned`)?.abort();
        flagReads.current.delete(`${change.entryId}:pinned`);
        pinHeadNeedsConfirmation.current = true;
      }
      if (change?.highlighted !== undefined) {
        flagReads.current.get(`${change.entryId}:highlighted`)?.abort();
        flagReads.current.delete(`${change.entryId}:highlighted`);
      }
      if (change?.verified !== undefined) {
        flagReads.current.get(`${change.entryId}:verified`)?.abort();
        flagReads.current.delete(`${change.entryId}:verified`);
      }
      if (
        change &&
        (previewRevision !== undefined ||
          change.highlighted !== undefined ||
          change.verified !== undefined ||
          change.readings !== undefined ||
          pinChanged)
      ) {
        setState((previous) => {
          const updatedWall = updateWallTiles(
            previous,
            change.entryId,
            (entry) => {
              const updated = {
                ...entry,
                ...(previewRevision !== undefined ? { previewRevision } : {}),
                ...(change.highlighted !== undefined
                  ? { highlighted: change.highlighted }
                  : {}),
              };
              if (change.verified === true) updated.verified = true;
              else if (change.verified === false) delete updated.verified;
              if (change.pinnedAt) updated.pinnedAt = change.pinnedAt;
              else if (change.pinnedAt === null || change.pinned === false)
                delete updated.pinnedAt;
              if (change.readings) {
                delete updated.card;
                delete updated.cardReadings;
                delete updated.hiddenReadings;
                Object.assign(updated, change.readings);
              }
              return updated;
            },
          );
          if (change.pinnedAt === null || change.pinned === false)
            updatedWall.pinned = updatedWall.pinned.filter(
              ({ id }) => id !== change.entryId,
            );
          return updatedWall;
        });
      }
      // Presentation leaves ordinary order, cursor and counts alone. Re-read
      // only the filtered pin strip when its membership may have changed.
      if (
        (pinChanged || change?.highlighted !== undefined) &&
        change?.verified === undefined &&
        previewRevision === undefined &&
        !change?.readings &&
        !firstPageLoadingRef.current &&
        !loadingMoreRef.current
      ) {
        if (!pinChanged && !pinHeadNeedsConfirmation.current) return;
        refreshPinHead();
        return;
      }
      // A read already in flight might contain the pre-write presentation.
      if (change?.highlighted !== undefined)
        pinHeadNeedsConfirmation.current = true;
      pinRead.current?.abort();
      pinRead.current = null;
      feedGenerationRef.current += 1;
      retryReturn.current = false;
      firstPageLoadingRef.current = true;
      loadingMoreRef.current = false;
      setRefreshSignal((previous) => previous + 1);
    },
    [refreshPinHead],
  );
  useEffect(() => subscribeGalleryRefresh(refreshWall), [refreshWall]);
  useEffect(() => {
    const reads = flagReads.current;
    return () => {
      for (const read of reads.values()) read.abort();
    };
  }, []);

  /**
   * One thumb per account, taken back by pressing again; the Owner's
   * accounts add a heart each press and `take` one back. The server owns the
   * count; this applies what it returns rather than guessing, so two tabs
   * cannot drift apart, and answers it for a card the wall does not hold.
   */
  async function toggleLike(
    entryId: string,
    take = false,
  ): Promise<GalleryLike | undefined> {
    const failure = "Could not confirm the like. Try again.";
    reportLikeFailure(null);
    let response: Response;
    try {
      const { galleryLikeRequest } = await import("../gallery-like-request");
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
    const result = (await response
      .json()
      .catch(() => null)) as GalleryLike | null;
    if (!result) {
      reportLikeFailure(failure);
      return;
    }
    setState((previous) =>
      withGalleryLike(previous, entryId, result, likedOnly),
    );
    if (likedOnly) setTagCountsRefresh((previous) => previous + 1);
    announceGalleryChange({ entryId });
    return result;
  }

  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!active) {
      landingAvailable.current = false;
      loadedQueryRef.current = null;
      setState(EMPTY_WALL);
      return;
    }
    let cancelled = false;
    const generation = ++feedGenerationRef.current;
    retryReturn.current = false;
    firstPageLoadingRef.current = true;
    loadingMoreRef.current = false;
    const changingQuery = loadedQueryRef.current !== queryKey;
    if (changingQuery) {
      setState(EMPTY_WALL);
      promotionRetries.current = [];
    }
    const useLanding =
      landingAvailable.current &&
      preload?.feed &&
      canReuseGalleryLandingFeed(
        refreshSignal,
        loadedQueryRef.current,
        preload.feedQuery,
        feedQuery,
      );
    if (!useLanding) landingAvailable.current = false;
    const request =
      useLanding && preload?.feed
        ? preload.feed
        : loadGalleryWall(fetch, feedQuery);
    // A link to one circuit opens the wall afresh: the tab's last wall would
    // put back the circuit linked before it (#3175).
    const left = takeWallReturn();
    const record =
      shelfReturn.current ??
      (galleryFocusEntryId(window.location.search) === null ? left : null);
    shelfReturn.current = record; // StrictMode can replay this effect before identity resolves.
    let restored: WallReturn | undefined;
    let confirmedReader: string | undefined;
    const identity =
      record &&
      readSessionUser(fetch, true).then((session) => {
        if (cancelled || generation !== feedGenerationRef.current) return;
        shelfReturn.current = null;
        if (session.available)
          confirmedReader = galleryReaderScope(session.user);
        if (record.reader === confirmedReader && record.query === queryKey) {
          restored = record;
          loadedQueryRef.current = queryKey;
          pendingPosition.current = record.position;
          setState(record.wall);
        } else if (latestWall.current.status === "ready") {
          window.dispatchEvent(new Event(ACCOUNT_CHANGED_EVENT));
        }
      });
    void request.then(async (page) => {
      if (record) await identity;
      if (cancelled || generation !== feedGenerationRef.current) return;
      if (
        (record || latestWall.current.status === "ready") &&
        (page === GALLERY_READER_CHANGED ||
          (!isRequestFailure(page) &&
            ((confirmedReader !== undefined &&
              confirmedReader !== page.ordinary.readerScope) ||
              (latestWall.current.status === "ready" &&
                latestWall.current.readerScope !== page.ordinary.readerScope))))
      ) {
        window.dispatchEvent(new Event(ACCOUNT_CHANGED_EVENT));
        return;
      }
      if (isRequestFailure(page)) {
        firstPageLoadingRef.current = false;
        if (pinHeadNeedsConfirmation.current) refreshPinHead();
        if (restored) {
          setState((previous) => ({ ...previous, failure: page.message }));
          retryReturn.current = true;
          return;
        }
        if (!changingQuery) return;
        loadedQueryRef.current = queryKey;
        setState({
          ...EMPTY_WALL,
          status: "unavailable",
          failure: page.message,
        });
      } else {
        if (restored && page.ordinary.readerScope === restored.reader) {
          const next = await revalidateReturnedWall(
            restored.wall,
            page,
            feedQuery,
            () => cancelled || generation !== feedGenerationRef.current,
          );
          if (!next || cancelled || generation !== feedGenerationRef.current)
            return;
          firstPageLoadingRef.current = false;
          if (next === GALLERY_READER_CHANGED) {
            window.dispatchEvent(new Event(ACCOUNT_CHANGED_EVENT));
            return;
          }
          if ("message" in next) {
            retryReturn.current = true;
            setState((previous) => ({ ...previous, failure: next.message }));
          } else {
            pendingPosition.current =
              latestWall.current === restored.wall
                ? wallPosition()
                : restored.position;
            setState(next);
          }
          return;
        }
        const current = latestWall.current;
        if (pinHeadNeedsConfirmation.current) {
          if (page.incompletePinHead) reportPinFailure.current(refreshPinHead);
          else pinHeadNeedsConfirmation.current = false;
        }
        const followups = changingQuery
          ? []
          : promotedEntriesToRefresh(
              current,
              withRefreshedPage(current, page),
              promotionRetries.current,
            );
        const details = followups.length
          ? await Promise.all(
              followups.map(
                async (id) => [id, await loadGalleryEntry(fetch, id)] as const,
              ),
            )
          : [];
        if (cancelled || generation !== feedGenerationRef.current) return;
        promotionRetries.current = details
          .filter(
            ([, detail]) =>
              isRequestFailure(detail) && detail !== GALLERY_ENTRY_MISSING,
          )
          .map(([id]) => id);
        firstPageLoadingRef.current = false;
        loadedQueryRef.current = queryKey;
        setState((previous) => {
          let next = withRefreshedPage(
            changingQuery ? undefined : previous,
            page,
          );
          for (const [id, detail] of details) {
            if (detail === GALLERY_ENTRY_MISSING)
              next = updateWallTiles(next, id, () => undefined);
            else if (!isRequestFailure(detail)) {
              next = updateWallTiles(next, id, (entry) => {
                const updated = { ...entry };
                if (detail.pinnedAt) updated.pinnedAt = detail.pinnedAt;
                else delete updated.pinnedAt;
                return updated;
              });
            }
          }
          return next;
        });
      }
    });
    return () => {
      cancelled = true;
      pinRead.current?.abort();
      pinRead.current = null;
      feedGenerationRef.current += 1;
    };
  }, [active, feedQuery, preload, queryKey, refreshPinHead, refreshSignal]);

  // Appends the page after `cursor` unless a page is already on its way, and
  // says whether it started one. The sentinel calls it as the wall's end comes
  // into view; a linked circuit's search calls it until that circuit loads.
  const loadPageAfterRef = useRef<(cursor: string) => boolean>(() => false);
  loadPageAfterRef.current = (cursor: string): boolean => {
    if (
      !active ||
      loadedQueryRef.current !== queryKey ||
      state.nextCursor !== cursor
    )
      return false;
    if (firstPageLoadingRef.current) return false;
    if (loadingMoreRef.current) return false;
    // Words the server has not been asked yet: it will answer them over the
    // whole Gallery, so reading older pages for them now is wasted.
    if (gallerySearchQuery(searchQuery) !== serverSearch) return false;
    loadingMoreRef.current = true;
    const generation = feedGenerationRef.current;
    void loadGalleryFeed(
      fetch,
      { ...feedQuery, cursor },
      "reader-changed",
    ).then((page) => {
      if (generation !== feedGenerationRef.current) return;
      loadingMoreRef.current = false;
      if (
        page === GALLERY_READER_CHANGED ||
        (!isRequestFailure(page) &&
          page.readerScope !== latestWall.current.readerScope)
      ) {
        window.dispatchEvent(new Event(ACCOUNT_CHANGED_EVENT));
        return;
      }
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
              pages: [...previous.pages, page.entries],
              linkedEntry:
                page.entries.find(
                  ({ id }) => id === previous.linkedEntry?.id,
                ) ?? previous.linkedEntry,
              nextCursor: page.nextCursor,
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
  const {
    nextCursor,
    pages: [firstPage],
  } = state;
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
  }, [active, nextCursor, feedQuery, firstPage]);

  function removeManagedEntry(entry: GalleryFeedEntry): void {
    const exhaustedAutoVerified =
      entry.verified === true &&
      feedQuery.tier === "auto" &&
      latestWall.current.filterCounts?.totalVerified === 1;
    setState((previous) => withoutManagedGalleryEntry(previous, entry));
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
    if (exhaustedAutoVerified) refreshWall(null);
  }
  const setLinkedEntry = useCallback((entry: GalleryFeedEntry) => {
    setState((previous) => ({ ...previous, linkedEntry: entry }));
  }, []);

  return {
    tagOptions,
    conceptCounts,
    rememberWall,
    refreshWall,
    tagGroupCounts,
    tagCountsScope,
    tagScope,
    state,
    setLinkedEntry,
    updateManagedEntry: (entry: GalleryFeedEntry) => {
      setState((previous) => updateWallTiles(previous, entry.id, () => entry));
      refreshWall(null);
    },
    // Whether the wall held is the answer to the current query, rather than
    // to the one before it while the new one is about to be asked.
    answersQuery: loadedQueryRef.current === queryKey,
    sentinelRef,
    toggleLike,
    removeManagedEntry,
    /** Asks for the next page; false when none could start now. */
    loadNextPage: () =>
      state.status === "ready" &&
      state.nextCursor !== null &&
      loadPageAfterRef.current(state.nextCursor),
    retryNextPage: () => {
      if (retryReturn.current) {
        rememberWall("shelf");
        refreshWall(null);
        return;
      }
      if (state.nextCursor === null) return;
      // The reason stays unless a request has started in its place.
      if (loadPageAfterRef.current(state.nextCursor))
        setState((previous) => ({ ...previous, failure: undefined }));
    },
  };
}
