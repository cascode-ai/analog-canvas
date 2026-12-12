import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import "../styles/gallery-entry.css";
import "../styles/datasets-page.css";
import "../styles/review-page.css";
import "../styles/review-inspection.css";
import "./gallery-tag-groups.css";
import { galleryPreviewUrl, loadGalleryEntry } from "../gallery-client";
import { earlyGalleryFetch } from "../gallery-early-fetch";
import { dateLabel } from "../date-label";
import { galleryLikeRequest } from "../gallery-like-request";
import { gallerySourceByKey, gallerySourceOfEntryId } from "../gallery-sources";
import { isRequestFailure } from "../request-failure";
import { galleryTagGroup } from "../gallery-taxonomy";
import { verdictOf, type ComparisonVerdict } from "../dataset-comparisons";
import {
  authorFromSearch,
  entryIdOf,
  feedbackCounts,
  flagLabel,
  flagsFor,
  hasReference,
  matchesMine,
  matchesReviewSearch,
  mineFromSearch,
  MINE_FILTERS,
  referencesOnlyByDefault,
  referencesOnlyFromSearch,
  reviewAuthors,
  REVIEW_STORES,
  scopeFromSearch,
  mixIn,
  tagged,
  tagsFromSearch,
  type FeedbackCounts,
  type MineFilter,
  type ReviewAnchor,
  type ReviewCard,
  type ReviewMark,
  type ShownReview,
} from "../review-queue";
import { readSessionUser, type SessionUser } from "./account";
import { GalleryChrome } from "./gallery-chrome";
import { GalleryReviewTabs, ReviewModeSwitch } from "./review-tabs";
import { useCollapsedSidebar } from "./gallery-tag-sidebar";
import { ReviewWorkspace } from "./review-workspace";
import { ReviewNavigation } from "./review-navigation";
import {
  MarkablePicture,
  useInstanceBoxes,
  type PicturePin,
} from "./review-picture";
import {
  NetlistPair,
  useNetlistLocations,
  useNetlistText,
  type ReviewDeviceLocation,
  type RowFeedbackPin,
} from "./review-netlists";
import { AutoCheck } from "./review-auto-check";
import { ScopeSidebar } from "./review-sidebar";
import { ReviewReferenceDrop } from "./review-reference-drop";
import { followReviewDrawing } from "./review-drawing-refresh";
import { WorksList } from "./review-works-list";
import { REVIEW_AWAITING_CONFIRMATION, useFeedback } from "./review-feedback";
import {
  ReplyComposer,
  MessageByline,
  ReviewConversation,
  reviewMessageId,
} from "./review-conversation";
import {
  saveReviewDraft,
  readReviewDraft,
  submitReviewDraft,
  type ReviewSubmission,
} from "./review-draft";
import { useReviewReplyDraft } from "./review-reply-draft";
import type { LayoutCheckKind, LayoutFinding } from "../layout-check";

/** One store's queue as it loads; each loads on its own (#2871). */
type StoreState =
  | { status: "loading" }
  | { status: "signed-out" }
  | { status: "failed" }
  | { status: "ready"; cards: ReviewCard[] };
type LinkedReviewCard = ReviewCard & { ownerUserId: string | null };
type ReviewVersion = Pick<
  ReviewCard,
  "id" | "own" | "previewRevision" | "scope"
>;

async function readReviewStore(
  store: string,
  fetchLike: typeof fetch,
): Promise<StoreState> {
  try {
    const response = await fetchLike(`/api/gallery/review/${store}/queue`, {
      credentials: "same-origin",
      priority: "low",
    });
    if (response.status === 401) return { status: "signed-out" };
    if (!response.ok) return { status: "failed" };
    const { entries } = (await response.json()) as {
      entries: Omit<ReviewCard, "scope">[];
    };
    return {
      status: "ready",
      cards: entries.map((entry) => ({ ...entry, scope: store })),
    };
  } catch {
    return { status: "failed" };
  }
}

/** A drawing to open once its list holds it: a link's, or a list's last place. */
interface Focus {
  id: string;
  /** A link opens its drawing even if a filter hid it; a place gives way. */
  fromLink: boolean;
}

const scopeName = (scope: string) =>
  scope === "community"
    ? "Community"
    : (gallerySourceByKey(scope)?.name ?? scope);
const num = (value: number) => value.toLocaleString("en-US");
/** A version as people read it: the start of its revision. */
const short = (revision: string) => revision.slice(0, 7);
const plural = (count: number, one: string, many = `${one}s`) =>
  `${num(count)} ${count === 1 ? one : many}`;

/** A fold remembered across visits, as the sidebar's is. */
function useStoredFold(key: string): [boolean, (folded: boolean) => void] {
  const [folded, setFolded] = useState(() => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  const set = useCallback(
    (next: boolean) => {
      setFolded(next);
      try {
        localStorage.setItem(key, next ? "1" : "0");
      } catch {
        // It folds; only the memory of it is lost.
      }
    },
    [key],
  );
  return [folded, set];
}

/**
 * /review: pick a drawing by its source, its Gallery tags or its author,
 * then read it beside its reference and what people said about it, in
 * public. Browsing records nothing; a comment, an issue and a pass are each
 * sent by their own button (#2871). The drawing comes first: a linked one
 * opens before any list arrives, and each list arrives on its own.
 */
export function ReviewPage({
  visitStats,
  fetchLike = fetch,
}: {
  visitStats?: { pv: number; uv: number } | null;
  fetchLike?: typeof fetch;
}) {
  const [scope, setScope] = useState(() =>
    scopeFromSearch(window.location.search),
  );
  const [referenceFilters, setReferenceFilters] = useState<
    Record<string, boolean>
  >(() => ({ [scope]: referencesOnlyFromSearch(window.location.search) }));
  // One author's drawings, and a search over names, authors and ids.
  const [author, setAuthor] = useState(() =>
    authorFromSearch(window.location.search),
  );
  const [search, setSearch] = useState("");
  // The reader's own drawings: all, flagged, passed or without a reference.
  const [mine, setMine] = useState<MineFilter | null>(() =>
    mineFromSearch(window.location.search),
  );
  const referencesFor = useCallback(
    (source: string) =>
      referenceFilters[source] ?? (!mine && referencesOnlyByDefault(source)),
    [mine, referenceFilters],
  );
  const referencesOnly = referencesFor(scope);
  const setReferencesOnly = useCallback(
    (value: boolean) =>
      setReferenceFilters((current) =>
        current[scope] === value ? current : { ...current, [scope]: value },
      ),
    [scope],
  );
  // The Gallery's tags: a drawing with any of them stays in the list.
  const [tags, setTags] = useState(() =>
    tagsFromSearch(window.location.search),
  );
  const [focus, setFocus] = useState<Focus | null>(() => {
    const id = new URLSearchParams(window.location.search).get("id");
    return id ? { id, fromLink: true } : null;
  });
  // A linked drawing read on its own, to show before its list arrives.
  const linked = useRef(focus?.id ?? null);
  const [early, setEarly] = useState<LinkedReviewCard | null | undefined>(() =>
    linked.current ? undefined : null,
  );
  const [stores, setStores] = useState<Record<string, StoreState>>(() =>
    Object.fromEntries(
      REVIEW_STORES.map((store) => [store, { status: "loading" }]),
    ),
  );
  // Random's order, by id, as the lists arrive.
  const [mixed, setMixed] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const [message, setMessage] = useState("");
  const [sidebarCollapsed, toggleSidebar] = useCollapsedSidebar(
    "icm.review.sidebarCollapsed",
  );
  // Keep navigation mounted while the keyed drawing supplies its own actions.
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [sideFolded, setSideFolded] = useStoredFold(
    "icm.review.feedbackFolded",
  );
  // Anyone reads; a signed-in reader also writes.
  const [viewer, setViewer] = useState<SessionUser | null>(null);
  const signedIn = viewer !== null;
  const owner = viewer?.isOwner === true;
  const refreshViewer = useCallback(() => {
    // A rejected identity must lose access even if the next session read fails.
    setViewer(null);
    void readSessionUser(fetchLike, true).then((session) => {
      if (session.available) setViewer(session.user);
    });
  }, [fetchLike]);
  // The open drawing, for mixing a list that arrives into Random after it.
  const openId = useRef<string | null>(null);
  const cardRef = useRef<ReviewCard | undefined>(undefined);
  const linkedRevisionOnScreen = useRef<string | null>(null);
  const [unavailableLinkedRevision, setUnavailableLinkedRevision] = useState<
    string | null
  >(null);

  const replaceCard = useCallback(
    (id: string, change: (card: ReviewCard) => ReviewCard) => {
      setStores((current) =>
        Object.fromEntries(
          Object.entries(current).map(([store, state]) => [
            store,
            state.status === "ready"
              ? {
                  ...state,
                  cards: state.cards.map((each) =>
                    each.id === id ? change(each) : each,
                  ),
                }
              : state,
          ]),
        ),
      );
      setEarly((current) =>
        current?.id === id
          ? { ...change(current), ownerUserId: current.ownerUserId }
          : current,
      );
    },
    [],
  );

  // The queue owns the author's outcome, including counting blind reviews.
  const authorQueueReads = useRef(new Map<string, Promise<StoreState>>());
  const refreshAuthorOutcome = useCallback(
    (card: ReviewVersion, previewRevision = card.previewRevision) => {
      if (!card.own) return;
      const key = `${card.id}\n${previewRevision}`;
      const request = readReviewStore(card.scope, fetchLike);
      authorQueueReads.current.set(key, request);
      void request.then((store) => {
        if (authorQueueReads.current.get(key) !== request) return;
        authorQueueReads.current.delete(key);
        if (store.status !== "ready") return;
        const updated = store.cards.find(
          (each) =>
            each.id === card.id &&
            each.own &&
            each.previewRevision === previewRevision,
        );
        if (!updated) return;
        const { issues, comments, passes, outcome } = updated;
        const current = cardRef.current;
        if (
          current?.id === card.id &&
          current.previewRevision === previewRevision &&
          current.outcome !== outcome
        ) {
          setFocus({ id: card.id, fromLink: true });
        }
        replaceCard(card.id, (each) =>
          each.previewRevision === previewRevision
            ? { ...each, issues, comments, passes, outcome }
            : each,
        );
      });
    },
    [fetchLike, replaceCard],
  );

  const updateRevision = useCallback(
    (
      card: ReviewVersion,
      previewRevision: string,
      options: {
        fixedBy?: string[];
        expectedRevisions?: readonly string[];
      } = {},
    ) => {
      const { fixedBy, expectedRevisions } = options;
      const changed = card.previewRevision !== previewRevision;
      const current = cardRef.current;
      if (
        changed &&
        card.own &&
        current?.id === card.id &&
        current.previewRevision === card.previewRevision
      ) {
        // Keep the current drawing and its draft available while its
        // previous outcome leaves the filtered list.
        setFocus({ id: card.id, fromLink: true });
      }
      replaceCard(card.id, (each) => {
        // A newer publication can overtake a refusal or a confirming read.
        if (
          expectedRevisions &&
          !expectedRevisions.includes(each.previewRevision)
        )
          return each;
        const next = fixedBy ? { ...each, fixedBy } : each;
        return next.previewRevision === previewRevision
          ? next
          : {
              ...next,
              previewRevision,
              issues: 0,
              comments: 0,
              passes: 0,
              outcome: undefined,
            };
      });
      if (changed) refreshAuthorOutcome(card, previewRevision);
    },
    [refreshAuthorOutcome, replaceCard],
  );

  useEffect(() => {
    let cancelled = false;
    // Reading takes no account: the session only says who may write.
    void readSessionUser(fetchLike).then((session) => {
      if (!cancelled) setViewer(session.available ? session.user : null);
    });
    // The HTML can start these reads while this page is still downloading.
    const readOpening = earlyGalleryFetch(undefined, fetchLike);
    // A linked drawing first, from its own entry, before any list.
    const id = linked.current;
    if (id)
      void loadGalleryEntry(readOpening, id).then((entry) => {
        if (cancelled) return;
        if (isRequestFailure(entry) || !entry.previewRevision) {
          setEarly(null);
          return;
        }
        setEarly({
          id,
          scope: gallerySourceOfEntryId(id)?.key ?? "community",
          name: entry.name,
          author: entry.author,
          ownerUserId: entry.ownerUserId ?? null,
          previewRevision: entry.previewRevision,
          components: entry.componentCount ?? 0,
          reviews: 0,
          issues: 0,
          comments: 0,
          passes: 0,
          likes: entry.likes ?? 0,
          likedByViewer: entry.likedByViewer === true,
          mine: null,
          tags: entry.tags ?? [],
        });
      });
    // Each list on its own: one slow or failed list holds up no other.
    for (const store of REVIEW_STORES)
      void readReviewStore(store, readOpening).then((next) => {
        if (cancelled) return;
        setStores((current) => ({ ...current, [store]: next }));
        if (next.status === "ready")
          setMixed((current) =>
            mixIn(
              current,
              next.cards.map((each) => each.id),
              current.indexOf(openId.current ?? ""),
            ),
          );
      });
    return () => {
      cancelled = true;
    };
  }, [fetchLike]);

  const ready = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(stores).flatMap(([store, state]) =>
          state.status === "ready" ? [[store, state.cards] as const] : [],
        ),
      ) as Record<string, ReviewCard[]>,
    [stores],
  );
  // The sidebar filters the queues already loaded for each store.
  const byId = useMemo(
    () =>
      new Map(
        Object.values(ready)
          .flat()
          .map((each) => [each.id, each]),
      ),
    [ready],
  );
  // Independent requests can straddle a publication. Ask the entry again
  // only when the link and its list report different revisions.
  const earlyId = early?.id;
  const earlyRevision = early?.previewRevision;
  const listed = earlyId ? byId.get(earlyId) : undefined;
  const listedRevision = listed?.previewRevision;
  const listedScope = listed?.scope;
  const listedOwn = listed?.own === true;
  useEffect(() => {
    if (
      !earlyId ||
      !earlyRevision ||
      !listedRevision ||
      !listedScope ||
      listedRevision === earlyRevision
    )
      return;
    let cancelled = false;
    void loadGalleryEntry(fetchLike, earlyId).then((entry) => {
      if (cancelled || isRequestFailure(entry) || !entry.previewRevision)
        return;
      updateRevision(
        {
          id: earlyId,
          own: listedOwn,
          previewRevision: listedRevision,
          scope: listedScope,
        },
        entry.previewRevision,
        { expectedRevisions: [earlyRevision, listedRevision] },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [
    earlyId,
    earlyRevision,
    fetchLike,
    listedOwn,
    listedRevision,
    listedScope,
    updateRevision,
  ]);
  const byScope = useMemo<Record<string, ReviewCard[]>>(
    () => ({
      random: mixed.flatMap((id) => byId.get(id) ?? []),
      ...ready,
    }),
    [ready, byId, mixed],
  );
  // Whether the chosen list is still on its way, came, or could not.
  const listStatus = useMemo(() => {
    const states =
      scope === "random"
        ? Object.values(stores)
        : [stores[scope] ?? { status: "failed" as const }];
    if (states.some((state) => state.status === "loading")) return "loading";
    if (states.some((state) => state.status === "ready")) return "ready";
    return states.every((state) => state.status === "signed-out")
      ? "signed-out"
      : "failed";
  }, [stores, scope]);
  const all = useMemo(() => byScope[scope] ?? [], [byScope, scope]);
  // The author, one's own drawings, the tags and the search narrow every
  // list alike; the reference filter is each list's own: the one chosen
  // has it as set, any other as choosing it would set it.
  const narrowed = useCallback(
    (
      list: readonly ReviewCard[],
      references: boolean,
      own: MineFilter | null = mine,
      byAuthor = author,
    ) =>
      list.filter(
        (each) =>
          (!references || hasReference(each)) &&
          (!byAuthor || each.author === byAuthor) &&
          (!own || matchesMine(each, own)) &&
          tagged(each, tags) &&
          matchesReviewSearch(each, search),
      ),
    [author, search, mine, tags],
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
    for (const each of all) {
      if (
        (referencesOnly && !hasReference(each)) ||
        (author && each.author !== author) ||
        (mine && !matchesMine(each, mine)) ||
        !matchesReviewSearch(each, search)
      )
        continue;
      const own = new Set((each.tags ?? []).map((tag) => tag.toLowerCase()));
      for (const tag of own) byTag.set(tag, (byTag.get(tag) ?? 0) + 1);
      for (const group of new Set([...own].map(galleryTagGroup)))
        byGroup.set(group, (byGroup.get(group) ?? 0) + 1);
    }
    return {
      tags: [...byTag].map(([tag, count]) => ({ tag, count })),
      groups: Object.fromEntries(byGroup),
    };
  }, [all, referencesOnly, author, mine, search]);
  // The authors of this list as the other filters leave it.
  const authors = useMemo(
    () =>
      reviewAuthors(
        all.filter(
          (each) =>
            (!referencesOnly || hasReference(each)) &&
            tagged(each, tags) &&
            matchesReviewSearch(each, search),
        ),
      ),
    [all, referencesOnly, tags, search],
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
  // A drawing that leaves the list (given its reference, say) lets the next
  // one take its place, the last one included.
  useEffect(() => {
    if (cards.length > 0 && index >= cards.length) setIndex(cards.length - 1);
  }, [cards.length, index]);
  const focusedAt = focus
    ? cards.findIndex((each) => each.id === focus.id)
    : -1;
  const open =
    focusedAt >= 0 ? focusedAt : focus?.fromLink || !cards[index] ? -1 : index;
  const linkedCard = focus?.fromLink
    ? (byId.get(focus.id) ??
      (early?.id === focus.id
        ? { ...early, own: viewer?.id === early.ownerUserId }
        : undefined))
    : undefined;
  const selection = cards[open] ?? linkedCard;
  // Keep the linked preview while confirming a conflicting queue revision.
  // If its exact image failed, the list's revision can take over.
  const card =
    selection &&
    early &&
    selection.id === earlyId &&
    earlyRevision &&
    listedRevision &&
    listedRevision !== earlyRevision &&
    unavailableLinkedRevision !== earlyRevision &&
    linkedRevisionOnScreen.current === earlyRevision
      ? {
          ...selection,
          previewRevision: earlyRevision,
          issues: early.issues,
          comments: early.comments,
          passes: early.passes,
        }
      : selection;
  const visibleId = card?.id;
  const visibleRevision = card?.previewRevision;
  useLayoutEffect(() => {
    if (visibleId === linked.current && visibleRevision)
      linkedRevisionOnScreen.current = visibleRevision;
  }, [visibleId, visibleRevision]);
  const linkLoading =
    focus?.fromLink &&
    ((early === undefined && focus.id === linked.current) ||
      stores[gallerySourceOfEntryId(focus.id)?.key ?? "community"]?.status ===
        "loading");
  const inspectingLink = focus?.fromLink && open < 0;
  const outsideList =
    inspectingLink &&
    (byId.has(focus.id) ||
      !linkLoading ||
      (card && scope !== "random" && card.scope !== scope));
  openId.current = card?.id ?? null;
  useEffect(() => {
    if (!focus) return;
    if (focusedAt >= 0) {
      setIndex(focusedAt);
      setFocus(null);
    } else if (!focus.fromLink && listStatus !== "loading") {
      setFocus(null);
    }
  }, [focus, focusedAt, listStatus]);

  const openCard = focus?.fromLink ? focus.id : card?.id;
  useEffect(() => {
    const url = new URL(window.location.href);
    const params = url.searchParams;
    if (params.get("id") !== openCard) params.delete("message");
    for (const key of ["scope", "refs", "author", "mine", "tags", "id"])
      params.delete(key);
    params.set("scope", scope);
    if (referencesOnly !== referencesOnlyByDefault(scope))
      params.set("refs", referencesOnly ? "1" : "0");
    if (author) params.set("author", author);
    if (mine) params.set("mine", mine);
    if (tags.length) params.set("tags", tags.join(","));
    if (openCard) params.set("id", openCard);
    window.history.replaceState(window.history.state, "", url);
  }, [scope, referencesOnly, author, mine, tags, openCard]);

  // A filter change keeps the drawing while it still matches, or while
  // the reader is opening it directly.
  const keepOpen = useCallback(() => {
    if (focus?.fromLink) return;
    setIndex(0);
    setFocus(visibleId ? { id: visibleId, fromLink: false } : null);
  }, [visibleId, focus]);
  // Another drawing of this list, at random.
  const jumpRandom = useCallback(() => {
    if (open < 0 || cards.length < 2) return;
    const at = Math.floor(Math.random() * (cards.length - 1));
    setFocus(null);
    setIndex(at >= open ? at + 1 : at);
  }, [cards.length, open]);

  const places = useRef(new Map<string, { id?: string; scrollTop?: number }>());
  const rememberScroll = useCallback(
    (scrollTop: number) => {
      places.current.set(scope, { ...places.current.get(scope), scrollTop });
    },
    [scope],
  );
  const selectedId = cards[open >= 0 ? open : index]?.id;
  const choose = useCallback(
    (next: string) => {
      if (selectedId)
        places.current.set(scope, {
          ...places.current.get(scope),
          id: selectedId,
        });
      // Random again shuffles anew, as the Gallery's Random does.
      if (next === "random" && scope === "random") {
        places.current.delete(next);
        setMixed((current) => mixIn([], current, -1));
      }
      setScope(next);
      setIndex(0);
      const id = places.current.get(next)?.id;
      setFocus(id ? { id, fromLink: false } : null);
    },
    [selectedId, scope],
  );

  // Back from the editor (Open puts it in a tab), or on its publication from
  // a window beside: a drawing changed there shows its new version here, and
  // what was said about the old one moves under Version history (#2304).
  cardRef.current = card;
  const cardId = card?.id;
  useEffect(() => {
    if (!cardId) return;
    return followReviewDrawing(
      cardId,
      () => cardRef.current?.previewRevision ?? "",
      (change) => {
        const current = cardRef.current;
        if (!current || current.id !== cardId) return;
        updateRevision(current, change.previewRevision, change);
        if (change.previewRevision !== current.previewRevision)
          setMessage(
            "This drawing has a new version. What was said before is under Version history.",
          );
      },
      fetchLike,
    );
  }, [cardId, fetchLike, updateRevision]);
  useEffect(() => setMessage(""), [card?.id]);

  const go = useCallback(
    (next: number) => {
      if (open < 0) return;
      setFocus(null);
      setIndex(Math.max(0, Math.min(cards.length - 1, next)));
    },
    [cards.length, open],
  );

  // A like is the reader's own mark, apart from any feedback. The Owner's
  // accounts add a heart each press, and ⌥-click takes one back.
  const toggleLike = useCallback(
    async (take = false) => {
      if (!card) return;
      if (!signedIn) {
        setMessage("Sign in (top right) to like a circuit.");
        return;
      }
      const response = await galleryLikeRequest(card.id, take, fetchLike).catch(
        () => null,
      );
      if (!response?.ok) {
        setMessage("The like could not be saved.");
        return;
      }
      const { likedByViewer, likes } = (await response.json()) as {
        likedByViewer: boolean;
        likes: number;
      };
      replaceCard(card.id, (each) => ({ ...each, likedByViewer, likes }));
    },
    [card, signedIn, fetchLike, replaceCard],
  );

  // ← → step and R jumps: they only browse. L likes. Nothing here judges.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("textarea, input, select")) {
        // Esc leaves the feedback box, so the keys browse again.
        if (event.key === "Escape" && target.closest(".review-note"))
          (target as HTMLElement).blur();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "ArrowRight") go(open + 1);
      else if (event.key === "ArrowLeft") go(open - 1);
      else if (event.key.toLowerCase() === "r") jumpRandom();
      else if (event.key.toLowerCase() === "l") void toggleLike();
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, open, jumpRandom, toggleLike]);

  const storesShown = useMemo(() => {
    const shown: Record<string, "loading" | "failed"> = {};
    for (const [store, state] of Object.entries(stores))
      if (state.status !== "ready")
        shown[store] = state.status === "loading" ? "loading" : "failed";
    return shown;
  }, [stores]);
  const emptyText = search.trim()
    ? `No drawing here matches “${search.trim()}”.`
    : mine
      ? {
          all: "You have no drawing here.",
          flagged:
            "None of your drawings here has open issues on its current version.",
          passed: "None of your drawings here has passed yet.",
          "no-reference": "Every drawing of yours here has a reference figure.",
        }[mine]
      : tags.length
        ? "No drawing here has these tags."
        : author
          ? `No drawing by ${author} here.`
          : referencesOnly
            ? "No drawing here has a reference figure yet."
            : "Nothing to review here yet.";

  return (
    <main
      className="gallery-shell datasets-shell review-page"
      data-testid="review-page"
    >
      <GalleryChrome subtitle="Review" visitStats={visitStats} />
      <GalleryReviewTabs>
        <ReviewModeSwitch mode="review" scope={scope} />
      </GalleryReviewTabs>
      {/* The Gallery's own frame: its sidebar at the left, the work beside. */}
      <div className="gallery-browser">
        <ScopeSidebar
          scope={scope}
          listName={scope === "random" ? "Random" : scopeName(scope)}
          listCount={
            listStatus === "loading"
              ? cards.length
                ? `${num(cards.length)} so far…`
                : "Loading…"
              : listStatus === "failed" && !cards.length
                ? "Did not load"
                : `${num(cards.length)} drawing${cards.length === 1 ? "" : "s"}`
          }
          shown={
            listStatus === "loading" && !cards.length ? null : cards.length
          }
          choose={choose}
          counts={counts}
          stores={storesShown}
          tags={tagCounts.tags}
          tagGroupCounts={tagCounts.groups}
          tagsLoading={listStatus === "loading" && all.length === 0}
          selectedTags={tags}
          onTags={(next) => {
            setTags(next.map((tag) => tag.toLowerCase()));
            keepOpen();
          }}
          referencesOnly={referencesOnly}
          hiddenCommunityWorks={hiddenCommunityWorks}
          referencesDefault={mine ? false : referencesOnlyByDefault(scope)}
          references={all.length ? narrowed(all, true).length : null}
          onReferencesOnly={() => {
            // Only those with a figure leaves none of those without one.
            if (!referencesOnly && mine === "no-reference") setMine("all");
            setReferencesOnly(!referencesOnly);
            keepOpen();
          }}
          search={search}
          onSearch={(text) => {
            setSearch(text);
            keepOpen();
          }}
          onSearchEnter={(text) => {
            const id = entryIdOf(text);
            if (!id || !byId.has(id)) return;
            if (!cards.some((each) => each.id === id)) setSearch("");
            setFocus({ id, fromLink: true });
          }}
          authors={authors}
          author={author}
          onAuthor={(next) => {
            setAuthor(next);
            if (next) setMine(null);
            keepOpen();
          }}
          mine={mine}
          mineCounts={mineCounts}
          onMine={(next) => {
            // One's own drawings, each whatever its figure: choosing them
            // leaves another author and the reference filter.
            setMine(next);
            if (next) {
              setAuthor(null);
              setReferencesOnly(false);
            }
            keepOpen();
          }}
          collapsed={sidebarCollapsed}
          onToggle={toggleSidebar}
        >
          <WorksList
            key={scope}
            cards={cards}
            open={open}
            initialScrollTop={places.current.get(scope)?.scrollTop}
            onScrollTop={rememberScroll}
            onOpen={(at) => {
              setFocus(null);
              setIndex(at);
            }}
          />
        </ScopeSidebar>
        <div className="gallery-main">
          <div className="page-body review-body">
            <div className="review-work-area">
              {inspectingLink && (card || !linkLoading) ? (
                <div className="review-linked-context">
                  {card && outsideList ? (
                    <span>This drawing is outside the current list.</span>
                  ) : null}
                  <button
                    type="button"
                    className="review-back-to-list"
                    onClick={() => setFocus(null)}
                  >
                    Back to browsing
                  </button>
                </div>
              ) : null}
              {!card ? (
                <p className="gallery-status" data-testid="review-status">
                  {focus?.fromLink
                    ? linkLoading
                      ? "Loading the drawing…"
                      : "This linked drawing could not be loaded."
                    : listStatus === "loading"
                      ? "Loading the drawing…"
                      : listStatus === "signed-out"
                        ? "Sign in (top right) to review."
                        : listStatus === "failed"
                          ? `${scope === "random" ? "The drawings" : scopeName(scope)} could not be loaded. Reload to try again; the other lists still work.`
                          : emptyText}
                </p>
              ) : (
                <>
                  {message ? (
                    <p className="review-message review-page-message">
                      {message}
                    </p>
                  ) : null}
                  <div
                    className="review-toolbar"
                    role="group"
                    aria-label="Drawing controls"
                    ref={setToolbar}
                  >
                    <ReviewNavigation
                      card={card}
                      source={scopeName(card.scope)}
                      open={open}
                      total={cards.length}
                      go={go}
                      owner={owner}
                      toggleLike={toggleLike}
                    />
                  </div>
                  <ReviewItem
                    toolbar={toolbar}
                    key={card.id}
                    card={card}
                    referenceKnown={byId.has(card.id)}
                    fetchLike={fetchLike}
                    owner={owner}
                    viewerId={viewer?.id}
                    onAccountChanged={refreshViewer}
                    onPreviewUnavailable={() => {
                      if (card.id === linked.current)
                        setUnavailableLinkedRevision(card.previewRevision);
                    }}
                    onReference={(revision) =>
                      replaceCard(card.id, (each) => ({
                        ...each,
                        reference: { revision },
                      }))
                    }
                    onVersion={(previewRevision) => {
                      const expectedRevisions = [card.previewRevision];
                      const listed = byId.get(card.id);
                      if (listed)
                        expectedRevisions.push(listed.previewRevision);
                      updateRevision(card, previewRevision, {
                        expectedRevisions,
                      });
                    }}
                    onIssueResolved={() => refreshAuthorOutcome(card)}
                    onCounts={(tally) => {
                      if (
                        card.issues !== tally.issues ||
                        card.comments !== tally.comments ||
                        card.passes !== tally.passes
                      )
                        replaceCard(card.id, (each) =>
                          each.previewRevision === card.previewRevision
                            ? { ...each, ...tally }
                            : each,
                        );
                    }}
                    sideFolded={sideFolded}
                    onSideFold={setSideFolded}
                  />
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}

type Side = ReviewMark["side"];
/** Where a piece of feedback points: a device of a drawing, or a box. */
type Anchor = ReviewAnchor;
type Feedback = ShownReview;
type Said = Feedback & { kind: "comment" | "issue" };
const isSaid = (item: Feedback): item is Said => item.kind !== "pass";
type Device = Extract<Anchor, { kind: "device" }>;
/**
 * One drawing: its pictures over its netlists, and beside them the feedback
 * on this version. Each local comment or issue is numbered on the drawing
 * (or on its device's netlist line); choosing a number reads it, choosing it
 * in the list shows where it points. A new one points at a box drawn on
 * either picture, an explicitly attached device or the whole drawing.
 */
function ReviewItem({
  toolbar,
  card,
  referenceKnown,
  fetchLike,
  owner,
  viewerId,
  onAccountChanged,
  onPreviewUnavailable,
  onReference,
  onVersion,
  onIssueResolved,
  onCounts,
  sideFolded,
  onSideFold,
}: {
  card: ReviewCard;
  toolbar: HTMLDivElement | null;
  referenceKnown: boolean;
  fetchLike: typeof fetch;
  owner: boolean;
  viewerId: string | undefined;
  onAccountChanged: () => void;
  onPreviewUnavailable: () => void;
  /** A reference image just given to the drawing, by its revision. */
  onReference: (revision: string) => void;
  /** The drawing's newer version, as a refused post named it. */
  onVersion: (revision: string) => void;
  onIssueResolved: () => void;
  /** What was said about the current version, for the list of drawings. */
  onCounts: (tally: FeedbackCounts) => void;
  sideFolded: boolean;
  onSideFold: (folded: boolean) => void;
}) {
  const comparison = card.comparison;
  const store = card.scope;
  const version = card.previewRevision;
  const signedIn = viewerId !== undefined;
  const draftKey = viewerId
    ? `canvas-review-draft:${viewerId}:${card.id}`
    : null;
  const passKey = viewerId
    ? "canvas-review-pass:" + viewerId + ":" + card.id
    : null;
  const {
    items: records,
    fixes,
    readStatus: feedbackStatus,
    retry: retryFeedback,
    send,
    refresh,
    sendReply,
    rememberReply,
    retag,
    resolve: resolveFeedback,
  } = useFeedback(card.id, version, fetchLike, viewerId, onAccountChanged);
  const items = useMemo(
    () =>
      records
        .filter((item) => item.entryId === card.id && (signedIn || item.public))
        .map((item) =>
          item.replies
            ? {
                ...item,
                replies: item.replies.filter(
                  (reply) =>
                    reply.entryId === card.id && reply.reviewId === item.id,
                ),
              }
            : item,
        ),
    [records, card.id, signedIn],
  );
  const resolve = async (id: string) => {
    const ok = await resolveFeedback(id);
    if (ok) onIssueResolved();
    return ok;
  };
  const { netlist: theirs, retry: retrySource } = useNetlistText(
    comparison
      ? `/api/gallery/sources/${store}/comparisons/${encodeURIComponent(card.id)}`
      : null,
    (payload) => payload.sourceNetlist,
    "The dataset gives no netlist.",
    fetchLike,
  );
  const { netlist: ours, retry: retryCanvas } = useNetlistText(
    `/api/gallery/${encodeURIComponent(card.id)}?netlist=spice&v=${encodeURIComponent(version)}&exact=1`,
    (payload) => payload.netlist?.text,
    "This drawing exports no netlist.",
    fetchLike,
    version,
  );
  const original = comparison
    ? {
        src: `/api/gallery/sources/${store}/comparisons/${encodeURIComponent(card.id)}/figure?v=${encodeURIComponent(comparison.figureRevision)}&exact=1`,
        alt: "Original figure",
        revision: comparison.figureRevision,
      }
    : card.reference
      ? {
          src: `/api/gallery/${encodeURIComponent(card.id)}/reference?v=${encodeURIComponent(card.reference.revision)}&exact=1`,
          alt: "Reference image",
          revision: card.reference.revision,
        }
      : null;
  const [failedOriginal, setFailedOriginal] = useState<string | null>(null);
  const originalShown = original?.src === failedOriginal ? null : original;
  const preview = galleryPreviewUrl(card.id, version);
  const redraw = {
    src: preview.includes("?")
      ? preview + "&exact=1"
      : preview + "?v=" + encodeURIComponent(version) + "&exact=1",
    alt: "The drawing under review",
    revision: version,
  };
  const { boxes, view } = useInstanceBoxes(redraw.src, fetchLike);
  // What the layout checks find in our drawing; the checks load with it.
  const [layout, setLayout] = useState<{
    project: string;
    findings: LayoutFinding[];
  } | null>(null);
  const findings =
    layout?.project === ours.project ? (layout?.findings ?? null) : null;
  useEffect(() => {
    const project = ours.project;
    if (!project) return;
    let cancelled = false;
    void import("../layout-check").then(({ checkLayoutText }) => {
      if (!cancelled)
        setLayout({ project, findings: checkLayoutText(project) });
    });
    return () => {
      cancelled = true;
    };
  }, [ours.project]);
  const [hintKind, setHintKind] = useState<LayoutCheckKind | null>(null);
  const hints =
    view && findings && hintKind
      ? findings
          .filter((finding) => finding.kind === hintKind)
          .map(({ box }) => ({
            x: (box.x - view.x) / view.w,
            y: (box.y - view.y) / view.h,
            w: box.w / view.w,
            h: box.h / view.h,
          }))
      : [];

  // The feedback the reader reads; the device they look at; where a new
  // feedback points (a device, or a box), what it says, and on which version.
  const [selected, setSelected] = useState<string | null>(null);
  const replyDrafts = useReviewReplyDraft(
    card.id,
    viewerId ?? null,
    sendReply,
    rememberReply,
  );

  const [destination] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("id") === card.id ? params.get("message") : null;
  });
  const sharedThread = destination
    ? items.find(
        (item) =>
          item.public &&
          isSaid(item) &&
          (item.id === destination ||
            item.replies?.some((reply) => reply.id === destination)),
      )
    : undefined;
  const replyDraft = replyDrafts.draft;
  const draftReviewId = replyDraft?.reviewId;
  const replyThread = items.find(
    (item) => item.id === draftReviewId && isSaid(item),
  );
  useEffect(() => {
    if (draftReviewId && !destination) setSelected(draftReviewId);
  }, [draftReviewId, destination]);
  const [look, setLook] = useState<{
    version: string;
    location: ReviewDeviceLocation;
  } | null>(null);
  const [picked, setPicked] = useState<Device | null>(null);
  const [draft, setDraft] = useState<Extract<Anchor, { kind: "box" }> | null>(
    null,
  );
  const [restoredKey, setRestoredKey] = useState<string | null>(null);
  const [issueMode, setIssueMode] = useState(false);
  const mode = issueMode && !card.own ? "issue" : "comment";
  const [text, setText] = useState("");
  const [wroteOn, setWroteOn] = useState<string | null>(null);
  const [anchorOn, setAnchorOn] = useState<string | null>(null);
  const [checkedVersion, setCheckedVersion] = useState<string | null>(null);
  const sendingRef = useRef(false);
  const [sending, setSending] = useState<Feedback["kind"] | null>(null);
  const [pending, setPending] = useState<ReviewSubmission | null>(null);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(
    null,
  );
  const [passConfirmationRevision, setPassConfirmationRevision] = useState<
    string | null
  >(null);
  // One's own issue whose tags are open.
  const [tagging, setTagging] = useState<string | null>(null);
  const note = useRef<HTMLTextAreaElement>(null);
  const restoreInput = useRef<HTMLTextAreaElement | null>(null);
  const rows = useRef(new Map<string, HTMLLIElement>());
  const clearDraft = useCallback(() => {
    setIssueMode(false);
    setText("");
    setDraft(null);
    setPicked(null);
    setLook(null);
    setWroteOn(null);
    setAnchorOn(null);
    setCheckedVersion(null);
  }, []);
  useLayoutEffect(() => {
    setRestoredKey(draftKey);
    setStatus(null);
    setPassConfirmationRevision(null);
    setCheckedVersion(null);
    const saved = draftKey ? readReviewDraft(draftKey) : null;
    const pass = passKey ? readReviewDraft(passKey) : null;
    const awaiting = saved?.pending ? saved : pass?.pending ? pass : null;
    setPending(awaiting?.body ?? null);
    if (awaiting)
      setStatus({ text: REVIEW_AWAITING_CONFIRMATION, error: true });
    if (!saved) {
      clearDraft();
      return;
    }
    const { body } = saved;

    setIssueMode(body.kind === "issue");
    setText(body.note);
    setWroteOn(saved.wroteOn);
    setAnchorOn(body.anchor ? (saved.anchorOn ?? saved.wroteOn) : null);
    setDraft(body.anchor?.kind === "box" ? body.anchor : null);
    setPicked(body.anchor?.kind === "device" ? body.anchor : null);
  }, [draftKey, passKey, clearDraft]);
  const holding = text.trim() !== "" || draft !== null;
  const draftLocked = sending !== null || pending !== null;
  const draftIsOlder =
    !!wroteOn && wroteOn !== version && (holding || !!picked);
  const needsVersionCheck = draftIsOlder && checkedVersion !== version;

  const current = useMemo(
    () => items.filter((item) => item.revision === version),
    [items, version],
  );
  const said = useMemo(() => current.filter(isSaid), [current]);
  const passes = useMemo(
    () => current.filter((item) => item.kind === "pass"),
    [current],
  );
  // Old versions' feedback, passes too, stays readable by version, never
  // drawn on this one.
  const earlier = useMemo(() => {
    const byVersion = new Map<string, Feedback[]>();
    // A version someone fixed is listed though nothing was said about it.
    for (const fix of fixes)
      if (fix.fromRevision !== version) byVersion.set(fix.fromRevision, []);
    for (const item of items)
      if (item.revision !== version)
        byVersion.set(item.revision, [
          ...(byVersion.get(item.revision) ?? []),
          item,
        ]);
    return [...byVersion]
      .map(([revision, list]) => ({
        revision,
        said: list.filter(isSaid),
        passes: list.filter((item) => item.kind === "pass"),
        last: [
          ...list.map((item) => item.at),
          ...fixes
            .filter((fix) => fix.fromRevision === revision)
            .map((fix) => fix.at),
        ].reduce((at, each) => (each > at ? each : at), ""),
      }))
      .sort((left, right) => right.last.localeCompare(left.last));
  }, [items, fixes, version]);
  const earlierDetails = useRef<HTMLDetailsElement>(null);
  const earlierSelected = earlier.some((group) =>
    group.said.some((item) => item.id === selected),
  );
  useEffect(() => {
    if (earlierSelected && earlierDetails.current)
      earlierDetails.current.open = true;
  }, [earlierSelected]);
  const detailCounts = useMemo(
    () => feedbackCounts(items, version),
    [items, version],
  );
  const tally = feedbackStatus === "ready" ? detailCounts : card;
  useEffect(() => {
    if (feedbackStatus === "ready") onCounts(detailCounts);
    // The list follows the counts, whoever passes the callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailCounts, feedbackStatus]);
  const chosen = said.find((item) => item.id === selected) ?? null;
  const netlists = useNetlistLocations(comparison ? theirs : null, ours);
  const deviceLocation = useCallback(
    (at: Anchor | null): ReviewDeviceLocation | null => {
      if (at?.kind !== "device") return null;
      if (at.side === "redraw") return { instanceId: at.instanceId };
      const row = netlists.sourceRow(at.instanceId);
      return row ? { side: "source", line: row.line } : null;
    },
    [netlists],
  );
  const location = useMemo(() => {
    if (selected) return deviceLocation(chosen?.anchor ?? null);
    return look?.version === version ? look.location : null;
  }, [chosen, deviceLocation, look, selected, version]);
  const selection = useMemo(
    () => (location ? netlists.locate(location) : null),
    [location, netlists],
  );
  const lightId = selection?.instanceId;
  const highlight = lightId ? (boxes.get(lightId) ?? null) : null;
  const inspect = (next: ReviewDeviceLocation | null) => {
    setSelected(null);
    setLook(next ? { version, location: next } : null);
  };

  // Esc lets go of what is looked at, never of what a feedback says.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        (event.target instanceof Element &&
          event.target.closest("textarea, input, select"))
      )
        return;
      setSelected(null);
      setLook(null);
      setPassConfirmationRevision(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const otherName = comparison ? "Original" : "Reference";
  const onCurrentImage = (mark: Extract<Anchor, { kind: "box" }>) =>
    mark.side === "redraw" ||
    (originalShown !== null && mark.imageRevision === originalShown.revision);
  const where = (anchor: Anchor | null) => {
    if (!anchor) return "Whole drawing";
    if (anchor.kind === "device") return anchor.name;
    if (anchor.side === "redraw") return "Box on the redraw";
    const place = "Box on the " + otherName.toLowerCase();
    if (onCurrentImage(anchor)) return place;
    return anchor.imageRevision
      ? place + " · image " + short(anchor.imageRevision) + " unavailable"
      : place + " · image revision unavailable";
  };
  const anchor: Anchor | null = draft ?? picked;
  const target = location && !selected ? netlists.attachment(location) : null;
  useLayoutEffect(() => {
    if (!draftKey || draftKey !== restoredKey || draftLocked) return;
    saveReviewDraft(
      draftKey,
      text || anchor || issueMode
        ? {
            body: {
              kind: issueMode ? "issue" : "comment",
              revision: version,
              note: text,
              anchor,
            },
            wroteOn: wroteOn ?? version,
            anchorOn,
            pending: false,
          }
        : null,
    );
  }, [
    draftKey,
    restoredKey,
    draftLocked,
    text,
    issueMode,
    version,
    wroteOn,
    anchorOn,
    anchor,
  ]);
  const elsewhere =
    signedIn &&
    !draftLocked &&
    !replyDraft &&
    target &&
    (anchorOn !== version ||
      target.side !== picked?.side ||
      target.instanceId !== picked.instanceId)
      ? target
      : null;
  const placeDraft = (next: Anchor) => {
    setPicked(next.kind === "device" ? next : null);
    setDraft(next.kind === "box" ? next : null);
    setAnchorOn(version);
    setWroteOn((was) => (text.trim() ? (was ?? version) : version));
    if (sideFolded) {
      restoreInput.current = note.current;
      onSideFold(false);
    } else note.current?.focus({ preventScroll: true });
  };
  // The server's device label limit applies to both fields (gallery-store-reviews).
  const attach =
    elsewhere &&
    [elsewhere.instanceId, elsewhere.name].some(
      (value) => !value || value.length > 128 || /\p{Cc}/u.test(value),
    ) ? (
      <span role="status">
        This device name cannot be attached. Use Box instead.
      </span>
    ) : elsewhere ? (
      <button
        type="button"
        className="review-anchor-move"
        data-testid="review-anchor-move"
        onClick={() => placeDraft(elsewhere)}
      >
        {anchor
          ? "Point at " + elsewhere.name + " instead"
          : "Comment at " + elsewhere.name}
      </button>
    ) : null;
  const anchorBox =
    signedIn && !replyDraft && anchorOn === version && picked?.side === "redraw"
      ? boxes.get(picked.instanceId)
      : undefined;

  const pinsOn = (side: Side): PicturePin[] => [
    ...said.flatMap((item): PicturePin[] => {
      const at = item.anchor;
      const box = !at
        ? undefined
        : at.kind === "box"
          ? at.side === side && onCurrentImage(at)
            ? at
            : undefined
          : side === "redraw" && at.side === side
            ? boxes.get(at.instanceId)
            : undefined;
      return box && item.number !== null
        ? [
            {
              key: item.id,
              box: { x: box.x, y: box.y, w: box.w, h: box.h },
              label: item.number,
              tone: item.kind,
              selected: item.id === selected,
            },
          ]
        : [];
    }),
    ...(!replyDraft &&
    anchorOn === version &&
    draft?.side === side &&
    onCurrentImage(draft)
      ? [{ key: "draft", box: draft, label: null, tone: "draft" as const }]
      : []),
    ...(side === "redraw" && anchorBox
      ? [
          {
            key: "draft-device",
            box: anchorBox,
            label: null,
            tone: "draft" as const,
          },
        ]
      : []),
  ];
  const rowPins = {
    source: new Map<number, RowFeedbackPin[]>(),
    canvas: new Map<number, RowFeedbackPin[]>(),
  };
  for (const item of said) {
    const target = deviceLocation(item.anchor);
    if (!target || item.number === null) continue;
    const row =
      "side" in target
        ? netlists.rows.source.get(target.line)
        : netlists.locate(target).canvas;
    if (!row) continue;
    const pinsByLine = rowPins["side" in target ? "source" : "canvas"];
    const pins = pinsByLine.get(row.line) ?? [];
    pins.push({
      id: item.id,
      label: item.number,
      tone: item.kind,
      on: item.id === selected,
    });
    pinsByLine.set(row.line, pins);
  }

  const stale = (original: string, newer: string) =>
    `this drawing changed to version ${short(newer)} after you opened version ${short(original)}.`;
  const canPost = (kind: "comment" | "issue") =>
    sending === null &&
    (pending ? pending.kind === kind : !!text.trim() && !needsVersionCheck);
  const submitFeedback = async (body: ReviewSubmission) => {
    if (!draftKey || !passKey || sendingRef.current) return null;
    // Older tabs saved a pending pass in the shared slot. Retry it in place.
    const key =
      body.kind === "pass" && readReviewDraft(draftKey)?.body.kind !== "pass"
        ? passKey
        : draftKey;
    if (pending) {
      const saved = readReviewDraft(key);
      // A request may have completed while the reviewer was on another drawing.
      if (!saved?.pending) {
        setPending(null);
        setStatus(null);
        if (!saved && body.kind !== "pass") clearDraft();
        refresh();
        return null;
      }
    }
    sendingRef.current = true;
    setSending(body.kind);
    setStatus(null);
    try {
      const result = await submitReviewDraft(
        key,
        {
          body,
          wroteOn: wroteOn ?? body.revision,
          anchorOn: body.anchor ? anchorOn : null,
        },
        send,
      );
      setPending("pending" in result && result.pending ? body : null);
      if ("item" in result) refresh();
      return result;
    } finally {
      sendingRef.current = false;
      setSending(null);
    }
  };
  const post = async (kind: "comment" | "issue") => {
    if (!canPost(kind)) return;
    const body = pending ?? {
      kind,
      revision: version,
      note: text.trim(),
      anchor,
    };
    const result = await submitFeedback(body);
    if (!result) return;
    // A refusal keeps the words and where they point, to send again.
    if (!("item" in result)) {
      if (result.revision) onVersion(result.revision);
      setStatus({
        // Which versions, the composer says beside the words it kept.
        text: result.revision
          ? "The drawing changed. Check the draft on the new version before sending again."
          : result.error,
        error: true,
      });
      return;
    }
    const item = result.item;
    clearDraft();
    setSelected(item.id);
    if (pending || feedbackStatus !== "ready")
      setStatus({
        text: `${kind === "issue" ? "Issue" : "Comment"} posted on version ${short(item.revision)}.`,
        error: false,
      });
  };
  const retryingPass = pending?.kind === "pass";
  const pass = async () => {
    if (pending ? !retryingPass : passConfirmationRevision !== version) return;
    const body = pending ?? {
      kind: "pass",
      revision: version,
      note: "",
      anchor: null,
    };
    const result = await submitFeedback(body);
    if (!result) return;
    if (!("item" in result)) onSideFold(false);
    setPassConfirmationRevision(null);
    if ("item" in result) {
      if (retryingPass)
        setStatus({
          text: `Pass recorded on version ${short(result.item.revision)}.`,
          error: false,
        });
    } else {
      if (result.revision) onVersion(result.revision);
      setStatus({
        text: result.revision
          ? `Pass declined: ${stale(body.revision, result.revision)} Check the new drawing before passing it.`
          : result.error,
        error: true,
      });
    }
  };
  // Others pass a drawing, each once a version.
  const passable =
    signedIn &&
    card.own !== true &&
    (retryingPass || !passes.some((item) => item.mine));
  const [expanded, setExpanded] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const keepFocus = (event: React.MouseEvent) => {
    const active = document.activeElement;
    if (
      active?.closest(".review-cols, .review-drawer") ||
      (active instanceof HTMLTextAreaElement && panel.current?.contains(active))
    )
      event.preventDefault();
  };
  const togglePanel = () => {
    const active = document.activeElement;
    if (!sideFolded)
      restoreInput.current =
        active instanceof HTMLTextAreaElement && panel.current?.contains(active)
          ? active
          : null;
    setExpanded(false);
    onSideFold(!sideFolded);
  };
  useEffect(() => {
    if (sideFolded) return;
    restoreInput.current?.focus({ preventScroll: true });
    restoreInput.current = null;
    // A whole thread can be taller than the dock. Keep the active reply in view.
    const active = document.activeElement;
    if (
      active instanceof HTMLTextAreaElement &&
      panel.current?.contains(active)
    ) {
      active.scrollIntoView({ block: "nearest" });
    } else if (selected) {
      const message =
        destination && selected === sharedThread?.id
          ? document.getElementById(reviewMessageId(destination))
          : null;
      (message ?? rows.current.get(selected))?.scrollIntoView({
        block: "nearest",
      });
    }
  }, [
    sideFolded,
    selected,
    draftReviewId,
    expanded,
    destination,
    sharedThread?.id,
  ]);
  const followed = useRef(false);
  useEffect(() => {
    if (!destination || followed.current || feedbackStatus !== "ready") return;
    if (sideFolded) {
      onSideFold(false);
      return;
    }
    if (!sharedThread) {
      // The unavailable notice is also a destination. Let the reader fold it.
      followed.current = true;
      return;
    }
    if (selected !== sharedThread.id) {
      setSelected(sharedThread.id);
      return;
    }
    const target = document.getElementById(reviewMessageId(destination));
    if (!target) return;
    followed.current = true;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest" });
  }, [
    destination,
    feedbackStatus,
    sharedThread,
    selected,
    sideFolded,
    onSideFold,
  ]);

  const openFeedback = (id: Feedback["id"]) => {
    restoreInput.current = null;
    if (sideFolded) onSideFold(false);
    setLook(null);
    setSelected(id);
  };

  const picture = (
    shown: { src: string; alt: string; revision: string },
    side: Side,
  ) => (
    <MarkablePicture
      inspectable
      focusRequest={selected ?? location}
      key={shown.src}
      src={shown.src}
      alt={shown.alt}
      side={side}
      marks={[]}
      highlight={side === "redraw" ? highlight : null}
      hints={side === "redraw" ? hints : []}
      pins={pinsOn(side)}
      onPin={openFeedback}
      onUnavailable={
        side === "original"
          ? () => setFailedOriginal(shown.src)
          : onPreviewUnavailable
      }
      {...(signedIn && !draftLocked && !replyDraft
        ? {
            // A box drawn is a place chosen: it is where the feedback points.
            onAdd: (mark: ReviewMark) => {
              placeDraft({
                ...mark,
                kind: "box",
                ...(side === "original"
                  ? { imageRevision: shown.revision }
                  : {}),
              });
              setSelected(null);
              setLook(null);
            },
          }
        : {})}
      {...(side === "redraw"
        ? {
            devices: boxes,
            onPick: (instanceId: string | null) =>
              inspect(instanceId ? { instanceId } : null),
          }
        : {})}
    />
  );
  const row = (item: Said, old = false) => (
    <li
      key={item.id}
      id={reviewMessageId(item.id)}
      tabIndex={-1}
      ref={(element) => {
        if (element) rows.current.set(item.id, element);
        else rows.current.delete(item.id);
      }}
      className={`review-fb is-${item.kind}${item.id === selected ? " on" : ""}`}
      data-testid="review-feedback"
      data-entry={item.entryId}
    >
      <button
        type="button"
        className="review-fb-main"
        aria-pressed={item.id === selected}
        aria-expanded={item.id === selected}
        onClick={() => openFeedback(item.id)}
      >
        <span className="review-fb-head">
          <MessageByline message={item} />
          <b className={item.anchor && !old ? "num" : "num whole"}>
            {item.number ?? "·"}
          </b>
        </span>
        <span className="text">{item.note}</span>
        {item.kind === "issue" ||
        item.anchor ||
        !item.public ||
        selected === item.id ? (
          <span className="review-fb-details">
            {item.kind === "issue" ? (
              <span className="kind">
                Issue · {item.resolved ? "resolved" : "open"}
              </span>
            ) : null}
            {item.anchor ? (
              <span className="where">{where(item.anchor)}</span>
            ) : null}
            {item.public ? null : "Blind review"}
            {selected === item.id ? (
              <span title={item.revision}>Version {short(item.revision)}</span>
            ) : null}
          </span>
        ) : null}
      </button>
      {owner && item.kind === "issue" && !item.resolved ? (
        <button
          type="button"
          className="review-fb-resolve"
          onClick={() =>
            void resolve(item.id).then((ok) =>
              setStatus(
                ok
                  ? null
                  : {
                      text: "This issue could not be resolved. Please try again.",
                      error: true,
                    },
              ),
            )
          }
        >
          Resolve
        </button>
      ) : null}
      {item.flags.length ? (
        <span className="review-fb-tags">
          {item.flags.map((flag) => (
            <span key={flag}>{flagLabel(flag)}</span>
          ))}
        </span>
      ) : null}
      {/* One's own issue takes a reason afterwards, if one fits; none is
          needed for it to be an issue. */}
      {old ||
      !item.mine ||
      item.kind !== "issue" ||
      item.id !== selected ? null : tagging !== item.id ? (
        <button
          type="button"
          className="review-fb-retag-open"
          onClick={() => setTagging(item.id)}
        >
          {item.flags.length ? "Change tags" : "+ Tag"}
        </button>
      ) : (
        <span className="review-fb-retag" role="group" aria-label="Tags">
          {flagsFor(card.scope).map((flag) => {
            const on = item.flags.includes(flag.key);
            return (
              <button
                key={flag.key}
                type="button"
                aria-pressed={on}
                className={on ? "on" : undefined}
                onClick={() =>
                  void retag(
                    item.id,
                    on
                      ? item.flags.filter((each) => each !== flag.key)
                      : [...item.flags, flag.key],
                  ).then(
                    (ok) =>
                      ok ||
                      setStatus({
                        text: "The tags could not be saved. Please try again.",
                        error: true,
                      }),
                  )
                }
              >
                {flag.label}
              </button>
            );
          })}
        </span>
      )}
      <ReviewConversation
        item={item}
        expanded={item.id === selected}
        signedIn={signedIn}
        drafts={replyDrafts}
        onOpen={() => setSelected(item.id)}
      />
    </li>
  );
  const passedBy = (list: readonly Feedback[]) =>
    list.map((item) => (item.mine ? "you" : item.reviewer)).join(", ");

  const drop =
    referenceKnown && (owner || card.own === true) && !comparison && !original;
  const single = !originalShown;
  const heard = [
    tally.issues ? plural(tally.issues, "open issue") : "",
    tally.comments ? plural(tally.comments, "comment") : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <>
      {toolbar &&
        createPortal(
          <div className="review-decisions">
            <button
              type="button"
              data-testid="review-side-fold"
              className="review-toggle"
              aria-expanded={!sideFolded}
              aria-controls="review-feedback-panel"
              onMouseDown={keepFocus}
              onClick={togglePanel}
            >
              Feedback
              {heard ? (
                <span className="review-counts" data-testid="review-counts">
                  {heard}
                </span>
              ) : null}
              {tally.passes ? (
                <span
                  className="is-pass"
                  title={plural(tally.passes, "pass", "passes")}
                >
                  ✓ {num(tally.passes)}
                </span>
              ) : null}
            </button>
            {passes.length || passable ? (
              <div className="review-check" data-testid="review-check">
                {passes.length ? (
                  <p title={"Passed by " + passedBy(passes)}>
                    <span className="mark" aria-hidden="true">
                      ✓
                    </span>
                    Passed by <b>{passedBy(passes)}</b>
                  </p>
                ) : null}
                {!passable ? null : passConfirmationRevision === version ||
                  retryingPass ? (
                  <span
                    className="review-check-confirm"
                    role="group"
                    aria-label="Confirm pass"
                  >
                    <span>
                      {retryingPass
                        ? `Pass for version ${short(pending.revision)} is awaiting confirmation.`
                        : `Nothing wrong with version ${short(version)}?`}
                    </span>
                    <button
                      type="button"
                      className="is-primary"
                      data-testid="review-pass-confirm"
                      disabled={
                        sending !== null || (pending !== null && !retryingPass)
                      }
                      onClick={() => void pass()}
                    >
                      {sending === "pass"
                        ? "Passing…"
                        : retryingPass
                          ? "Retry pass"
                          : "Pass"}
                    </button>
                    {retryingPass ? null : (
                      <button
                        type="button"
                        onClick={() => setPassConfirmationRevision(null)}
                      >
                        Cancel
                      </button>
                    )}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="review-check-open"
                    data-testid="review-pass"
                    disabled={draftLocked}
                    onClick={() => setPassConfirmationRevision(version)}
                  >
                    Pass this version…
                  </button>
                )}
              </div>
            ) : null}
          </div>,
          toolbar,
        )}
      <ReviewWorkspace
        entry={card.id}
        single={single}
        folded={sideFolded}
        expanded={expanded}
      >
        <div className="review-cols">
          {originalShown ? (
            <div>
              <h4>{otherName}</h4>
              {picture(originalShown, "original")}
            </div>
          ) : null}
          <div>
            <h4>
              Redraw
              {/* What the layout checks found, on request; fixing it
                  happens in the editor, beside. */}
              <AutoCheck findings={findings} onShow={setHintKind} />
              <a
                className="review-edit"
                data-testid="review-edit"
                href={`/g/${encodeURIComponent(card.id)}`}
                target="_blank"
                rel="noopener"
                title="Open in the editor, in a new tab; come back and this refreshes"
              >
                Open ↗
              </a>
            </h4>
            {picture(redraw, "redraw")}
          </div>
        </div>
        <div className="review-drawer">
          {drop ? (
            <ReviewReferenceDrop
              entryId={card.id}
              onAttached={onReference}
              fetchLike={fetchLike}
            />
          ) : single && (referenceKnown || original) ? (
            <p className="review-reference-status" role="status">
              {original
                ? "Reference image unavailable."
                : "No reference image."}
            </p>
          ) : null}
          {comparison ? <VerdictNote comparison={comparison} /> : null}
          {sideFolded ? attach : null}
          <NetlistPair
            theirs={comparison ? theirs : null}
            ours={ours}
            retry={(side) => (side === "source" ? retrySource : retryCanvas)()}
            locations={netlists}
            draft={
              signedIn && !replyDraft && anchorOn === version
                ? deviceLocation(picked)
                : null
            }
            selection={selection}
            onPick={inspect}
            pins={rowPins}
            onFeedback={openFeedback}
          />
        </div>
        <aside
          ref={panel}
          id="review-feedback-panel"
          className="review-side"
          aria-label="Feedback"
          hidden={sideFolded}
        >
          <h4>
            Feedback
            <button
              className="review-expand"
              type="button"
              onMouseDown={keepFocus}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? "Dock discussion" : "Expand discussion"}
            </button>
          </h4>
          <div className="review-feed">
            {destination && !sharedThread && feedbackStatus === "ready" ? (
              <p role="status">This message is unavailable.</p>
            ) : null}
            {feedbackStatus === "loading" ? (
              <p className="muted">Loading feedback…</p>
            ) : null}
            {feedbackStatus === "failed" ? (
              <p className="muted">
                <span role="status">The feedback could not be loaded.</span>{" "}
                <button type="button" onClick={retryFeedback}>
                  Retry feedback
                </button>
              </p>
            ) : null}
            {said.length ? (
              <ol>{said.map((item) => row(item))}</ol>
            ) : feedbackStatus === "ready" ? (
              <p className="muted">No feedback on this version yet.</p>
            ) : null}
            {earlier.length ? (
              <details
                ref={earlierDetails}
                className="review-earlier"
                data-testid="review-earlier"
              >
                <summary>Version history · {num(earlier.length)}</summary>
                {earlier.map((group) => (
                  <section
                    key={group.revision}
                    className="review-earlier-version"
                  >
                    <h5 title={group.revision}>
                      Version {short(group.revision)}
                    </h5>
                    {group.said.length ? (
                      <ol>{group.said.map((item) => row(item, true))}</ol>
                    ) : null}
                    {fixes
                      .filter((fix) => fix.fromRevision === group.revision)
                      .map((fix) => (
                        <p
                          key={fix.id}
                          className="review-earlier-fix"
                          title={`${plural(fix.devices, "device")}, ${plural(fix.wires, "wire")}, ${plural(fix.labels, "label")} changed`}
                        >
                          <span className="mark" aria-hidden="true">
                            ✎
                          </span>
                          Fixed by {fix.editor} →{" "}
                          <span title={fix.toRevision}>
                            {short(fix.toRevision)}
                          </span>
                          {fix.addressed
                            ? `, answering ${plural(fix.addressed, "issue")}`
                            : ""}{" "}
                          · {dateLabel(fix.at)}
                        </p>
                      ))}
                    {group.passes.length ? (
                      <p className="review-earlier-pass">
                        <span className="mark" aria-hidden="true">
                          ✓
                        </span>
                        Passed by{" "}
                        {group.passes
                          .map(
                            (item) =>
                              `${item.mine ? "you" : item.reviewer} on ${dateLabel(item.at)}`,
                          )
                          .join("; ")}
                      </p>
                    ) : null}
                  </section>
                ))}
              </details>
            ) : null}
          </div>
          {signedIn ? (
            <div className="review-compose" data-testid="review-compose">
              {replyDraft ? (
                <ReplyComposer
                  key={replyDraft.id}
                  draft={replyDraft}
                  item={replyThread}
                  entryId={card.id}
                  onOpen={() => openFeedback(replyDraft.reviewId)}
                  currentRevision={version}
                  linkVersions={
                    card.own === true &&
                    !!replyThread &&
                    replyThread.revision !== version
                  }
                  fetchLike={fetchLike}
                  drafts={replyDrafts}
                />
              ) : (
                <>
                  {anchor || elsewhere ? (
                    <div className="review-anchor" data-testid="review-anchor">
                      {anchor ? (
                        <button
                          type="button"
                          className="review-anchor-chip"
                          title="Point at the whole drawing instead"
                          disabled={draftLocked}
                          onClick={() => {
                            setDraft(null);
                            setPicked(null);
                            setAnchorOn(null);
                          }}
                        >
                          {anchor.kind === "device" ? "At " : ""}
                          {where(anchor)} <span aria-hidden="true">×</span>
                        </button>
                      ) : null}
                      {attach}
                    </div>
                  ) : null}
                  {draftIsOlder && wroteOn ? (
                    <div
                      className="review-anchor review-anchor-old"
                      data-testid="review-anchor-old"
                    >
                      <span>
                        Written on version {short(wroteOn)}; the drawing is now
                        version {short(version)}.
                      </span>
                      {needsVersionCheck && !draftLocked ? (
                        <button
                          type="button"
                          className="review-anchor-move"
                          onClick={() => {
                            setCheckedVersion(version);
                            setStatus(null);
                          }}
                        >
                          I checked version {short(version)}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  <textarea
                    ref={note}
                    className="review-note"
                    aria-label={
                      mode === "issue" ? "Issue description" : "Comment text"
                    }
                    rows={2}
                    placeholder="What did you notice? Use Box or select a device to attach a location."
                    value={text}
                    readOnly={draftLocked}
                    maxLength={1000}
                    onChange={(event) => {
                      const next = event.target.value;
                      // Words begun on a clean slate date from this version.
                      if (!text.trim() && next.trim() && !anchor)
                        setWroteOn(version);
                      setText(next);
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        (event.ctrlKey || event.metaKey) &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        void post(mode);
                      }
                    }}
                  />
                  <div className="review-actions">
                    {card.own ? null : (
                      <button
                        type="button"
                        aria-pressed={issueMode}
                        disabled={draftLocked}
                        onClick={() => setIssueMode(!issueMode)}
                      >
                        Issue
                      </button>
                    )}
                    <button
                      type="button"
                      className={
                        mode === "issue" ? "review-issue" : "review-comment"
                      }
                      data-testid={
                        mode === "issue"
                          ? "review-submit-issue"
                          : "review-comment"
                      }
                      disabled={!canPost(mode)}
                      title="Ctrl+Enter"
                      onClick={() => void post(mode)}
                    >
                      {sending === mode
                        ? "Posting…"
                        : pending?.kind === mode
                          ? "Retry " + mode
                          : mode === "issue"
                            ? "Submit issue"
                            : "Comment"}
                    </button>
                  </div>
                </>
              )}
              {status ? (
                <p
                  className={`review-message${status.error ? " error" : ""}`}
                  role={status.error ? "alert" : "status"}
                  data-testid="review-compose-status"
                >
                  {status.text}
                </p>
              ) : null}
            </div>
          ) : (
            <p className="review-signin" data-testid="review-signed-out">
              Sign in (top right) to add feedback.
            </p>
          )}
        </aside>
      </ReviewWorkspace>
    </>
  );
}

/**
 * Between the pictures and the netlists, what comparing the two netlists
 * found: a callout tinted by its verdict, the verdict and its kind as tags,
 * then where the dataset differs (two lines, the rest on request).
 */
function VerdictNote({
  comparison,
}: {
  comparison: NonNullable<ReviewCard["comparison"]>;
}) {
  const [open, setOpen] = useState(false);
  const verdict = verdictOf(comparison.verdict as ComparisonVerdict);
  const kind = comparison.verdict === "match" ? "" : comparison.category;
  const sentence =
    comparison.verdict === "match"
      ? ""
      : comparison.reason || comparison.detail || "";
  const said = sentence && sentence !== kind ? sentence : "";
  return (
    <div
      className={`review-verdict is-${comparison.verdict}`}
      data-testid="review-verdict"
    >
      <div className="review-verdict-head">
        <span className="review-verdict-pill">
          <span
            className={`datasets-icon v-${comparison.verdict}`}
            aria-hidden="true"
          >
            {verdict.icon}
          </span>
          {verdict.label}
        </span>
        {kind ? <span className="review-verdict-kind">{kind}</span> : null}
      </div>
      {said ? <p className={open ? "" : "clamped"}>{said}</p> : null}
      {said.length > 180 ? (
        <button
          type="button"
          className="review-verdict-more"
          onClick={() => setOpen((value) => !value)}
        >
          {open ? "Show less" : "Show all"}
        </button>
      ) : null}
    </div>
  );
}
