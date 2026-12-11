import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import "../styles/gallery-entry.css";
import "../styles/datasets-page.css";
import "../styles/review-page.css";
import "./gallery-tag-groups.css";
import { galleryPreviewUrl } from "../gallery-client";
import { dateLabel } from "../date-label";
import { galleryLikeRequest } from "../gallery-like-request";
import { gallerySourceByKey } from "../gallery-sources";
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
import { HeartIcon } from "./gallery-feed-tile";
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
import { FoldButton, WorksList } from "./review-works-list";
import { REVIEW_AWAITING_CONFIRMATION, useFeedback } from "./review-feedback";
import {
  readReviewDraft,
  submitReviewDraft,
  type ReviewSubmission,
} from "./review-draft";
import type { LayoutCheckKind, LayoutFinding } from "../layout-check";

/** One store's queue as it loads; each loads on its own (#2871). */
type StoreState =
  | { status: "loading" }
  | { status: "signed-out" }
  | { status: "failed" }
  | { status: "ready"; cards: ReviewCard[] };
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

/** A chevron for stepping: right, or left when `back`. */
function Chevron({ back = false }: { back?: boolean }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d={back ? "M10 3.5 5.5 8l4.5 4.5" : "M6 3.5 10.5 8 6 12.5"}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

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
  const [referencesOnly, setReferencesOnly] = useState(() =>
    referencesOnlyFromSearch(window.location.search),
  );
  // One author's drawings, and a search over names, authors and ids.
  const [author, setAuthor] = useState(() =>
    authorFromSearch(window.location.search),
  );
  const [search, setSearch] = useState("");
  // The reader's own drawings: all, flagged, passed or without a reference.
  const [mine, setMine] = useState<MineFilter | null>(() =>
    mineFromSearch(window.location.search),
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
  const [early, setEarly] = useState<ReviewCard | null>(null);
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
  const [sideFolded, setSideFolded] = useStoredFold(
    "icm.review.feedbackFolded",
  );
  // Anyone reads; a signed-in reader also writes.
  const [viewer, setViewer] = useState<SessionUser | null>(null);
  const signedIn = viewer !== null;
  const owner = viewer?.isOwner === true;
  const refreshViewer = useCallback(() => {
    void readSessionUser(fetchLike, true).then((session) => {
      if (session.available) setViewer(session.user);
    });
  }, [fetchLike]);
  // The open drawing, for mixing a list that arrives into Random after it.
  const openId = useRef<string | null>(null);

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
      setEarly((current) => (current?.id === id ? change(current) : current));
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    // Reading takes no account: the session only says who may write.
    void readSessionUser(fetchLike).then(
      (session) =>
        !cancelled && setViewer(session.available ? session.user : null),
    );
    // A linked drawing first, from its own entry, before any list.
    const id = linked.current;
    if (id)
      void fetchLike(`/api/gallery/${encodeURIComponent(id)}?summary=1`, {
        credentials: "same-origin",
      })
        .then((response) => (response.ok ? response.json() : null))
        .then(
          (
            payload: {
              entry?: {
                name?: string;
                author?: string;
                previewRevision?: string;
                componentCount?: number;
                likes?: number;
                likedByViewer?: boolean;
                tags?: string[];
              };
            } | null,
          ) => {
            const entry = payload?.entry;
            if (cancelled || !entry?.previewRevision) return;
            const from = scopeFromSearch(window.location.search);
            setEarly({
              id,
              scope: from === "random" ? "community" : from,
              name: entry.name ?? id,
              author: entry.author ?? "",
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
          },
        )
        .catch(() => undefined);
    // Each list on its own: one slow or failed list holds up no other.
    for (const store of REVIEW_STORES)
      void fetchLike(`/api/gallery/review/${store}/queue`, {
        credentials: "same-origin",
      })
        .then(async (response): Promise<StoreState> => {
          if (response.status === 401) return { status: "signed-out" };
          if (!response.ok) return { status: "failed" };
          const { entries } = (await response.json()) as {
            entries: Omit<ReviewCard, "scope">[];
          };
          return {
            status: "ready",
            cards: entries.map((entry) => ({ ...entry, scope: store })),
          };
        })
        .catch((): StoreState => ({ status: "failed" }))
        .then((next) => {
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
  // The linked entry is the drawing as the Gallery holds it now: a list
  // that arrives with an older version of it takes the entry's.
  useEffect(() => {
    if (!early) return;
    const listed = Object.values(stores).some(
      (state) =>
        state.status === "ready" &&
        state.cards.some(
          (each) =>
            each.id === early.id &&
            each.previewRevision !== early.previewRevision,
        ),
    );
    if (listed)
      replaceCard(early.id, (each) => ({
        ...each,
        previewRevision: early.previewRevision,
      }));
  }, [stores, early, replaceCard]);

  const ready = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(stores).flatMap(([store, state]) =>
          state.status === "ready" ? [[store, state.cards] as const] : [],
        ),
      ) as Record<string, ReviewCard[]>,
    [stores],
  );
  // Every store's queue loads once; the sidebar's rows only filter them.
  const byScope = useMemo((): Record<string, ReviewCard[]> => {
    const byId = new Map(
      Object.values(ready)
        .flat()
        .map((each) => [each.id, each]),
    );
    return {
      random: mixed.flatMap((id) => byId.get(id) ?? []),
      ...ready,
    };
  }, [ready, mixed]);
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
    ) =>
      list.filter(
        (each) =>
          (!references || hasReference(each)) &&
          (!author || each.author === author) &&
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
          narrowed(
            list,
            key === scope
              ? referencesOnly
              : !mine && referencesOnlyByDefault(key),
          ).length,
        ]),
      ),
    [byScope, scope, referencesOnly, mine, narrowed],
  );
  const cards = useMemo(
    () => narrowed(all, referencesOnly),
    [all, referencesOnly, narrowed],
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
  // The rows of one's own drawings, when this list holds any: each counts
  // what choosing it shows, every one of them whatever the reference filter
  // (the one chosen, as that filter now stands).
  const mineCounts = useMemo(() => {
    if (!all.some((each) => each.own)) return null;
    const searched = all.filter((each) => matchesReviewSearch(each, search));
    return Object.fromEntries(
      MINE_FILTERS.map(({ key }) => [
        key,
        searched.filter(
          (each) =>
            matchesMine(each, key) &&
            (key !== mine || !referencesOnly || hasReference(each)),
        ).length,
      ]),
    ) as Record<MineFilter, number>;
  }, [all, search, mine, referencesOnly]);
  // A drawing that leaves the list (given its reference, say) lets the next
  // one take its place, the last one included.
  useEffect(() => {
    if (cards.length > 0 && index >= cards.length) setIndex(cards.length - 1);
  }, [cards.length, index]);
  // The drawing to open: the one asked for once its list holds it, the
  // linked entry until then, else the list's own place.
  const focused = focus
    ? (cards.find((each) => each.id === focus.id) ??
      (early?.id === focus.id ? early : undefined))
    : undefined;
  const card = focus
    ? (focused ?? (focus.fromLink ? undefined : cards[index]))
    : cards[index];
  const open = card ? cards.findIndex((each) => each.id === card.id) : -1;
  openId.current = card?.id ?? null;
  useEffect(() => {
    if (!focus) return;
    const found = cards.findIndex((each) => each.id === focus.id);
    if (found >= 0) {
      setIndex(found);
      setFocus(null);
      return;
    }
    const target = all.find((each) => each.id === focus.id);
    // A link to a drawing a filter hides turns that filter off.
    if (target && focus.fromLink) {
      if (referencesOnly && !hasReference(target)) setReferencesOnly(false);
      if (author && target.author !== author) setAuthor(null);
      if (mine && !matchesMine(target, mine)) setMine(null);
      if (!tagged(target, tags)) setTags([]);
      if (!matchesReviewSearch(target, search)) setSearch("");
      return;
    }
    if (listStatus === "loading") return;
    setFocus(null);
    if (focus.fromLink && !target)
      setMessage(
        `${focus.id} is not in ${scope === "random" ? "any list" : scopeName(scope)} here.`,
      );
  }, [
    focus,
    cards,
    all,
    listStatus,
    scope,
    referencesOnly,
    author,
    mine,
    tags,
    search,
  ]);

  const openCard = card?.id;
  useEffect(() => {
    window.history.replaceState(
      null,
      "",
      `/review?scope=${scope}${
        referencesOnly === referencesOnlyByDefault(scope)
          ? ""
          : `&refs=${referencesOnly ? 1 : 0}`
      }${author ? `&author=${encodeURIComponent(author)}` : ""}${
        mine ? `&mine=${mine}` : ""
      }${tags.length ? `&tags=${encodeURIComponent(tags.join(","))}` : ""}${
        openCard ? `&id=${encodeURIComponent(openCard)}` : ""
      }`,
    );
  }, [scope, referencesOnly, author, mine, tags, openCard]);

  // A filter that changes keeps the open drawing when the list still holds it.
  const keepOpen = useCallback(() => {
    setIndex(0);
    setFocus(card ? { id: card.id, fromLink: false } : null);
  }, [card]);

  // A drawing named by its link or id: here if it is in this list, else in
  // its own store, with the reference filter off when it has no reference.
  const jumpTo = useCallback(
    (text: string) => {
      const id = entryIdOf(text);
      if (!id) {
        setMessage("Paste a drawing's link or id.");
        return false;
      }
      const here = cards.findIndex((each) => each.id === id);
      if (here >= 0) {
        setFocus(null);
        setIndex(here);
        return true;
      }
      const store = Object.keys(byScope).find(
        (key) =>
          key !== "random" && byScope[key]!.some((each) => each.id === id),
      );
      const target = store
        ? byScope[store]?.find((each) => each.id === id)
        : undefined;
      if (!store || !target) {
        setMessage(`${id} is not here to review.`);
        return false;
      }
      // Another store opens with its own reference filter, off when it
      // would hide the drawing.
      if (store !== scope)
        setReferencesOnly(
          referencesOnlyByDefault(store) && hasReference(target),
        );
      else if (referencesOnly && !hasReference(target))
        setReferencesOnly(false);
      if (author && target.author !== author) setAuthor(null);
      if (mine && !matchesMine(target, mine)) setMine(null);
      if (!tagged(target, tags)) setTags([]);
      setSearch("");
      setScope(store);
      setFocus({ id, fromLink: true });
      return true;
    },
    [cards, byScope, scope, referencesOnly, author, mine, tags],
  );
  // Another drawing of this list, at random.
  const jumpRandom = useCallback(() => {
    if (cards.length < 2) return;
    const at = Math.floor(Math.random() * (cards.length - 1));
    setFocus(null);
    setIndex(at >= open ? at + 1 : at);
  }, [cards.length, open]);

  // Each list remembers the drawing it had open, to go back to it.
  const places = useRef(new Map<string, string>());
  const choose = useCallback(
    (next: string) => {
      if (card) places.current.set(scope, card.id);
      const again = next === "random" && scope === "random";
      // Random again shuffles anew, as the Gallery's Random does.
      if (again) setMixed((current) => mixIn([], current, -1));
      // Another list starts with its own reference filter: Community with
      // every drawing, a dataset with its figures; one's own drawings, every
      // one of them.
      if (next !== scope)
        setReferencesOnly(mine ? false : referencesOnlyByDefault(next));
      setScope(next);
      setIndex(0);
      const place = again ? undefined : places.current.get(next);
      setFocus(place ? { id: place, fromLink: false } : null);
    },
    [card, scope, mine],
  );

  // Back from the editor (Open puts it in a tab), or on its publication from
  // a window beside: a drawing changed there shows its new version here, and
  // what was said about the old one moves under Earlier versions (#2304).
  const revisionRef = useRef(card?.previewRevision ?? "");
  revisionRef.current = card?.previewRevision ?? "";
  const cardId = card?.id;
  useEffect(() => {
    if (!cardId) return;
    return followReviewDrawing(
      cardId,
      () => revisionRef.current,
      ({ previewRevision, fixedBy }) => {
        const changed = previewRevision !== revisionRef.current;
        replaceCard(cardId, (each) => ({
          ...each,
          previewRevision,
          ...(fixedBy ? { fixedBy } : {}),
        }));
        if (changed)
          setMessage(
            "This drawing has a new version. What was said before is under Earlier versions.",
          );
      },
      fetchLike,
    );
  }, [cardId, fetchLike, replaceCard]);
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
          flagged: "None of your drawings here is flagged.",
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
          referencesDefault={mine ? false : referencesOnlyByDefault(scope)}
          references={all.length ? narrowed(all, true).length : null}
          onReferencesOnly={() => {
            // Only those with a figure leaves none of those without one.
            if (!referencesOnly && mine === "no-reference") setMine("all");
            setReferencesOnly((current) => !current);
            keepOpen();
          }}
          search={search}
          onSearch={(text) => {
            setSearch(text);
            keepOpen();
          }}
          onSearchEnter={(text) => {
            // A link or id opens its drawing wherever it is; a word only
            // filters, as typing does.
            const id = entryIdOf(text);
            if (
              id &&
              Object.values(byScope).some((list) =>
                list.some((each) => each.id === id),
              )
            )
              jumpTo(text);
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
            cards={cards}
            open={open}
            onOpen={(at) => {
              setFocus(null);
              setIndex(at);
            }}
          />
        </ScopeSidebar>
        <div className="gallery-main">
          <div className="page-body review-body">
            <div className="review-work-area">
              {!card ? (
                <p className="gallery-status" data-testid="review-status">
                  {focus?.fromLink || listStatus === "loading"
                    ? "Loading the drawing…"
                    : listStatus === "signed-out"
                      ? "Sign in (top right) to review."
                      : listStatus === "failed"
                        ? `${scope === "random" ? "The drawings" : scopeName(scope)} could not be loaded. Reload to try again; the other lists still work.`
                        : emptyText}
                </p>
              ) : (
                <>
                  {/* One line: the drawing's name and who drew it, a like,
                      and stepping. Its id, version and size are a hover
                      away; the list marks where it is. */}
                  <div className="review-toolbar">
                    <div
                      className="review-head"
                      data-testid="review-head"
                      title={`${card.id} · version ${short(card.previewRevision)} · ${plural(card.components, "device")}`}
                    >
                      <span className="name">{card.name}</span>
                      <span className="meta">
                        {card.comparison ? "" : card.author}
                        {card.fixedBy?.length
                          ? `${card.comparison ? "" : " · "}fixed by ${card.fixedBy.join(", ")}`
                          : ""}
                      </span>
                    </div>
                    <button
                      type="button"
                      className={`review-like${card.likedByViewer ? " on" : ""}`}
                      aria-pressed={card.likedByViewer}
                      aria-label={card.likedByViewer ? "Liked" : "Like"}
                      title={
                        owner
                          ? "Add a heart (L; ⌥-click takes one back)"
                          : card.likedByViewer
                            ? "Remove your like (L)"
                            : "Like (L)"
                      }
                      onClick={(event) =>
                        void toggleLike(owner && event.altKey)
                      }
                    >
                      <HeartIcon filled={card.likedByViewer} />
                      {card.likes ? <span>{num(card.likes)}</span> : null}
                    </button>
                    <span className="review-steps">
                      <button
                        type="button"
                        title="Previous (←)"
                        aria-label="Previous"
                        disabled={open <= 0}
                        onClick={() => go(open - 1)}
                      >
                        <Chevron back />
                      </button>
                      <button
                        type="button"
                        title="Next (→; R for a random one)"
                        aria-label="Next"
                        disabled={open < 0 || open >= cards.length - 1}
                        onClick={() => go(open + 1)}
                      >
                        <Chevron />
                      </button>
                    </span>
                  </div>
                  {message ? (
                    <p className="review-message review-page-message">
                      {message}
                    </p>
                  ) : null}
                  <ReviewItem
                    key={card.id}
                    card={card}
                    referenceKnown={card !== early}
                    fetchLike={fetchLike}
                    owner={owner}
                    viewerId={viewer?.id}
                    onAccountChanged={refreshViewer}
                    onReference={(revision) =>
                      replaceCard(card.id, (each) => ({
                        ...each,
                        reference: { revision },
                      }))
                    }
                    onVersion={(previewRevision, viewedRevision) =>
                      replaceCard(card.id, (each) =>
                        each.previewRevision === viewedRevision
                          ? { ...each, previewRevision }
                          : each,
                      )
                    }
                    onCounts={(tally) => {
                      if (
                        card.issues !== tally.issues ||
                        card.comments !== tally.comments ||
                        card.passes !== tally.passes
                      )
                        replaceCard(card.id, (each) => ({ ...each, ...tally }));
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
/** A device of our drawing, and its name in our netlist once known. */
type Device = { instanceId: string; name: string | null };
/**
 * One drawing: its pictures over its netlists, and beside them the feedback
 * on this version. Each local comment or issue is numbered on the drawing
 * (or on its device's netlist line); choosing a number reads it, choosing it
 * in the list shows where it points. A new one points at a box drawn on
 * either picture, a device clicked on the drawing or in the netlist, or the
 * whole drawing. Once it has words or a box, clicks around only light what
 * they touch, to check it; "Point at … instead" moves it.
 */
function ReviewItem({
  card,
  referenceKnown,
  fetchLike,
  owner,
  viewerId,
  onAccountChanged,
  onReference,
  onVersion,
  onCounts,
  sideFolded,
  onSideFold,
}: {
  card: ReviewCard;
  referenceKnown: boolean;
  fetchLike: typeof fetch;
  owner: boolean;
  viewerId: string | undefined;
  onAccountChanged: () => void;
  /** A reference image just given to the drawing, by its revision. */
  onReference: (revision: string) => void;
  /** The drawing's newer version, as a refused post named it. */
  onVersion: (revision: string, viewedRevision: string) => void;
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
  const { items, fixes, failed, send, refresh, retag, resolve } = useFeedback(
    card.id,
    version,
    fetchLike,
    viewerId,
    onAccountChanged,
  );
  const theirs = useNetlistText(
    comparison
      ? `/api/gallery/sources/${store}/comparisons/${encodeURIComponent(card.id)}`
      : null,
    (payload) => payload.sourceNetlist,
    "The dataset gives no netlist.",
    fetchLike,
  );
  const ours = useNetlistText(
    `/api/gallery/${encodeURIComponent(card.id)}?netlist=spice&v=${encodeURIComponent(version)}&exact=1`,
    (payload) => payload.netlist?.text,
    "This drawing exports no netlist.",
    fetchLike,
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
  const [look, setLook] = useState<{
    version: string;
    location: ReviewDeviceLocation;
  } | null>(null);
  const [picked, setPicked] = useState<Device | null>(null);
  const [draft, setDraft] = useState<Extract<Anchor, { kind: "box" }> | null>(
    null,
  );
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
  const rows = useRef(new Map<string, HTMLLIElement>());
  const clearDraft = useCallback(() => {
    setText("");
    setDraft(null);
    setPicked(null);
    setLook(null);
    setWroteOn(null);
    setAnchorOn(null);
    setCheckedVersion(null);
  }, []);
  useEffect(() => {
    const saved = draftKey && readReviewDraft(draftKey);
    if (!saved) {
      clearDraft();
      setPending(null);
      return;
    }
    const { body } = saved;
    setPending(saved.pending ? body : null);
    setText(body.note);
    setWroteOn(saved.wroteOn);
    setAnchorOn(body.anchor ? (saved.anchorOn ?? saved.wroteOn) : null);
    setDraft(body.anchor?.kind === "box" ? body.anchor : null);
    setPicked(body.anchor?.kind === "device" ? body.anchor : null);
    if (saved.pending)
      setStatus({ text: REVIEW_AWAITING_CONFIRMATION, error: true });
  }, [draftKey, clearDraft]);
  // Words, a box or an attempted submission keep inspection separate.
  const holding = text.trim() !== "" || draft !== null;
  const draftLocked = sending !== null || pending !== null;
  const moves = signedIn && !holding && !draftLocked;
  const movesRef = useRef(moves);
  movesRef.current = moves;
  const draftIsOlder =
    !!wroteOn && wroteOn !== version && (holding || !!picked);
  const needsVersionCheck = draftIsOlder && checkedVersion !== version;

  const current = useMemo(
    () => (items ?? []).filter((item) => item.revision === version),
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
    for (const item of items ?? [])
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
  const earlierCount = earlier.reduce(
    (total, group) => total + group.said.length + group.passes.length,
    0,
  );
  const tally = useMemo(
    () => feedbackCounts(items ?? [], version),
    [items, version],
  );
  useEffect(() => {
    if (items !== null && !failed) onCounts(tally);
    // The list follows the counts, whoever passes the callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tally, items, failed]);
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
    if (moves) {
      const linked = next ? netlists.locate(next) : null;
      setPicked(
        linked?.instanceId
          ? { instanceId: linked.instanceId, name: linked.canvas?.name ?? null }
          : null,
      );
      const pickedVersion = linked?.instanceId ? version : null;
      setWroteOn(pickedVersion);
      setAnchorOn(pickedVersion);
    }
  };
  useEffect(() => {
    if (selected && !sideFolded)
      rows.current.get(selected)?.scrollIntoView({ block: "nearest" });
  }, [selected, sideFolded]);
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
      if (movesRef.current) {
        setPicked(null);
        setAnchorOn(null);
      }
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
  const anchor: Anchor | null = draft
    ? draft
    : picked
      ? {
          kind: "device",
          side: "redraw",
          instanceId: picked.instanceId,
          name:
            picked.name ??
            (anchorOn === version
              ? netlists.locate(picked).canvas?.name
              : undefined) ??
            picked.instanceId,
        }
      : null;
  const elsewhere =
    signedIn &&
    holding &&
    look?.version === version &&
    lightId &&
    (anchorOn !== version || lightId !== picked?.instanceId)
      ? { instanceId: lightId, name: selection?.canvas?.name ?? null }
      : null;
  const anchorBox =
    signedIn && anchorOn === version && picked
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
    ...(anchorOn === version && draft?.side === side && onCurrentImage(draft)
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
    if (!draftKey || sendingRef.current) return null;
    if (pending) {
      const saved = readReviewDraft(draftKey);
      // A request may have completed while the reviewer was on another drawing.
      if (!saved?.pending) {
        setPending(null);
        setStatus(null);
        if (!saved) clearDraft();
        refresh();
        return null;
      }
    }
    sendingRef.current = true;
    setSending(body.kind);
    setStatus(null);
    try {
      const result = await submitReviewDraft(
        draftKey,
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
      if (result.revision) onVersion(result.revision, version);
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
    if (pending || items === null || failed)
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
    setPassConfirmationRevision(null);
    if ("item" in result) {
      if (retryingPass)
        setStatus({
          text: `Pass recorded on version ${short(result.item.revision)}.`,
          error: false,
        });
    } else {
      if (result.revision) onVersion(result.revision, version);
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
  const openFeedback = (id: Feedback["id"]) => {
    if (sideFolded) onSideFold(false);
    setLook(null);
    setSelected(id);
  };

  const picture = (
    shown: { src: string; alt: string; revision: string },
    side: Side,
  ) => (
    <MarkablePicture
      key={shown.src}
      src={shown.src}
      alt={shown.alt}
      side={side}
      marks={[]}
      highlight={side === "redraw" ? highlight : null}
      hints={side === "redraw" ? hints : []}
      pins={pinsOn(side)}
      onPin={openFeedback}
      {...(side === "original"
        ? { onUnavailable: () => setFailedOriginal(shown.src) }
        : {})}
      {...(signedIn && !draftLocked
        ? {
            // A box drawn is a place chosen: it is where the feedback points.
            onAdd: (mark: ReviewMark) => {
              setDraft({
                ...mark,
                kind: "box",
                ...(side === "original"
                  ? { imageRevision: shown.revision }
                  : {}),
              });
              setPicked(null);
              setSelected(null);
              setAnchorOn(version);
              setWroteOn((was) => (text.trim() ? (was ?? version) : version));
              note.current?.focus({ preventScroll: true });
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
        onClick={() => openFeedback(item.id)}
      >
        <span className="review-fb-head">
          <b className={`num${item.anchor && !old ? "" : " whole"}`}>
            {item.number ?? "·"}
          </b>
          <span className="kind">
            {item.kind === "issue" ? "Issue" : "Comment"}
            {item.resolved ? " · resolved" : ""}
          </span>
          <span className="where">{where(item.anchor)}</span>
        </span>
        <span className="text">{item.note}</span>
        <span className="meta">
          {item.mine ? "You" : item.reviewer} · {dateLabel(item.at)}
          {/* Written while reviews were blind: shown to those who read it
              then (#2871). */}
          {item.public ? "" : " · blind review"}
        </span>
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
    </li>
  );
  const passedBy = (list: readonly Feedback[]) =>
    list.map((item) => (item.mine ? "you" : item.reviewer)).join(", ");

  // Without a reference to show or to give, the drawing takes the whole width.
  const drop = (owner || card.own === true) && !comparison;
  const single = !originalShown && (!drop || original !== null);
  const heard = [
    tally.issues ? plural(tally.issues, "open issue") : "",
    tally.comments ? plural(tally.comments, "comment") : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <article
      className={`review-item${single ? " single" : ""}${sideFolded ? " side-folded" : ""}`}
      data-entry={card.id}
    >
      {/* The drawing over its netlists at the left, the feedback at the
          right: all in view at once, nothing scrolls the page. */}
      <div className="review-stage">
        <div className="review-cols">
          {single ? null : (
            <div>
              <h4>{otherName}</h4>
              {originalShown ? (
                picture(originalShown, "original")
              ) : (
                <ReviewReferenceDrop
                  entryId={card.id}
                  onAttached={onReference}
                  fetchLike={fetchLike}
                />
              )}
            </div>
          )}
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
          {single && (referenceKnown || original) ? (
            <p className="review-reference-status" role="status">
              {original
                ? "Reference image unavailable."
                : "No reference image."}
            </p>
          ) : null}
          {comparison ? <VerdictNote comparison={comparison} /> : null}
          <NetlistPair
            theirs={comparison ? theirs : null}
            ours={ours}
            locations={netlists}
            selection={selection}
            onPick={inspect}
            pins={rowPins}
            onFeedback={openFeedback}
          />
        </div>
      </div>
      {sideFolded ? (
        <aside className="review-side" data-folded="true" aria-label="Feedback">
          <FoldButton
            folded
            onToggle={() => onSideFold(false)}
            label="feedback"
            edge="right"
            testId="review-side-fold"
          />
          <span
            className="review-rail-count is-issue"
            title={plural(tally.issues, "open issue")}
          >
            {tally.issues}
          </span>
          <span
            className="review-rail-count is-comment"
            title={plural(tally.comments, "comment")}
          >
            {tally.comments}
          </span>
          {tally.passes ? (
            <span
              className="review-rail-count is-pass"
              title={plural(tally.passes, "pass", "passes")}
            >
              ✓
            </span>
          ) : null}
        </aside>
      ) : (
        <aside className="review-side" aria-label="Feedback">
          <h4>
            Feedback
            {heard ? (
              <span className="review-counts" data-testid="review-counts">
                {heard}
              </span>
            ) : null}
            <FoldButton
              folded={false}
              onToggle={() => onSideFold(true)}
              label="feedback"
              edge="right"
              testId="review-side-fold"
            />
          </h4>
          <div className="review-feed">
            {items === null ? (
              <p className="muted">Loading feedback…</p>
            ) : failed ? (
              <p className="muted">
                The feedback could not be loaded; the drawing and its netlist
                still work.
              </p>
            ) : said.length === 0 ? (
              <p className="muted">No feedback on this version yet.</p>
            ) : (
              <ol>{said.map((item) => row(item))}</ol>
            )}
            {earlier.length ? (
              <details className="review-earlier" data-testid="review-earlier">
                <summary>Earlier versions · {num(earlierCount)}</summary>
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
                          Fixed by {fix.editor}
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
                  {elsewhere ? (
                    <button
                      type="button"
                      className="review-anchor-move"
                      data-testid="review-anchor-move"
                      disabled={draftLocked}
                      onClick={() => {
                        setPicked(elsewhere);
                        setDraft(null);
                        setAnchorOn(version);
                        setWroteOn((was) => was ?? version);
                      }}
                    >
                      Point at {elsewhere.name ?? "this device"}
                      {anchor ? " instead" : ""}
                    </button>
                  ) : null}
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
                rows={2}
                placeholder="What did you notice? Box a spot or click a device to point at it."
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
                    void post("comment");
                  }
                }}
              />
              <div className="review-actions">
                <button
                  type="button"
                  className="review-comment"
                  data-testid="review-comment"
                  disabled={!canPost("comment")}
                  title="Ctrl+Enter"
                  onClick={() => void post("comment")}
                >
                  {sending === "comment"
                    ? "Posting…"
                    : pending?.kind === "comment"
                      ? "Retry comment"
                      : "Comment"}
                </button>
                {/* Others judge one's own drawing; its author explains. */}
                {card.own ? null : (
                  <button
                    type="button"
                    className="review-issue"
                    data-testid="review-submit-issue"
                    disabled={!canPost("issue")}
                    onClick={() => void post("issue")}
                  >
                    {sending === "issue"
                      ? "Submitting…"
                      : pending?.kind === "issue"
                        ? "Retry issue"
                        : "Submit issue"}
                  </button>
                )}
              </div>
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
          {passes.length || passable ? (
            <div className="review-check" data-testid="review-check">
              {passes.length ? (
                <p>
                  <span className="mark" aria-hidden="true">
                    ✓
                  </span>
                  Passed by <b>{passedBy(passes)}</b>
                </p>
              ) : null}
              {!passable ? null : passConfirmationRevision === version ||
                retryingPass ? (
                <span className="review-check-confirm" role="group">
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
        </aside>
      )}
    </article>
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
