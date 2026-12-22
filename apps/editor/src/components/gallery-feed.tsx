import { useEffect, useMemo, useRef, useState } from "react";
import "../styles/gallery-entry.css";

import {
  announceGalleryChange,
  galleryFeedQueryKey,
  galleryQueryFromFilters,
  galleryWallEntries,
  type GalleryAuthorOption,
  type GalleryFeedEntry,
  type GalleryFeedQuery,
  type GalleryQuickFilterCounts,
  type GalleryLandingPreload,
} from "../gallery-client";
import {
  galleryAuthorsOf,
  galleryNarrowedByline,
} from "../gallery-contributor-order";
import {
  galleryEntryMatchesQuery,
  gallerySearchQuery,
} from "../gallery-search";
import { galleryTileOpened, rememberGalleryReturn } from "../gallery-return";
import {
  galleryFiltersNarrowQuery,
  resolveActiveGalleryTier,
  type ActiveGalleryTier,
} from "../gallery-filters";
import {
  GALLERY_ISSUE_KINDS,
  galleryIssueKindLabel,
} from "../gallery-issue-kinds";

import { ACCOUNT_CHANGED_EVENT, readSessionUser } from "./account";
import { GalleryChrome } from "./gallery-chrome";
import { useGalleryDiscord } from "./gallery-discord";
import { GalleryTagSidebar } from "./gallery-tag-sidebar";
import {
  GalleryConceptTreeView,
  useGalleryConceptTree,
} from "./gallery-concept-tree";
import { Masonry } from "./masonry";
import { GallerySourceNote, useGalleryDatasets } from "./gallery-datasets";
import { GalleryOrderMenu } from "./gallery-order-menu";
import {
  galleryOrderPreference,
  galleryShuffleSeed,
  keepGallerySeed,
  newGalleryShuffleSeed,
  rememberGalleryOrder,
  type GalleryOrder,
} from "../gallery-order";
import { gallerySourceByKey, gallerySourceOfEntryId } from "../gallery-sources";
import { SITE_USAGE_NOTE } from "../usage-policy-note";
import { useGalleryFilters } from "./gallery-feed-filters";
import { useGalleryWall } from "./gallery-feed-wall";
import { useGalleryOwnerTools } from "./gallery-feed-owner-tools";
import type { GalleryNotice } from "./gallery-owner-controls";
import { useGalleryFocusLink } from "./gallery-feed-focus";
import {
  GalleryCountPanel,
  GallerySearchProgress,
} from "./gallery-feed-count-panel";
import {
  GalleryChosenFilters,
  GalleryFilterRows,
} from "./gallery-sidebar-filters";
import { galleryOriginTagMark } from "../gallery-origin-tags";
import { GalleryWallTile, type GalleryCardConcept } from "./gallery-feed-tile";
import { galleryPart } from "./gallery-part";

const GalleryWallEmptyStatus = galleryPart(() =>
  import("./gallery-feed-empty").then((module) => ({
    default: module.GalleryWallEmptyStatus,
  })),
);
const loadTierPyramid = () => import("./gallery-tier-pyramid");
const GalleryTierBar = galleryPart(() =>
  loadTierPyramid().then((module) => ({
    default: module.GalleryTierBar,
  })),
);
const GalleryTierExpand = galleryPart(() =>
  loadTierPyramid().then((module) => ({
    default: module.GalleryTierExpand,
  })),
);

const ShelfWall = galleryPart(
  () =>
    import("./shelf-wall").then((module) => ({ default: module.ShelfWall })),
  {
    loading: (
      <p className="gallery-status" data-testid="shelf-loading">
        Loading your shelf…
      </p>
    ),
  },
);
const GalleryReviewDialog = galleryPart(() =>
  import("./gallery-attention-review").then((module) => ({
    default: module.GalleryReviewDialog,
  })),
);
const GalleryDuplicateCheck = galleryPart(() =>
  import("./gallery-duplicate-check").then((module) => ({
    default: module.GalleryDuplicateCheck,
  })),
);

const loadOwnerControls = () => import("./gallery-owner-controls");
const RejectEntryDialog = galleryPart(() =>
  loadOwnerControls().then((module) => ({
    default: module.RejectEntryDialog,
  })),
);
const GalleryActionNotice = galleryPart(() =>
  loadOwnerControls().then((module) => ({
    default: module.GalleryActionNotice,
  })),
);

/** Every attention reason with its name, for the lazy review dialog. */
const GALLERY_ATTENTION_REASONS = GALLERY_ISSUE_KINDS.map((kind) => ({
  kind,
  label: galleryIssueKindLabel(kind),
}));

/** Entries still needing attention, per reason they carry. */
function countAttentionKinds(
  entries: readonly GalleryFeedEntry[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of entries) {
    if (entry.attention?.status !== "needs-attention") continue;
    for (const kind of new Set(entry.attention.issues.map((i) => i.kind)))
      counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

/** One feed page; the plain first request stays exactly `/api/gallery`. */
/**
 * Full-screen landing feed: every tile is one published circuit that opens
 * in the editor at `/g/<id>`. Bundled Library examples fill the wall while
 * the community gallery is empty or unreachable (development hosts have no
 * worker), so the landing page is never blank.
 */
interface GalleryFeedProps {
  discordInvite?: string | null;
  visitStats?: { pv: number; uv: number } | null | undefined;
  preload?: GalleryLandingPreload | undefined;
  filingNumber?: string | undefined;
}

export function GalleryFeed(props: GalleryFeedProps) {
  const [activation, setActivation] = useState(0);
  useEffect(() => {
    const renew = () => {
      void readSessionUser(fetch, true);
      setActivation((value) => value + 1);
    };
    const resume = (event: PageTransitionEvent) => {
      if (event.persisted) renew();
    };
    window.addEventListener("pageshow", resume);
    window.addEventListener(ACCOUNT_CHANGED_EVENT, renew);
    return () => {
      window.removeEventListener("pageshow", resume);
      window.removeEventListener(ACCOUNT_CHANGED_EVENT, renew);
    };
  }, []);
  return (
    <GalleryWallView
      key={activation}
      {...props}
      preload={activation ? undefined : props.preload}
    />
  );
}

function GalleryWallView({
  discordInvite,
  visitStats,
  preload,
  filingNumber,
}: GalleryFeedProps) {
  const { filters, setFilters, updateFilters, serverSearch } =
    useGalleryFilters();
  const {
    view,
    tier: tierFilter,
    author,
    ownerUserId,
    tags: selectedTags,
    functions: selectedFunctions,
    implementations: selectedImplementations,
    attributes: selectedAttributes,
    search: searchQuery,
    netlistable: netlistableOnly,
    withoutNetlist: withoutNetlistOnly,
    withoutReference: withoutReferenceOnly,
    sim: simOnly,
    ai: aiFilter,
    subcomponents: subcomponentsFilter,
    liked: likedOnly,
    attention: attentionOnly,
    attentionKind,
    parts: selectedParts,
    source,
    hideDatasets,
  } = filters;
  // A reference dataset's wall is read-only: no likes, no owner tools.
  const datasetWall = gallerySourceByKey(source);
  // An account narrows by its id. Its byline is then only the label, and
  // possibly a former one, so rewriting it must not reload the wall.
  const queriedAuthor = ownerUserId ? null : author;
  // The wall's order (#1615): the reader's kept choice, else a shuffle,
  // seeded as the landing preload was so it can reuse that first page.
  const [order, setOrder] = useState<GalleryOrder>(galleryOrderPreference);
  const [seed, setSeed] = useState(galleryShuffleSeed);
  function chooseOrder(next: GalleryOrder): void {
    rememberGalleryOrder(next);
    // Random again shuffles anew.
    if (next === "random") setSeed(keepGallerySeed(newGalleryShuffleSeed()));
    setOrder(next);
  }
  // One query for the first page, every later page and the landing preload.
  const feedQuery = useMemo<GalleryFeedQuery>(
    () =>
      galleryQueryFromFilters(
        { ...filters, search: serverSearch },
        { order, seed },
      ),
    [
      order,
      seed,
      queriedAuthor,
      ownerUserId,
      selectedTags,
      selectedFunctions,
      selectedImplementations,
      selectedAttributes,
      netlistableOnly,
      withoutNetlistOnly,
      withoutReferenceOnly,
      simOnly,
      aiFilter,
      subcomponentsFilter,
      likedOnly,
      attentionOnly,
      attentionKind,
      selectedParts,
      serverSearch,
      source,
      hideDatasets,
      tierFilter,
    ],
  );
  const [viewerId, setViewerId] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [isOwner, setIsOwner] = useState(false);
  // One of the Owner's own accounts, not every administrator: its tools
  // gate on OWNER_ACCOUNT_IDS (#1545).
  const [ownerAccount, setOwnerAccount] = useState(false);

  // Actions share the notice over the wall so the latest result is visible.
  const [notice, setNotice] = useState<GalleryNotice | null>(null);

  const {
    tagOptions,
    conceptCounts,
    rememberWall,
    tagGroupCounts,
    tagCountsScope,
    tagScope,
    state,
    setLinkedEntry,
    updateManagedEntry,
    answersQuery,
    sentinelRef,
    toggleLike,
    removeManagedEntry,
    refreshWall,
    loadNextPage,
    retryNextPage,
  } = useGalleryWall({
    active: view === "gallery",
    preload,
    feedQuery,
    searchQuery,
    serverSearch,
    likedOnly,
    reportPinReadFailure(retry) {
      setNotice({
        source: "owner",
        ok: false,
        text: "Could not refresh Gallery presentation.",
        retry() {
          setNotice(null);
          retry();
        },
      });
    },
    reportLikeFailure(message) {
      if (message !== null) {
        setNotice({ source: "like", ok: false, text: message });
      } else {
        setNotice((current) => (current?.source === "like" ? null : current));
      }
    },
  });
  useEffect(() => {
    let cancelled = false;
    void readSessionUser(fetch).then((session) => {
      const user = session.available ? session.user : null;
      if (cancelled) return;
      setSignedIn(user !== null);
      setViewerId(user?.id ?? null);
      setIsOwner(user?.isAdmin === true);
      setOwnerAccount(user?.isOwner === true);
    });
    return () => {
      cancelled = true;
    };
  }, [view]);

  const {
    duplicateReport,
    setDuplicateReport,
    ownerBusy,
    pendingPresentation,
    rejecting,
    setRejecting,
    reviewing,
    setReviewing,
    withdrawEntry,
    setPresentation,
    rejectEntry,
  } = useGalleryOwnerTools({
    isOwner,
    removeManagedEntry,
    refreshWall,
    setOwnerNotice: (next) => setNotice(next && { ...next, source: "owner" }),
  });

  function selectAuthor(
    nextAuthor: string | null,
    nextOwnerUserId: string | null = null,
  ): void {
    updateFilters({
      author: nextAuthor,
      ownerUserId: nextOwnerUserId,
      // "All authors" is the community wall, whichever wall is open.
      ...(nextAuthor === null && nextOwnerUserId === null
        ? { source: null }
        : {}),
    });
  }

  // A reference dataset is listed among the contributors (#1574) and opens
  // its own wall. An author, a like or a review is the community's; the
  // other filters carry over.
  function selectDataset(key: string): void {
    updateFilters({
      source: key,
      hideDatasets: false,
      author: null,
      ownerUserId: null,
      liked: false,
      attention: false,
      attentionKind: null,
    });
  }

  // The contributor list's Datasets box: off, the wall is the community's
  // alone; a dataset's wall or the Datasets filter then has nothing to show.
  function toggleDatasets(): void {
    updateFilters(
      hideDatasets
        ? { hideDatasets: false }
        : {
            hideDatasets: true,
            source: null,
            ...(aiFilter === "dataset" ? { ai: null } : {}),
          },
    );
  }

  function selectContributor(option: GalleryAuthorOption): void {
    updateFilters({
      author: option.author,
      ownerUserId: option.ownerUserId ?? null,
    });
  }

  // A card's tag filters by its exact text; one naming a concept the card's
  // classification holds chooses that concept instead (#2751).
  function toggleTag(tag: string): void {
    setFilters((previous) => ({
      ...previous,
      tags: previous.tags.includes(tag)
        ? previous.tags.filter((candidate) => candidate !== tag)
        : [...previous.tags, tag],
    }));
  }

  function chooseConcept({ filter, id }: GalleryCardConcept): void {
    setFilters((previous) =>
      previous[filter].includes(id)
        ? previous
        : { ...previous, [filter]: [...previous[filter], id] },
    );
  }

  // A link or kept choice from before the concept tree names a concept by
  // its tag; it is chosen as the concept, which the tree shows (#2751).
  const conceptTree = useGalleryConceptTree();
  useEffect(() => {
    if (!conceptTree || selectedTags.length === 0) return;
    setFilters((previous) => {
      const patch = conceptTree.tagsAsConcepts(previous);
      return patch ? { ...previous, ...patch } : previous;
    });
  }, [conceptTree, selectedTags, setFilters]);

  const entries = useMemo(
    () => (answersQuery ? galleryWallEntries(state) : []),
    [answersQuery, state],
  );
  const normalizedSearchQuery = gallerySearchQuery(searchQuery);
  // Once the server has answered this search, its totals, tags and
  // contributors are the search's and nothing older is left to read; until
  // then the wall narrows what it has loaded, by the same rule.
  const searchAnswered =
    Boolean(normalizedSearchQuery) && state.search === normalizedSearchQuery;
  const searchingLoaded = Boolean(normalizedSearchQuery) && !searchAnswered;
  // The server's answer stands as it came: a concept's other names match
  // circuits whose own words do not (#2751). Only while it is on its way
  // does the wall narrow what it holds by the plain text rule.
  const visibleEntries = searchingLoaded
    ? entries.filter((entry) =>
        galleryEntryMatchesQuery(entry, normalizedSearchQuery),
      )
    : entries;
  // Words not yet answered by the server: still being typed, or about to be
  // asked. Meanwhile the wall shown before them stays, dimmed, when they
  // match nothing loaded, rather than blanking until the answer (#2160).
  const wordsPending =
    searchingLoaded &&
    (normalizedSearchQuery !== serverSearch || !answersQuery);
  const answeredWallRef = useRef<GalleryFeedEntry[]>([]);
  if (view !== "gallery") answeredWallRef.current = [];
  if (
    view === "gallery" &&
    state.status === "ready" &&
    answersQuery &&
    !wordsPending
  ) {
    const promoted = new Set(state.pinned.map(({ id }) => id));
    if (state.linkedEntry) promoted.add(state.linkedEntry.id);
    answeredWallRef.current = visibleEntries.filter(
      ({ id }) => !promoted.has(id),
    );
  }
  const holdingAnswered =
    state.status === "ready" &&
    wordsPending &&
    visibleEntries.length === 0 &&
    answeredWallRef.current.length > 0;
  const loadingHeld =
    (!answersQuery || state.status === "loading") &&
    answeredWallRef.current.length > 0;
  const refreshing = loadingHeld || holdingAnswered;
  // A read that failed leaves the wall before it in view, dimmed: it answers
  // other filters than those now chosen (#3172).
  const unavailable = state.status === "unavailable";
  const shownEntries =
    refreshing || unavailable ? answeredWallRef.current : visibleEntries;

  const { linkedId, focusFailure } = useGalleryFocusLink({
    preload,
    state,
    answersQuery,
    setLinkedEntry,
    visibleEntries,
    wallKey: galleryFeedQueryKey(feedQuery),
    loadNextPage,
  });
  const localAuthors = searchingLoaded || !state.authors;
  const authors = localAuthors
    ? galleryAuthorsOf(visibleEntries)
    : state.authors!;
  const narrowedToAuthor = author !== null || ownerUserId !== null;
  const byline = galleryNarrowedByline({ author, ownerUserId }, authors);
  // Who the wall shows: one author, else a dataset as its contributor.
  const narrowedName = narrowedToAuthor
    ? (byline ?? "this contributor")
    : (datasetWall?.name ?? null);
  const offeredDatasets = useGalleryDatasets(
    source,
    isOwner,
    fetch,
    view === "gallery",
  );
  // On the community wall, each dataset counts the circuits it adds to the
  // filtered wall (#1697), as the authors beside it do.
  const wallSources = source === null ? state.sources : undefined;
  const datasets = wallSources
    ? offeredDatasets
        .map((dataset) => ({
          ...dataset,
          count: wallSources[dataset.key] ?? 0,
        }))
        .filter((dataset) => isOwner || dataset.count > 0)
    : offeredDatasets;
  const datasetShare = wallSources
    ? Object.values(wallSources).reduce((sum, count) => sum + count, 0)
    : null;
  // A remembered filter or an older link may carry the account's former
  // byline; once its contributors name it, the wall remembers the current one.
  useEffect(() => {
    if (ownerUserId && byline && byline !== author)
      updateFilters({ author: byline });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- updateFilters only merges a patch into the filter state; a new byline, not a new render, runs this
  }, [ownerUserId, author, byline]);
  const heldCountsRef = useRef<{
    unavailable: boolean;
    total: number | null;
    filtered: boolean;
    searched: boolean;
    search: { visible: number; settled: boolean } | null;
    authors: typeof authors;
    partial: boolean;
    datasets: typeof datasets;
    datasetShare: number | null;
    quickCounts: Partial<GalleryQuickFilterCounts>;
    simOffered: boolean;
    attentionKindCounts: Record<string, number>;
  } | null>(null);
  const knownTotalVerifiedRef = useRef(0);
  if (view !== "gallery") {
    heldCountsRef.current = null;
    knownTotalVerifiedRef.current = 0;
  } else if (state.filterCounts?.totalVerified !== undefined) {
    knownTotalVerifiedRef.current = state.filterCounts.totalVerified;
  }
  const localQuickCounts = searchingLoaded || !state.filterCounts;
  const loadedCount = (keep: (entry: GalleryFeedEntry) => boolean) =>
    visibleEntries.filter(keep).length;
  // Whether the wall holds datasets' circuits and subcomponents, so the
  // sidebar offers to choose them (#2758: its chips carry no counts). The
  // loaded circuits answer what the server has not: a text search, or a
  // Worker from before a count existed.
  const preservedTotalVerified =
    state.filterCounts?.totalVerified ??
    heldCountsRef.current?.quickCounts.totalVerified ??
    (knownTotalVerifiedRef.current > 0
      ? knownTotalVerifiedRef.current
      : undefined);
  const loadedQuickCounts: Partial<GalleryQuickFilterCounts> = {
    datasets: loadedCount((entry) => gallerySourceOfEntryId(entry.id) !== null),
    subcomponents: loadedCount((entry) => entry.parentEntryId !== undefined),
    ...(preservedTotalVerified !== undefined
      ? { totalVerified: preservedTotalVerified }
      : {}),
  };
  const quickCounts: Partial<GalleryQuickFilterCounts> = localQuickCounts
    ? loadedQuickCounts
    : { ...loadedQuickCounts, ...(state.filterCounts ?? {}) };
  // The reason menu counts the circuits each reason holds.
  const attentionKindCounts: Record<string, number> = localQuickCounts
    ? countAttentionKinds(visibleEntries)
    : (state.filterCounts?.attentionKinds ?? {});
  // While another combination loads, the counts beside the held wall stay
  // until its own arrive (#2160); the first load has none to hold.
  const liveCounts = {
    unavailable: state.status === "unavailable",
    total: state.total,
    filtered: galleryFiltersNarrowQuery(filters),
    searched: searchAnswered,
    search: searchingLoaded
      ? {
          visible: visibleEntries.length,
          settled: state.nextCursor === null && state.status === "ready",
        }
      : null,
    authors: datasetWall && !narrowedToAuthor ? [] : authors,
    partial: localAuthors && state.nextCursor !== null,
    datasets,
    datasetShare,
    quickCounts,
    // Counts include only runs visible to this reader.
    simOffered: state.filterCounts?.sim !== undefined,
    attentionKindCounts,
  };
  const countsSettled = state.status !== "loading";
  if (
    view === "gallery" &&
    countsSettled &&
    (!searchingLoaded || heldCountsRef.current === null)
  ) {
    heldCountsRef.current = liveCounts;
  }
  const counts = countsSettled ? liveCounts : heldCountsRef.current;
  const countsHeld = !countsSettled && counts !== null;
  // The question judges its room once the count beside it has its width.
  const discord = useGalleryDiscord(
    view === "gallery" ? discordInvite : null,
    countsSettled,
  );
  const totalVerified =
    state.filterCounts?.totalVerified ??
    counts?.quickCounts.totalVerified ??
    knownTotalVerifiedRef.current;
  const { tieringActive, activeTier } = resolveActiveGalleryTier(
    filters,
    state.effectiveTier,
    totalVerified,
  );
  const selectTier = (tier: ActiveGalleryTier) =>
    updateFilters({ tier, netlistable: false, withoutNetlist: false });
  const duplicates = new Map(
    duplicateReport?.groups.flatMap((group, index) =>
      group.map(
        (entry) =>
          [
            entry.id,
            {
              group: index + 1,
              count: group.length,
              revision: entry.previewRevision,
            },
          ] as const,
      ),
    ) ?? [],
  );

  return (
    <main
      className="gallery-shell"
      data-testid="gallery-feed"
      onClickCapture={(event) => {
        // Opening a circuit remembers it, so coming back finds it again.
        const entryId = galleryTileOpened(event.target);
        if (entryId)
          rememberGalleryReturn({
            wall: galleryFeedQueryKey(feedQuery),
            entryId,
            loaded: entries.length,
          });
      }}
    >
      <GalleryChrome
        showWhatsNew={view !== "shelf"}
        subtitle={view === "shelf" ? "My shelf" : undefined}
        visitStats={visitStats}
      />
      {/* The tabs show it; a screen reader's outline starts here. */}
      <h1 className="gallery-heading">
        {view === "shelf" ? "My shelf" : "Community gallery"}
      </h1>

      <div className="gallery-view-tabs">
        <div
          className="gallery-view-tablist"
          role="tablist"
          aria-label="Circuits"
        >
          {(
            [
              ["gallery", "Community gallery"],
              ["review", "Review"],
              ["shelf", "My shelf"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              className="gallery-view-tab"
              data-testid={`gallery-view-${id}`}
              aria-selected={view === id}
              onClick={() => {
                // Review is its own page, between the two walls.
                if (id === "review") {
                  window.location.assign("/review");
                  return;
                }
                if (id === "shelf") rememberWall("shelf");
                updateFilters({ view: id });
              }}
            >
              {label}
            </button>
          ))}
        </div>
        {discord}
        {view === "gallery" ? (
          <GalleryOrderMenu
            order={order}
            onChoose={chooseOrder}
            searching={Boolean(serverSearch)}
          />
        ) : null}
        {/* The shelf states its own count ("N of 20 saved"); this one
            describes the community wall and leaves with it. */}
        {view === "gallery" ? (
          <GalleryCountPanel
            total={counts?.total ?? null}
            busy={countsHeld}
            filtered={counts?.filtered ?? false}
            authors={counts?.authors ?? []}
            partial={counts?.partial ?? false}
            author={narrowedName}
            onSelectAuthor={selectContributor}
            onShowAllAuthors={() => selectAuthor(null)}
            datasets={counts?.datasets ?? []}
            datasetShare={counts?.datasetShare ?? null}
            currentDataset={source}
            onSelectDataset={selectDataset}
            hideDatasets={hideDatasets}
            onToggleDatasets={toggleDatasets}
            searched={counts?.searched ?? false}
            search={counts?.search ?? null}
          />
        ) : null}
      </div>
      {view === "shelf" ? <ShelfWall /> : null}

      {view === "gallery" ? (
        <div className="gallery-browser">
          <GalleryTagSidebar
            tags={
              <GalleryConceptTreeView
                counts={{
                  ...conceptCounts,
                  tags: tagOptions,
                  ...(tagGroupCounts["Custom & legacy"] !== undefined
                    ? { custom: tagGroupCounts["Custom & legacy"] }
                    : {}),
                }}
                countsLoading={tagCountsScope !== tagScope}
                selection={{
                  functions: selectedFunctions,
                  implementations: selectedImplementations,
                  attributes: selectedAttributes,
                  tags: selectedTags,
                }}
                onChange={updateFilters}
              />
            }
            search={searchQuery}
            onSearchChange={(search) => updateFilters({ search })}
            chosenFilters={
              <GalleryChosenFilters
                filters={filters}
                updateFilters={updateFilters}
              />
            }
            filterRows={
              <GalleryFilterRows
                filters={filters}
                showDatasets={
                  // Shown while the wall loads, so it never pops in later.
                  !hideDatasets &&
                  (state.status === "loading" ||
                    (counts?.quickCounts.datasets ?? 0) > 0 ||
                    aiFilter === "dataset")
                }
                showSubcomponents={
                  state.status === "loading" ||
                  (counts?.quickCounts.subcomponents ?? 0) > 0 ||
                  subcomponentsFilter !== null
                }
                origins={[
                  ...new Set([
                    ...tagOptions
                      .filter(({ count }) => count > 0)
                      .map(({ tag }) => tag),
                    ...selectedTags,
                  ]),
                ].flatMap((tag) => {
                  const mark = galleryOriginTagMark(tag);
                  return mark ? [{ tag, mark }] : [];
                })}
                showSim={
                  (counts?.simOffered === true &&
                    (!datasetWall || (counts.quickCounts.sim ?? 0) > 0)) ||
                  simOnly
                }
                // A dataset's circuits have its figures, not their author's.
                showWithoutReference={!datasetWall || withoutReferenceOnly}
                signedIn={signedIn}
                attentionKindCounts={counts?.attentionKindCounts ?? {}}
                updateFilters={updateFilters}
              />
            }
            adminTools={
              isOwner ? (
                <GalleryDuplicateCheck
                  onReport={setDuplicateReport}
                  onRecycled={(ids) => {
                    // The scan covers the whole library, while this feed may
                    // be filtered. Let the server recalculate its counts.
                    refreshWall(null);
                    if (ids[0]) announceGalleryChange({ entryId: ids[0] });
                  }}
                />
              ) : null
            }
          />
          <div className="gallery-main">
            {tieringActive ? (
              <GalleryTierBar
                activeTier={activeTier}
                filterCounts={counts?.quickCounts}
                onSelectTier={selectTier}
              />
            ) : null}
            {narrowedName !== null ? (
              <div className="gallery-filter" data-testid="gallery-filter">
                <span>Circuits by {narrowedName}</span>
                <button
                  type="button"
                  data-testid="gallery-filter-clear"
                  onClick={() => selectAuthor(null)}
                >
                  All authors
                </button>
              </div>
            ) : null}
            {datasetWall ? <GallerySourceNote source={datasetWall} /> : null}
            {notice ? (
              <GalleryActionNotice
                notice={notice}
                dismiss={() =>
                  setNotice((current) => (current === notice ? null : current))
                }
              />
            ) : null}
            {focusFailure ? (
              <p className="gallery-status" data-testid="gallery-focus-missing">
                {focusFailure}
              </p>
            ) : null}
            {unavailable ? (
              <p className="gallery-status" data-testid="gallery-unavailable">
                {state.failure ?? "Gallery is unavailable. Try again later."}{" "}
                <button type="button" onClick={() => refreshWall(null)}>
                  Retry
                </button>
              </p>
            ) : null}
            {state.status === "loading" && !refreshing ? (
              <p className="gallery-status" data-testid="gallery-loading">
                Loading gallery…
              </p>
            ) : (
              <section
                className={
                  refreshing || unavailable
                    ? "gallery-wall is-refreshing"
                    : "gallery-wall"
                }
                aria-busy={refreshing}
                inert={refreshing}
              >
                {searchingLoaded && state.status === "ready" && !refreshing ? (
                  <GallerySearchProgress
                    checked={entries.length}
                    total={state.total}
                    matches={visibleEntries.length}
                    settled={state.nextCursor === null}
                  />
                ) : null}
                <Masonry
                  aria-label="Published circuits"
                  items={[
                    ...shownEntries.map((entry) => ({
                      key: entry.id,
                      node: (
                        <GalleryWallTile
                          entry={entry}
                          linkedId={linkedId}
                          duplicates={duplicates}
                          datasetWall={datasetWall}
                          isOwner={isOwner}
                          viewerId={viewerId}
                          ownerBusy={ownerBusy}
                          pendingPresentation={
                            pendingPresentation.get(entry.id)?.flags
                          }
                          selectedTags={selectedTags}
                          searched={searchAnswered}
                          selectAuthor={selectAuthor}
                          toggleLike={toggleLike}
                          toggleTag={toggleTag}
                          chooseConcept={chooseConcept}
                          setRejecting={setRejecting}
                          setReviewing={setReviewing}
                          withdrawEntry={withdrawEntry}
                          setPresentation={setPresentation}
                          ownerHearts={ownerAccount}
                        />
                      ),
                    })),
                  ]}
                />
                {refreshing || unavailable ? null : (
                  <>
                    {entries.length === 0 ||
                    (Boolean(normalizedSearchQuery) &&
                      visibleEntries.length === 0) ? (
                      <GalleryWallEmptyStatus
                        state={state}
                        entries={entries}
                        visibleCount={visibleEntries.length}
                        answersQuery={answersQuery}
                        filters={filters}
                        feedQuery={feedQuery}
                        narrowedName={narrowedName}
                        signedIn={signedIn}
                        datasetName={datasetWall?.name ?? null}
                        updateFilters={updateFilters}
                        normalizedSearchQuery={normalizedSearchQuery}
                        searchAnswered={searchAnswered}
                        searchingLoaded={searchingLoaded}
                        activeTier={tieringActive ? activeTier : "all"}
                        filterCounts={
                          !searchingLoaded ? state.filterCounts : undefined
                        }
                      />
                    ) : null}
                    {shownEntries.length > 0 &&
                    state.status === "ready" &&
                    state.nextCursor === null &&
                    !searchingLoaded &&
                    tieringActive ? (
                      <GalleryTierExpand
                        activeTier={activeTier}
                        filterCounts={state.filterCounts}
                        onSelectTier={selectTier}
                      />
                    ) : null}
                  </>
                )}
              </section>
            )}
            {state.status === "ready" && state.failure ? (
              <p className="gallery-status" data-testid="gallery-more-failed">
                {state.failure}{" "}
                <button type="button" onClick={retryNextPage}>
                  Retry
                </button>
              </p>
            ) : null}
            <div
              ref={sentinelRef}
              className="gallery-sentinel"
              data-testid="gallery-sentinel"
              aria-hidden="true"
            />
          </div>
        </div>
      ) : null}
      <footer className="gallery-footnote" data-testid="gallery-footnote">
        <p>Open a copy to edit. Publish from the editor.</p>
        <p data-testid="gallery-usage-note">{SITE_USAGE_NOTE}</p>
        {filingNumber ? (
          <p className="gallery-filing-number">
            <a href="https://beian.miit.gov.cn/">{filingNumber}</a>
          </p>
        ) : null}
      </footer>
      {rejecting ? (
        <RejectEntryDialog
          entry={rejecting}
          busy={ownerBusy === rejecting.id}
          onSubmit={(reason, notify) => void rejectEntry(reason, notify)}
          onClose={() => setRejecting(null)}
        />
      ) : null}
      {reviewing ? (
        <GalleryReviewDialog
          entry={reviewing}
          reasons={GALLERY_ATTENTION_REASONS}
          onChange={(updated) => {
            setReviewing(updated);
            updateManagedEntry(updated);
            announceGalleryChange({ entryId: updated.id });
          }}
          onClose={() => setReviewing(null)}
        />
      ) : null}
    </main>
  );
}
