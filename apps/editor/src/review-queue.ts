// /review: one drawing at a time, its reference beside it, and what people
// said about it. This module is the page's data and rules; the page draws
// them.

import { type GalleryEntryConcepts } from "./gallery-concept-selection";
import { readGalleryConceptIds } from "./gallery-filters";
import { COMPARISON_SOURCES, gallerySourceOfEntryId } from "./gallery-sources";

/** An issue's reasons; "simple" and "duplicate" are community's. */
const REVIEW_FLAGS = [
  { key: "wrong", label: "Wrong circuit" },
  { key: "netlist", label: "Netlist error" },
  { key: "loose", label: "Too loose" },
  { key: "ugly", label: "Too ugly" },
  { key: "overlap", label: "Overlap / unreadable" },
  { key: "wiring", label: "Wiring break" },
  { key: "incomplete", label: "Incomplete" },
  { key: "simple", label: "Too simple", community: true },
  { key: "duplicate", label: "Duplicate", community: true },
  { key: "other", label: "Other" },
] as const;

export function flagsFor(scope: string) {
  return REVIEW_FLAGS.filter(
    (flag) => scope === "community" || !("community" in flag),
  );
}

export function flagLabel(key: string): string {
  return REVIEW_FLAGS.find((flag) => flag.key === key)?.label ?? key;
}

/** A box on one of Review's two pictures, in fractions of its size. */
export interface ReviewMark {
  side: "original" | "redraw";
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where a review points: a box on a picture, or a device on one side. */
export type ReviewAnchor =
  | ({ kind: "box"; imageRevision?: string } & ReviewMark)
  | {
      kind: "device";
      side: ReviewMark["side"];
      instanceId: string;
      name: string;
    };

/** One message in a review conversation. The root supplies its location and version. */
export interface ShownReviewReply {
  deleted?: boolean;
  id: string;
  entryId: string;
  reviewId: string;
  targetId: string;
  reviewer: string;
  mine: boolean;
  note: string;
  at: string;
  referenceRevision?: string;
}

/** One review, as GET /api/gallery/<id>/reviews lists it. */
export interface ShownReview {
  edited?: boolean;
  deleted?: boolean;
  withdrawn?: boolean;
  id: string;
  entryId: string;
  /** The version it was said about. */
  revision: string;
  current: boolean;
  /** A comment never counts; an issue and a pass do. */
  kind: "comment" | "issue" | "pass";
  /**
   * Comments and issues are numbered per drawing in the order written; a
   * pass is not, nor a review outside its drawing's list.
   */
  number: number | null;
  /** False for one written while reviews were blind (before #2871). */
  public: boolean;
  reviewer: string;
  /** The reader's own. */
  mine: boolean;
  flags: string[];
  note: string;
  anchor: ReviewAnchor | null;
  at: string;
  resolved: boolean;
  replies?: ShownReviewReply[];
}

/** One change of an entry's drawing, as GET /api/gallery/<id>/reviews lists it. */
export interface EntryFix {
  id: string;
  /** The version it changed, and the version it made. */
  fromRevision: string;
  toRevision: string;
  editor: string;
  devices: number;
  wires: number;
  labels: number;
  addressed: number;
  at: string;
}

/** An issue still awaiting a fix: neither resolved nor withdrawn. */
export const openIssue = (item: ShownReview) =>
  item.kind === "issue" && !item.resolved && !item.withdrawn;

/**
 * The public comments and issues still readable (said, or answered since
 * they went), as a circuit's card lists them: the current version first, its
 * open issues first, then by number.
 */
export function readableFeedback(items: readonly ShownReview[]): ShownReview[] {
  return items
    .filter(
      (item) =>
        item.public &&
        item.kind !== "pass" &&
        ((!item.deleted && !item.withdrawn) ||
          !!item.replies?.some((reply) => !reply.deleted)),
    )
    .sort(
      (a, b) =>
        Number(b.current) - Number(a.current) ||
        Number(openIssue(b)) - Number(openIssue(a)) ||
        (a.number ?? 0) - (b.number ?? 0),
    );
}

/** Where Review shows an entry, or one message in its conversation. */
export function reviewAddress(entryId: string, message?: string): string {
  const scope = gallerySourceOfEntryId(entryId)?.key ?? "community";
  const at = message ? `&message=${encodeURIComponent(message)}` : "";
  return `/review?scope=${scope}&id=${encodeURIComponent(entryId)}${at}`;
}

/** A version's public open issues, comments and passes: what a card counts. */
export interface FeedbackCounts {
  issues: number;
  comments: number;
  passes: number;
}

/**
 * What a card counts of a drawing's feedback on one version, by the
 * server's rule: public reviews only, and issues while open.
 */
export function feedbackCounts(
  items: readonly ShownReview[],
  revision: string,
): FeedbackCounts {
  const count = (kind: ShownReview["kind"]) =>
    items.filter(
      (item) =>
        item.revision === revision &&
        item.public &&
        !item.deleted &&
        !item.withdrawn &&
        item.kind === kind &&
        !(kind === "issue" && item.resolved),
    ).length;
  return {
    issues: count("issue"),
    comments: count("comment"),
    passes: count("pass"),
  };
}

export const REVIEW_SORTS = [
  "Original",
  "Newest",
  "Most liked",
  "Open issues",
  "Least reviewed",
  "Random",
] as const;
export type ReviewSort = Lowercase<(typeof REVIEW_SORTS)[number]>;
export type NetlistFilter = "any" | "with" | "without";

/** One card of GET /api/gallery/review/<scope>/queue, with its store. */
export interface ReviewCard extends FeedbackCounts {
  createdAt?: string;
  netlistable?: boolean | undefined;
  id: string;
  /** The store it came from: `community` or a dataset's key. */
  scope: string;
  name: string;
  author: string;
  /** Who fixed a dataset's drawing: a second byline. */
  fixedBy?: string[];
  previewRevision: string;
  components: number;
  /** Unknown until the queue confirms the selected revision. */
  reviews: number | null;
  /** Its Gallery tags, which the sidebar's Tags narrow the list by. */
  tags: string[];
  /** Its concepts (#2751), which the same tree as the Gallery's narrows by. */
  classification?: GalleryEntryConcepts;
  likes: number;
  likedByViewer: boolean;
  mine: ShownReview | null;
  /** The reader's own drawing: theirs to look at, as others review it. */
  own?: boolean;
  /**
   * On the reader's own drawing, what others' reviews of its current version
   * come to: an open issue flags it, a pass with none passes it; absent while
   * nobody has reviewed it.
   */
  outcome?: "passed" | "flagged" | undefined;
  /** A community circuit's reference image, if its author gave one. */
  reference?: { revision: string };
  comparison?: {
    verdict: string;
    category: string;
    detail: string;
    reason: string;
    figureRevision: string;
  };
}

/**
 * The stores /review reads, as its sidebar lists them: the community first,
 * then each dataset whose original figures it sets beside our redraws.
 */
export const REVIEW_STORES = [
  "community",
  ...COMPARISON_SOURCES.map((source) => source.key),
];

/**
 * The drawing a pasted link or id names: `/g/<id>`, a Review link's
 * `id=<id>`, or the id itself; null when it names none.
 */
export function entryIdOf(text: string): string | null {
  const trimmed = text.trim();
  const link = /(?:\/g\/|[?&]id=)([A-Za-z0-9_-]+)/u.exec(trimmed);
  if (link) return link[1]!;
  return /^[A-Za-z0-9_-]+$/u.test(trimmed) ? trimmed : null;
}

/** All sources (the default) includes every store; any other scope is one store. */
export function scopeFromSearch(search: string): string {
  const scope = new URLSearchParams(search).get("scope") ?? "";
  return REVIEW_STORES.includes(scope) ? scope : "all";
}

/**
 * Whether a list starts with only the drawings that have a reference figure:
 * a dataset's all have one, so a reviewer starts on pairs to compare;
 * Community's rarely do, so it starts with every drawing.
 */
export const referencesOnlyByDefault = (scope: string) => scope !== "community";

/** The reference filter as the address sets it (`refs=0`/`refs=1`), else its default. */
export function referencesOnlyFromSearch(search: string): boolean {
  const refs = new URLSearchParams(search).get("refs");
  return refs === "0"
    ? false
    : refs === "1"
      ? true
      : referencesOnlyByDefault(scopeFromSearch(search));
}

/** The author the address narrows the list to (`author=`), if any. */
export function authorFromSearch(search: string): string | null {
  return new URLSearchParams(search).get("author") || null;
}

/**
 * Whether a drawing answers a search: its name, author or id holds the text,
 * or the text is a link naming it.
 */
export function matchesReviewSearch(card: ReviewCard, text: string): boolean {
  const query = text.trim().toLowerCase();
  if (!query) return true;
  if (entryIdOf(text) === card.id) return true;
  return [card.name, card.author, card.id].some((field) =>
    field.toLowerCase().includes(query),
  );
}

/**
 * The people who drew a list's community drawings, most first, then by name.
 * A dataset's drawings carry its byline; its own row above already picks them.
 */
export function reviewAuthors(
  cards: readonly ReviewCard[],
): { author: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const card of cards)
    if (card.author && card.scope === "community")
      counts.set(card.author, (counts.get(card.author) ?? 0) + 1);
  return [...counts]
    .map(([author, count]) => ({ author, count }))
    .sort(
      (left, right) =>
        right.count - left.count || left.author.localeCompare(right.author),
    );
}

/** A drawing with something to compare it with: a figure or a reference. */
export const hasReference = (card: ReviewCard) =>
  Boolean(card.comparison || card.reference);

/**
 * The reader's own drawings (#2129): all of them, those others flagged or
 * passed, or those still without a reference figure, so an author finds
 * what to fix or which figure to add without paging through the rest.
 */
export const MINE_FILTERS = [
  { key: "all", label: "All mine" },
  { key: "flagged", label: "Current open issues" },
  { key: "passed", label: "Passed" },
  { key: "no-reference", label: "No reference" },
] as const;
export type MineFilter = (typeof MINE_FILTERS)[number]["key"];

/** The filter of one's own drawings the address sets (`mine=`), if any. */
export function mineFromSearch(search: string): MineFilter | null {
  const mine = new URLSearchParams(search).get("mine");
  return MINE_FILTERS.find((filter) => filter.key === mine)?.key ?? null;
}

/** Whether a drawing is the reader's own and in that filter. */
export function matchesMine(card: ReviewCard, filter: MineFilter): boolean {
  if (!card.own) return false;
  if (filter === "flagged" || filter === "passed")
    return card.outcome === filter;
  if (filter === "no-reference") return !hasReference(card);
  return true;
}

/** The tags an address narrows the list to (`&tags=a,b`), lowercased. */
/** The concepts the address chooses (`functions=`, …), as the Gallery's link spells them. */
export function conceptsFromSearch(search: string) {
  const params = new URLSearchParams(search);
  const read = (kind: string) =>
    readGalleryConceptIds((params.get(kind) ?? "").split(","));
  return {
    functions: read("functions"),
    implementations: read("implementations"),
    attributes: read("attributes"),
  };
}

export const tagsFromSearch = (search: string) =>
  (new URLSearchParams(search).get("tags") ?? "")
    .split(",")
    .map((tag) => tag.trim().toLowerCase())
    .filter(Boolean);
