import { GALLERY_READER_HEADER } from "./gallery-reader-scope";
import { gallerySearchQuery, type GalleryDiscovery } from "./gallery-search";
import { GALLERY_PINNED_LIMIT } from "./gallery-presentation-order";
import type { GalleryOrder } from "./gallery-order";
import type { GalleryEntryConcepts } from "./gallery-concept-selection";
import type { GalleryCardFields } from "../../../worker/gallery-card";
import type { GalleryAttention } from "../../../worker/gallery-curation";
import {
  isRequestFailure,
  OFFLINE_FAILURE,
  requestFailureOf,
  UNREADABLE_REPLY,
  type RequestFailure,
} from "./request-failure";
import type { GalleryHiddenReadings } from "./gallery-hidden-readings";

export { localhostExamplesEnabled } from "./gallery-source";

const GALLERY_CHANGE_CHANNEL = "analog-canvas-gallery-change-v1";

export interface GalleryChange {
  entryId: string;
  previewRevision?: string;
  pinned?: boolean;
  pinnedAt?: string | null;
  highlighted?: boolean;
  verified?: boolean;
  rereadPresentation?: "pinned" | "highlighted" | "verified";
  /**
   * The entry's card as its writer now answers it, after a maintainer hid or
   * showed readings. This tab only; another tab reads the wall again.
   */
  readings?: Pick<GalleryFeedEntry, "card" | "cardReadings" | "hiddenReadings">;
}

interface GalleryChangeMessage extends GalleryChange {
  type: "gallery-changed";
  sourceId: string;
}

const SOURCE_ID = import.meta.env?.ICM_DESKTOP
  ? ""
  : typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random()}`;

function validPreviewRevision(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function galleryChangeOf(
  value: unknown,
): { change: GalleryChange; sourceId: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const message = value as Partial<GalleryChangeMessage>;
  if (message.type !== "gallery-changed") return null;
  if (typeof message.sourceId !== "string") return null;
  if (typeof message.entryId !== "string" || message.entryId.length === 0) {
    return null;
  }
  if (
    message.previewRevision !== undefined &&
    !validPreviewRevision(message.previewRevision)
  ) {
    return null;
  }
  return {
    sourceId: message.sourceId,
    change: {
      entryId: message.entryId,
      ...(typeof message.pinned === "boolean"
        ? { pinned: message.pinned }
        : {}),
      ...(typeof message.highlighted === "boolean"
        ? { highlighted: message.highlighted }
        : {}),
      ...(typeof message.verified === "boolean"
        ? { verified: message.verified }
        : {}),
      ...(message.rereadPresentation === "pinned" ||
      message.rereadPresentation === "highlighted" ||
      message.rereadPresentation === "verified"
        ? { rereadPresentation: message.rereadPresentation }
        : {}),
      ...(message.previewRevision === undefined
        ? {}
        : { previewRevision: message.previewRevision }),
    },
  };
}

/** One immutable address for each stored rendering of a Gallery entry. */
export function galleryPreviewUrl(
  entryId: string,
  previewRevision?: string,
): string {
  const path = `/api/gallery/${entryId}/preview.svg`;
  return validPreviewRevision(previewRevision)
    ? `${path}?v=${encodeURIComponent(previewRevision)}&render=formula-label-v5`
    : path;
}

/** How many of the first page's previews start before the wall renders. */
export const WARMED_GALLERY_PREVIEWS = 8;

/**
 * Start the first tiles' previews as soon as the landing page's first page
 * answers (#1590), beside the wall's own code, instead of after the wall has
 * rendered them; the tiles then draw from the browser's cache.
 */
export function warmGalleryPreviews(
  result: GalleryFeedResult,
  load: (url: string) => void = (url) => {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
  },
): void {
  if (isRequestFailure(result)) return;
  for (const entry of result.entries.slice(0, WARMED_GALLERY_PREVIEWS))
    load(galleryPreviewUrl(entry.id, entry.previewRevision));
}

/**
 * Warm the publisher's browser cache without delaying the completed publish.
 * A missing revision means an older server is still active during a rollout;
 * its mutable URL must not be prefetched as though it were immutable.
 */
export async function primeGalleryPreview(
  entryId: string,
  previewRevision: string | undefined,
  fetchLike: typeof fetch = fetch,
): Promise<void> {
  if (!validPreviewRevision(previewRevision)) return;
  try {
    const response = await fetchLike(
      galleryPreviewUrl(entryId, previewRevision),
      {
        credentials: "same-origin",
        cache: "reload",
      },
    );
    if (response.ok) await response.arrayBuffer();
  } catch {
    // Publishing already succeeded; cache warming must never turn that into an
    // apparent failure. The Gallery's <img> will retry the same URL normally.
  }
}

/** Tell other same-origin tabs that their no-store Gallery list is stale. */
export function announceGalleryChange(
  change: GalleryChange,
  includeCurrent = false,
): void {
  if (typeof BroadcastChannel === "undefined" || !change.entryId) return;
  try {
    const channel = new BroadcastChannel(GALLERY_CHANGE_CHANNEL);
    channel.postMessage({
      type: "gallery-changed",
      sourceId: includeCurrent ? "" : SOURCE_ID,
      ...change,
    });
    channel.close();
  } catch {
    // Focus/visibility refresh remains the fallback in unsupported contexts.
  }
}

/**
 * Refresh on a local publication message and whenever this tab becomes the
 * active view again. Remote visitors are intentionally not polled.
 */
export function subscribeGalleryRefresh(
  listener: (change: GalleryChange | null) => void,
): () => void {
  let channel: BroadcastChannel | null = null;
  const onMessage = (event: MessageEvent<unknown>) => {
    const message = galleryChangeOf(event.data);
    if (message && message.sourceId !== SOURCE_ID) listener(message.change);
  };
  try {
    if (typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel(GALLERY_CHANGE_CHANNEL);
      channel.addEventListener("message", onMessage);
    }
  } catch {
    channel = null;
  }

  let activationTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleActivationRefresh = () => {
    if (activationTimer !== null) return;
    activationTimer = setTimeout(() => {
      activationTimer = null;
      listener(null);
    }, 50);
  };
  const onFocus = () => scheduleActivationRefresh();
  const onVisible = () => {
    if (document.visibilityState === "visible") scheduleActivationRefresh();
  };
  if (typeof window !== "undefined") window.addEventListener("focus", onFocus);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisible);
  }

  return () => {
    if (activationTimer !== null) clearTimeout(activationTimer);
    channel?.removeEventListener("message", onMessage);
    channel?.close();
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", onFocus);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisible);
    }
  };
}

/**
 * The community feed's data layer, shared by every surface that shows the
 * Gallery: the wall itself and the panel docked beside the canvas. It lives
 * here rather than in either component so the two cannot drift — a circuit
 * that a search finds on the wall must be found by the same search in the
 * panel, or people reasonably conclude the software is broken.
 */

/** Minimal link to a related parent or subcomponent entry (#2658). */
export interface GalleryRelatedEntry {
  id: string;
  name: string;
}

export interface GalleryFeedEntry
  extends GalleryCardFields, Partial<GalleryDiscovery> {
  reuseCount?: number;
  publicationRevision?: number;
  revisionId?: string;
  /** When a maintainer pinned it; the wall shows it first (#2758). */
  pinnedAt?: string;
  highlighted?: boolean;
  /** Human maintainer-verified clean schematic (#2914). */
  verified?: boolean;
  /** Card readings a maintainer hid; the card already leaves them out. */
  hiddenReadings?: GalleryHiddenReadings;
  curationRevision?: number;
  attention?: GalleryAttention;
  assessedPreviewRevision?: string;
  id: string;
  name: string;
  author: string;
  /** Stable identity for contributor filtering; absent on an older API. */
  ownerUserId?: string | null;
  /** Who fixed a dataset's drawing, first first: a second byline. */
  fixedBy?: string[];
  description: string;
  createdAt: string;
  /** Absent only while a newer client is rolling out against an older API. */
  previewRevision?: string;
  /** Intrinsic SVG viewBox size, used to reserve the tile before image load. */
  previewWidth?: number;
  previewHeight?: number;
  schemaVersion: number;
  tags?: string[];
  /**
   * The concept group of each tag spelled as an alias, resolved by the
   * server (#2756): the first paint groups only canonical tags.
   */
  tagGroups?: Record<string, string>;
  /**
   * Each tag naming a concept its classification holds, with the concept's
   * id and canonical tag (#2751): the card shows that name and filters by
   * the concept.
   */
  tagConcepts?: Record<string, { id: string; tag: string }>;
  /**
   * Its effective classification (#2756): concept ids, and whether its
   * function came from its tags or the platform.
   */
  classification?: GalleryEntryConcepts & {
    group?: string | null;
    provenance?: "tags" | "platform" | "platform-reviewed";
  };
  /** Why it answers a search when only a tag, its description or byline does (#2751). */
  matchReason?:
    | { field: "tag"; tag: string }
    | { field: "description" | "author" | "details" };
  /**
   * Whether the circuit extracts to a design netlist. A mark of extra
   * completeness, never a gate — a schematic is allowed to be abbreviated,
   * and one without this is listed exactly like one with it.
   */
  netlistable?: boolean;
  /** The publisher says an AI made it; absent otherwise. */
  aiGenerated?: boolean;
  /** Parts the top Cell draws; absent until the Worker has counted it. */
  componentCount?: number;
  /**
   * The saved run of this version passed all declared checks. The Worker applies publication visibility.
   */
  simVerified?: boolean;
  publicSimulation?: boolean;
  hasSimulationMaterials?: boolean;
  /** Its author gave a reference image, the figure it was drawn from (#2129). */
  hasReference?: boolean;
  /** Parent circuit id when this entry is a subcomponent of a drawn block (#2658). */
  parentEntryId?: string;
  /** Parent circuit link when this entry is a public subcomponent (#2658). */
  parentEntry?: GalleryRelatedEntry;
  /** Public subcomponents extracted from this circuit (returned on entry reads). */
  subcomponents?: GalleryRelatedEntry[];
  /** Number of public subcomponents extracted from this circuit (returned on wall reads). */
  subcomponentCount?: number;
  likes?: number;
  /** Browsers that viewed it since counting began, once a day each (#3095). */
  views?: number;
  likedByViewer?: boolean;
  /** The current version's open issues and comments; omitted when none. */
  feedback?: { issues: number; comments: number };
}

export interface GalleryQuickFilterCounts {
  attention: number;
  netlistable: number;
  liked: number;
  /**
   * The other sides of the two pairs, each counted, like `netlistable`, with
   * its own pair's choice left out, so choosing either side says what it
   * would show. Absent from a Worker that predates them.
   */
  withoutNetlist?: number;
  ai?: number;
  /** The community's circuits without the AI mark. */
  human?: number;
  /** Circuits redrawn from reference datasets (#1697), the third side. */
  datasets?: number;
  /** Subcomponents extracted from drawn blocks (#2658). */
  subcomponents?: number;
  /** Top-level circuits (not subcomponents) (#2658). */
  topLevel?: number;
  /** Circuits whose author gave no reference image (#2129). */
  withoutReference?: number;
  /**
   * Circuits whose passing Sim mark this reader can see.
   */
  sim?: number;
  /** Human-verified circuits matching all other active filters (#2914). */
  verified?: number;
  /** Verified + netlist-ready circuits matching all other active filters (#2914). */
  netlistTier?: number;
  /** All public circuits matching all other active filters (#2914). */
  allTiers?: number;
  /** Unfiltered public verified circuits across the active store scope (#2914). */
  totalVerified?: number;
  /** Entries under Needs attention per reason; only with that filter on. */
  attentionKinds?: Record<string, number>;
  /**
   * Entries per size in parts, with every other filter applied, so each
   * size says what choosing it would show.
   */
  componentRanges?: Record<string, number>;
}

export const GALLERY_READER_CHANGED: RequestFailure = {
  failure: "server-error",
  message: "The Gallery session changed. Reload to see the current wall.",
};

export interface GalleryFeedPage {
  readerScope?: string;
  entries: GalleryFeedEntry[];
  nextCursor: string | null;
  partialPins?: true;
  /** Whole filtered wall's size; null on cursor pages or older API replies. */
  total: number | null;
  /** Counts across the filtered wall, before pagination, scoped to this viewer. */
  filterCounts?: GalleryQuickFilterCounts;
  /** Contributors to the filtered wall, before pagination. */
  authors?: GalleryAuthorOption[];
  /**
   * The community wall's circuits from each reference dataset (#1697), by
   * dataset key, before pagination: the rest are the community's.
   */
  sources?: Record<string, number>;
  /**
   * The search the server applied, echoed: then entries, totals and counts
   * are its answer. Absent, the server did not search.
   */
  search?: string;
  /** The quality tier the server resolved for this wall (#2914). */
  effectiveTier?: "verified" | "netlist" | "all";
}

/** A page, or what the read failed on. */
export type GalleryFeedResult = GalleryFeedPage | RequestFailure;

export interface GalleryFeedState {
  readerScope?: string;
  status: "loading" | "ready" | "unavailable";
  /** Why the wall is unavailable, or why its next page did not load. */
  failure?: string | undefined;
  /** Ordinary pages in API order, including entries also in the wall's head. */
  pages: GalleryFeedEntry[][];
  firstCursor: string | null;
  nextCursor: string | null;
  pinned: GalleryFeedEntry[];
  total: number | null;
  /** Counts across the filtered wall, before pagination, scoped to this viewer. */
  filterCounts?: GalleryQuickFilterCounts;
  /** Contributors to the filtered wall, before pagination. */
  authors?: GalleryAuthorOption[];
  /** Each reference dataset's circuits on the community wall (#1697). */
  sources?: Record<string, number>;
  /** The search the server answered for these entries; "" for none. */
  search?: string;
  /** The quality tier the server resolved for this wall (#2914). */
  effectiveTier?: "verified" | "netlist" | "all";
  linkedEntry?: GalleryFeedEntry | undefined;
}

export interface GalleryWallPage {
  ordinary: GalleryFeedPage;
  pinned: GalleryFeedEntry[];
  incompletePinHead?: true;
}

type GalleryWallResult = GalleryWallPage | RequestFailure;

/** Tag menu entries, newest count first, as the wall's tag bar shows them. */
export interface GalleryTagOption {
  tag: string;
  count: number;
  /** Its concept group, resolved by the server through every alias (#2756). */
  group?: string;
}

export interface GalleryTagGroupOption {
  group: string;
  count: number;
}

/** Circuits under one concept of the taxonomy (#2756). */
export interface GalleryConceptOption {
  id: string;
  count: number;
}

export interface GalleryTagSummary {
  tags: GalleryTagOption[];
  groups: GalleryTagGroupOption[];
  functions?: GalleryConceptOption[];
  implementations?: GalleryConceptOption[];
  attributes?: GalleryConceptOption[];
  /** Circuits with any design attribute. */
  attributed?: number;
}

export interface GalleryLandingPreload {
  feed?: Promise<GalleryWallResult>;
  /** The query the preloaded feed answers; see galleryFeedQueryKey. */
  feedQuery?: string;
  tags: Promise<GalleryTagSummary>;
  /** The filters the preloaded tag counts answer; see galleryTagScope. */
  tagsScope?: string;
  /** The circuit a "View in Gallery" link names, looked up by its id. */
  focus?: { id: string; entry: Promise<GalleryFeedEntry | RequestFailure> };
}

/**
 * One stable key per combination of the filters that narrow tag counts: every
 * filter of the wall's query but its tag choice, which would otherwise zero
 * the tags beside the ones chosen. Taking the wall's own query means a filter
 * added to the wall narrows its tag counts too.
 */
export function galleryTagScope(query: GalleryFeedQuery): string {
  // Counts do not depend on the order the wall is shown in. The server
  // leaves each facet's own choice out of its counts, so the custom tags
  // go along: the concept counts beside them follow them (#2751).
  const { order: _order, seed: _seed, ...counted } = query;
  return galleryFeedParams(counted).toString();
}

/** One public byline and its contribution to the current Gallery results. */
export interface GalleryAuthorOption {
  author: string;
  ownerUserId?: string | null;
  count: number;
}

/** The server filters one wall asks for. */
export interface GalleryFeedQuery {
  /** A reference dataset's wall instead of the community's (#1510). */
  source?: string | null;
  /** The community's circuits alone, without the datasets' (#1697). */
  hideDatasets?: boolean;
  /**
   * Words the server searches public text and technical fields for,
   * before it pages, so an older match comes back on the first page.
   */
  q?: string;
  fields?: readonly string[];
  author?: string | null;
  ownerUserId?: string | null;
  tags?: readonly string[];
  /** Concept ids (#2751): any of a kind, every kind. */
  functions?: readonly string[];
  implementations?: readonly string[];
  attributes?: readonly string[];
  /** Only circuits whose drawing extracts to a netlist. */
  netlistable?: boolean;
  /** Only circuits whose drawing does not. */
  withoutNetlist?: boolean;
  /** Only circuits whose author gave no reference image (#2129). */
  withoutReference?: boolean;
  /** Only circuits wearing the Sim mark. */
  sim?: boolean;
  /** Only AI-generated circuits, those made by hand, or the datasets'. */
  ai?: "ai" | "human" | "dataset" | null;
  /** Only subcomponents (`only`), hide them (`hide`), or show both. */
  subcomponents?: "only" | "hide" | null;
  /** Only circuits the signed-in viewer has liked. */
  liked?: boolean;
  attention?: boolean;
  /** One reason Needs attention narrows to. */
  attentionKind?: string | null;
  /** Sizes by part count; any of them matches. */
  parts?: readonly string[];
  /** Which layer of the 3-tier quality pyramid to load (#2914). */
  tier?: import("./gallery-filters").GalleryTierFilter;
  /** The wall's order (#1615); without one, newest first. */
  order?: GalleryOrder;
  /** The shuffle a random order pages through. */
  seed?: string;
}

/** The entry preload and mounted wall ask for exactly the same slice. */
export function galleryQueryFromFilters(
  {
    view: _view,
    search,
    ...filters
  }: import("./gallery-filters").GalleryFilterState,
  ordering: Pick<GalleryFeedQuery, "order" | "seed">,
): GalleryFeedQuery {
  return {
    ...filters,
    author: filters.ownerUserId ? null : filters.author,
    q: gallerySearchQuery(search),
    ...ordering,
  };
}

function galleryFeedParams(query: GalleryFeedQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (query.source) params.set("source", query.source);
  else if (query.hideDatasets) params.set("source", "community");
  const search = gallerySearchQuery(query.q ?? "");
  if (search) params.set("q", search);
  if (query.fields) params.set("fields", query.fields.join(","));
  if (query.attention) params.set("attention", "1");
  if (query.attention && query.attentionKind)
    params.set("reason", query.attentionKind);
  // An account narrows by its id; its byline then only labels the wall and
  // may be a former one, so it is sent only on its own.
  if (query.author && !query.ownerUserId) params.set("author", query.author);
  if (query.ownerUserId) params.set("owner", query.ownerUserId);
  if (query.tags && query.tags.length > 0) {
    params.set("tags", query.tags.join(","));
  }
  for (const kind of ["functions", "implementations", "attributes"] as const) {
    const ids = query[kind];
    if (ids && ids.length > 0) params.set(kind, ids.join(","));
  }
  if (query.netlistable) params.set("netlistable", "1");
  else if (query.withoutNetlist) params.set("netlistable", "0");
  if (query.withoutReference) params.set("reference", "0");
  if (query.sim) params.set("sim", "1");
  if (query.ai)
    params.set(
      "ai",
      query.ai === "ai" ? "1" : query.ai === "human" ? "0" : "dataset",
    );
  if (query.subcomponents)
    params.set("subcomponents", query.subcomponents === "only" ? "1" : "0");
  if (query.liked) params.set("liked", "1");
  if (query.parts && query.parts.length > 0)
    params.set("parts", query.parts.join(","));
  if (
    query.tier === "verified" ||
    query.tier === "netlist" ||
    query.tier === "all"
  ) {
    params.set("tier", query.tier);
  } else if (
    query.tier === "auto" &&
    !query.netlistable &&
    !query.withoutNetlist
  ) {
    params.set("tier", "auto");
  }
  // The order last, so an unfiltered wall's first page reads as index.html's
  // early request asks for it (galleryEarlyUrls). A search ranks by
  // relevance unless the reader chose an order (#2751): then that order is
  // sent, newest too, and a shuffle is not.
  if (search) {
    if (query.order && query.order !== "random")
      params.set("order", query.order);
  } else {
    if (query.order && query.order !== "newest")
      params.set("order", query.order);
    if (query.order === "random" && query.seed) params.set("seed", query.seed);
  }
  return params;
}

/**
 * One key per first-page request: the landing preload and the wall compare
 * keys, so a preloaded page is reused only for the exact query it answers.
 */
export function galleryFeedQueryKey(query: GalleryFeedQuery): string {
  return galleryFeedParams(query).toString();
}

export async function loadGalleryFeed(
  fetchLike: typeof fetch = fetch,
  options: GalleryFeedQuery & {
    cursor?: string | null;
    limit?: number;
    /** Only the pinned circuits the filters keep, in pin order (#2758). */
    pinned?: boolean;
  } = {},
  accessFailure: "request-error" | "reader-changed" = "request-error",
): Promise<GalleryFeedResult> {
  const params = galleryFeedParams(options);
  if (options.pinned) {
    // Pin order, whatever the wall's: one request for every order.
    params.delete("order");
    params.delete("seed");
    params.set("pinned", "1");
  }
  if (options.cursor) params.set("cursor", options.cursor);
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  const query = params.toString();
  let response: Response;
  try {
    response = await fetchLike(`/api/gallery${query ? `?${query}` : ""}`, {
      credentials: "same-origin",
    });
  } catch {
    return OFFLINE_FAILURE;
  }
  if (
    accessFailure === "reader-changed" &&
    (response.status === 401 || response.status === 403)
  )
    return GALLERY_READER_CHANGED;
  if (!response.ok) return requestFailureOf(response);
  try {
    const payload = (await response.json()) as {
      entries?: GalleryFeedEntry[];
      nextCursor?: unknown;
      partialPins?: unknown;
      total?: unknown;
      search?: unknown;
      effectiveTier?: unknown;
      filterCounts?: GalleryQuickFilterCounts;
      authors?: GalleryAuthorOption[];
      sources?: Record<string, number>;
    };
    const readerScope = response.headers.get(GALLERY_READER_HEADER);
    return {
      ...(readerScope && { readerScope }),
      entries: payload.entries ?? [],
      ...(payload.partialPins === true ? { partialPins: true } : {}),
      nextCursor:
        typeof payload.nextCursor === "string" ? payload.nextCursor : null,
      total: typeof payload.total === "number" ? payload.total : null,
      ...(typeof payload.search === "string" ? { search: payload.search } : {}),
      ...(payload.effectiveTier === "verified" ||
      payload.effectiveTier === "netlist" ||
      payload.effectiveTier === "all"
        ? { effectiveTier: payload.effectiveTier }
        : {}),
      ...(Array.isArray(payload.authors) &&
      payload.authors.every(
        (author) =>
          author &&
          typeof author.author === "string" &&
          (author.ownerUserId == null ||
            typeof author.ownerUserId === "string") &&
          Number.isSafeInteger(author.count) &&
          author.count > 0,
      )
        ? { authors: payload.authors }
        : {}),
      ...(payload.sources &&
      typeof payload.sources === "object" &&
      Object.values(payload.sources).every(
        (count) => Number.isSafeInteger(count) && count >= 0,
      )
        ? { sources: payload.sources }
        : {}),
      ...(payload.filterCounts &&
      (["attention", "netlistable", "liked"] as const).every((key) => {
        const count = payload.filterCounts![key];
        return Number.isSafeInteger(count) && count >= 0;
      })
        ? {
            filterCounts: {
              attention: payload.filterCounts.attention,
              netlistable: payload.filterCounts.netlistable,
              liked: payload.filterCounts.liked,
              ...Object.fromEntries(
                (
                  [
                    "withoutNetlist",
                    "ai",
                    "human",
                    "datasets",
                    "subcomponents",
                    "topLevel",
                    "withoutReference",
                    "sim",
                    "verified",
                    "netlistTier",
                    "allTiers",
                    "totalVerified",
                  ] as const
                ).flatMap((key) => {
                  const count = payload.filterCounts![key];
                  return Number.isSafeInteger(count) && count! >= 0
                    ? [[key, count]]
                    : [];
                }),
              ),
              ...(payload.filterCounts.attentionKinds &&
              typeof payload.filterCounts.attentionKinds === "object" &&
              Object.values(payload.filterCounts.attentionKinds).every(
                (count) => Number.isSafeInteger(count) && count >= 0,
              )
                ? { attentionKinds: payload.filterCounts.attentionKinds }
                : {}),
              ...(payload.filterCounts.componentRanges &&
              typeof payload.filterCounts.componentRanges === "object" &&
              Object.values(payload.filterCounts.componentRanges).every(
                (count) => Number.isSafeInteger(count) && count >= 0,
              )
                ? { componentRanges: payload.filterCounts.componentRanges }
                : {}),
            },
          }
        : {}),
    };
  } catch {
    return UNREADABLE_REPLY;
  }
}

/** Fetch both wall streams together. An older Worker may ignore `pinned=1`. */
export async function loadGalleryWall(
  fetchLike: typeof fetch,
  query: GalleryFeedQuery,
): Promise<GalleryWallResult> {
  const [ordinary, pinned] = await Promise.all([
    loadGalleryFeed(fetchLike, query, "reader-changed"),
    loadGalleryFeed(fetchLike, { ...query, pinned: true }, "reader-changed"),
  ]);
  if (pinned === GALLERY_READER_CHANGED) return pinned;
  if (isRequestFailure(ordinary)) return ordinary;
  if (!isRequestFailure(pinned) && ordinary.readerScope !== pinned.readerScope)
    return GALLERY_READER_CHANGED;
  const head = galleryPinnedEntries(pinned);
  return {
    ordinary,
    pinned: head ?? [],
    ...((!head || (!isRequestFailure(pinned) && pinned.partialPins)) && {
      incompletePinHead: true,
    }),
  };
}

export function galleryPinnedEntries(
  result: GalleryFeedResult,
): GalleryFeedEntry[] | undefined {
  if (isRequestFailure(result) || result.nextCursor !== null) return undefined;
  return result.entries
    .filter(({ pinnedAt }) => pinnedAt)
    .slice(0, GALLERY_PINNED_LIMIT);
}

/** Render the head, then the linked circuit, followed by the ordinary pages. */
export function galleryWallEntries(
  wall: Pick<GalleryFeedState, "pinned" | "linkedEntry" | "pages">,
): GalleryFeedEntry[] {
  const seen = new Set<string>();
  return [
    ...wall.pinned,
    ...(wall.linkedEntry ? [wall.linkedEntry] : []),
    ...wall.pages.flat(),
  ].filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** A linked circuit the public wall does not hold. */
export const GALLERY_ENTRY_MISSING: RequestFailure = {
  failure: "not-found",
  message: "That circuit is not on the wall. It may have been removed.",
};

/**
 * One circuit on the public wall, found by its id: what a "View in Gallery"
 * link shows at once, however far down the wall it would sit. Only a circuit
 * not on the public wall (withdrawn, rejected, unknown) reads as missing;
 * any other failure says what it was. It asks for the tile only.
 */
export async function loadGalleryEntry(
  fetchLike: typeof fetch,
  id: string,
): Promise<GalleryFeedEntry | RequestFailure> {
  let response: Response;
  try {
    response = await fetchLike(
      `/api/gallery/${encodeURIComponent(id)}?summary=1`,
      { credentials: "same-origin" },
    );
  } catch {
    return OFFLINE_FAILURE;
  }
  if (response.status === 404) return GALLERY_ENTRY_MISSING;
  if (!response.ok) return requestFailureOf(response);
  const payload = (await response.json().catch(() => null)) as {
    entry?: GalleryFeedEntry;
    status?: string;
  } | null;
  if (!payload) return UNREADABLE_REPLY;
  return payload.status === "public" && payload.entry?.id === id
    ? payload.entry
    : GALLERY_ENTRY_MISSING;
}

/** The grouped tag menu. An unreachable worker leaves the menu empty. */
export async function loadGalleryTagSummary(
  fetchLike: typeof fetch = fetch,
  options: GalleryFeedQuery = {},
): Promise<GalleryTagSummary> {
  try {
    const scope = galleryTagScope(options);
    const response = await fetchLike(
      `/api/gallery/tags${scope ? `?${scope}` : ""}`,
      {
        credentials: "same-origin",
      },
    );
    if (!response.ok) return { tags: [], groups: [] };
    const payload = (await response.json()) as Partial<GalleryTagSummary> & {
      tagGroups?: Record<string, string>;
    };
    const tagGroups = payload.tagGroups ?? {};
    return {
      tags: (payload.tags ?? []).map((option) => {
        const group = tagGroups[option.tag];
        return group ? { ...option, group } : option;
      }),
      groups: payload.groups ?? [],
      functions: payload.functions ?? [],
      implementations: payload.implementations ?? [],
      attributes: payload.attributes ?? [],
      ...(typeof payload.attributed === "number"
        ? { attributed: payload.attributed }
        : {}),
    };
  } catch {
    return { tags: [], groups: [] };
  }
}

/** Only the first ordinary page can anchor its loaded continuation. */
export function withRefreshedPage(
  prior: GalleryFeedState | undefined,
  { ordinary, pinned, incompletePinHead }: GalleryWallPage,
): GalleryFeedState {
  const { entries, nextCursor, ...counts } = ordinary;
  const previous =
    prior?.readerScope === ordinary.readerScope ? prior : undefined;
  if (incompletePinHead && previous) pinned = previous.pinned;
  const first = previous?.pages[0];
  const anchored =
    previous &&
    first?.length === entries.length &&
    nextCursor === previous.firstCursor &&
    first.every(({ id }, index) => id === entries[index]?.id);
  const linked =
    pinned.find(({ id }) => id === previous?.linkedEntry?.id) ??
    entries.find(({ id }) => id === previous?.linkedEntry?.id) ??
    previous?.linkedEntry;
  return {
    ...counts,
    status: "ready",
    pages: anchored ? [entries, ...previous.pages.slice(1)] : [entries],
    firstCursor: nextCursor,
    nextCursor: anchored ? previous.nextCursor : nextCursor,
    pinned,
    linkedEntry: linked,
  };
}

/**
 * The wall's size in words, said only when the server has said it: a
 * pre-totals API or a still-loading feed renders nothing rather than a guess.
 * "Filtered" names the server-side narrowing (author, tags); "match" belongs
 * to the text query, whose clause counts VISIBLE entries and says "so far"
 * until the feed is exhausted.
 */
export function galleryCountLabel(
  total: number | null,
  options: {
    filtered?: boolean;
    search?: { visible: number; settled: boolean } | null;
    /** The server answered the search: the total is its matches. */
    searched?: boolean;
  } = {},
): string | null {
  if (total === null) return null;
  const noun = total === 1 ? "circuit" : "circuits";
  if (options.searched) return `${total.toLocaleString()} matching ${noun}`;
  const base = `${total.toLocaleString()} ${
    options.filtered ? `filtered ${noun}` : noun
  }`;
  const search = options.search ?? null;
  const clause = search
    ? ` · ${search.visible} ${search.visible === 1 ? "match" : "matches"}${
        search.settled ? "" : " so far"
      }`
    : "";
  return `${base}${clause}`;
}
