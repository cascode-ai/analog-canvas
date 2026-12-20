import { gallerySearchQuery } from "./gallery-search";
/**
 * The Gallery's "show me only…" state, in one shape.
 *
 * It lives in three places at once and this module owns the translation
 * between them: React state while the reader is on the wall, the URL so a
 * link and the Back button carry the same slice, and browser storage so
 * opening a circuit and coming back does not silently widen the wall again.
 * Narrowing by author, by tag and by the marks are all one kind of thing to a
 * reader, so they persist as one thing. The text search is the exception: a
 * link carries it, but storage never keeps it and a reload drops it (#1675),
 * so a returning reader is not left on a wall a forgotten search narrowed.
 */

import { gallerySourceByKey, gallerySourceOfEntryId } from "./gallery-sources";
import { galleryFocusEntryId } from "./gallery-focus";

/** Concept ids as a link or storage spells them; the Worker keeps 64 a kind. */
export function readGalleryConceptIds(values: readonly unknown[]): string[] {
  const ids: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const id = value.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(id) || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length === 64) break;
  }
  return ids;
}

export type GalleryView = "gallery" | "shelf";
export type GalleryTierFilter = "auto" | "verified" | "netlist" | "all";
export type ActiveGalleryTier = "verified" | "netlist" | "all";

export function resolveActiveGalleryTier(
  filters: Pick<GalleryFilterState, "tier" | "netlistable" | "withoutNetlist">,
  effectiveTier: ActiveGalleryTier | undefined,
  totalVerified: number,
): { tieringActive: boolean; activeTier: ActiveGalleryTier } {
  if (filters.netlistable || filters.withoutNetlist) {
    return { tieringActive: false, activeTier: "all" };
  }
  const tieringActive = totalVerified > 0 || filters.tier !== "auto";
  const activeTier: ActiveGalleryTier =
    filters.tier === "auto"
      ? (effectiveTier ?? (totalVerified > 0 ? "verified" : "all"))
      : filters.tier;
  return { tieringActive, activeTier };
}

/**
 * A reason as the link or storage spells it. The taxonomy stays out of this
 * shared module; the Worker ignores a reason it does not know.
 */
function readReason(value: unknown): string | null {
  return typeof value === "string" && /^[a-z][a-z-]{0,39}$/u.test(value)
    ? value
    : null;
}

export interface GalleryFilterState {
  /** Which wall: the community gallery, or the reader's own shelf. */
  view: GalleryView;
  /** Which layer of the 3-tier quality pyramid the wall opens on (#2914). */
  tier: GalleryTierFilter;
  attention: boolean;
  /** One reason Needs attention narrows to; null for every reason. */
  attentionKind: string | null;
  author: string | null;
  /** Stable identity for the selected author; null for legacy links/entries. */
  ownerUserId: string | null;
  /** Custom tags, matched exactly: those that name no concept (#2751). */
  tags: string[];
  /** Concept ids of the taxonomy (#2751): any of a kind, every kind. */
  functions: string[];
  implementations: string[];
  attributes: string[];
  /** Free text over name, author, description and tags. */
  search: string;
  /** Only circuits whose drawing extracts to a netlist. */
  netlistable: boolean;
  /** Only circuits whose drawing does not; never with `netlistable`. */
  withoutNetlist: boolean;
  /** Only circuits whose author gave no reference image (#2129). */
  withoutReference: boolean;
  /** Only circuits wearing the Sim mark: their testbench passes its check. */
  sim: boolean;
  /**
   * How the circuits were made: AI-generated, by hand (community circuits
   * without the AI mark) or redrawn from a reference dataset; null for all.
   */
  ai: "ai" | "human" | "dataset" | null;
  /**
   * Subcomponents extracted from drawn blocks (#2658): only them (`only`),
   * hide them (`hide`), or show both (`null`).
   */
  subcomponents: "only" | "hide" | null;
  /** Only circuits this viewer has liked. */
  liked: boolean;
  /**
   * Sizes by part count, as the taxonomy's range keys (`0-5`, `26-`); any of
   * them matches, and none means every size.
   */
  parts: string[];
  /**
   * The reference dataset the wall shows instead of the community's, by its
   * key (#1510); null for the community wall.
   */
  source: string | null;
  /**
   * Whether the community wall leaves out the reference datasets' circuits
   * it otherwise holds (#1697): `source=community` in a link.
   */
  hideDatasets: boolean;
}

export const GALLERY_FILTERS_KEY = "icm.gallery-filters.v1";

/** Bounds on restored text, so a hand-edited store cannot grow a query. */
const MAX_FILTER_LENGTH = 200;
const MAX_FILTER_TAGS = 256;

/**
 * The narrowing parameters, as distinct from `view`. A link that names one of
 * them is a request for exactly that slice, so it replaces the stored
 * preference outright instead of intersecting with it.
 */
const NARROWING_PARAMS = [
  "author",
  "owner",
  "tags",
  "functions",
  "implementations",
  "attributes",
  "q",
  "netlist",
  "reference",
  "sim",
  "ai",
  "subcomponents",
  "liked",
  "attention",
  "reason",
  "parts",
  "source",
  "tier",
  "verified",
] as const;

export function createDefaultGalleryFilters(): GalleryFilterState {
  return {
    view: "gallery",
    tier: "auto",
    attention: false,
    attentionKind: null,
    author: null,
    ownerUserId: null,
    tags: [],
    functions: [],
    implementations: [],
    attributes: [],
    search: "",
    netlistable: false,
    withoutNetlist: false,
    withoutReference: false,
    sim: false,
    ai: null,
    subcomponents: null,
    liked: false,
    parts: [],
    source: null,
    hideDatasets: false,
  };
}

/**
 * Whether the server does the narrowing. The text query is answered in the
 * browser over what has loaded, so it never speaks for the wall's total.
 */
export function galleryFiltersNarrowQuery(
  filters: GalleryFilterState,
): boolean {
  return (
    filters.author !== null ||
    filters.ownerUserId !== null ||
    filters.tags.length > 0 ||
    filters.functions.length > 0 ||
    filters.implementations.length > 0 ||
    filters.attributes.length > 0 ||
    filters.netlistable ||
    filters.withoutNetlist ||
    filters.withoutReference ||
    filters.sim ||
    filters.ai !== null ||
    filters.subcomponents !== null ||
    filters.liked ||
    filters.attention ||
    filters.parts.length > 0
  );
}

/** "1", "0" or "dataset" in a link, the side's name in storage. */
function readAi(value: unknown): "ai" | "human" | "dataset" | null {
  return value === "1" || value === "ai"
    ? "ai"
    : value === "0" || value === "human"
      ? "human"
      : value === "dataset"
        ? "dataset"
        : null;
}

/** "1" or "0" in a link, "only" or "hide" in storage (#2658). */
function readSubcomponents(value: unknown): "only" | "hide" | null {
  return value === "1" || value === "only"
    ? "only"
    : value === "0" || value === "hide"
      ? "hide"
      : null;
}

function readTier(value: unknown): GalleryTierFilter {
  return value === "verified" || value === "netlist" || value === "all"
    ? value
    : "auto";
}

/** Size keys as a link or storage spells them; the Worker ignores unknown ones. */
function boundedParts(values: readonly unknown[]): string[] {
  const parts: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !/^\d{1,4}-\d{0,4}$/u.test(value))
      continue;
    if (!parts.includes(value)) parts.push(value);
    if (parts.length === 16) break;
  }
  return parts;
}

function boundedTags(values: readonly unknown[]): string[] {
  const tags: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const tag = value.trim().slice(0, MAX_FILTER_LENGTH);
    if (tag.length === 0 || tags.includes(tag)) continue;
    tags.push(tag);
    if (tags.length === MAX_FILTER_TAGS) break;
  }
  return tags;
}

export function parseGalleryFilterQuery(search: string): {
  filters: GalleryFilterState;
  /** The URL names at least one narrowing parameter. */
  narrowed: boolean;
  /** The URL names the wall, so the stored wall must not override it. */
  namesView: boolean;
} {
  const params = new URLSearchParams(search);
  const author = params.get("author")?.trim() ?? "";
  const ownerUserId = params.get("owner")?.trim() ?? "";
  return {
    filters: {
      view: params.get("view") === "shelf" ? "shelf" : "gallery",
      tier:
        params.get("verified") === "1"
          ? "verified"
          : readTier(params.get("tier")),
      author: author.length > 0 ? author.slice(0, MAX_FILTER_LENGTH) : null,
      ownerUserId:
        ownerUserId.length > 0 ? ownerUserId.slice(0, MAX_FILTER_LENGTH) : null,
      tags: boundedTags((params.get("tags") ?? "").split(",")),
      functions: readGalleryConceptIds(
        (params.get("functions") ?? "").split(","),
      ),
      implementations: readGalleryConceptIds(
        (params.get("implementations") ?? "").split(","),
      ),
      attributes: readGalleryConceptIds(
        (params.get("attributes") ?? "").split(","),
      ),
      search: gallerySearchQuery(params.get("q") ?? ""),
      netlistable: params.get("netlist") === "1",
      withoutNetlist: params.get("netlist") === "0",
      withoutReference: params.get("reference") === "0",
      sim: params.get("sim") === "1",
      ai: readAi(params.get("ai")),
      subcomponents: readSubcomponents(params.get("subcomponents")),
      liked: params.get("liked") === "1",
      attention: params.get("attention") === "1",
      attentionKind:
        params.get("attention") === "1"
          ? readReason(params.get("reason"))
          : null,
      parts: boundedParts((params.get("parts") ?? "").split(",")),
      source: gallerySourceByKey(params.get("source"))?.key ?? null,
      hideDatasets: params.get("source") === "community",
    },
    narrowed: NARROWING_PARAMS.some((name) => (params.get(name) ?? "") !== ""),
    namesView: params.has("view"),
  };
}

/**
 * The filters written back over a location's own query, leaving every
 * unrelated parameter (a preview seed, a campaign tag) where it was.
 */
export function galleryFilterSearch(
  currentSearch: string,
  filters: GalleryFilterState,
): string {
  const params = new URLSearchParams(currentSearch);
  const set = (name: string, value: string | null): void => {
    if (value) params.set(name, value);
    else params.delete(name);
  };
  set("view", filters.view === "shelf" ? "shelf" : null);
  set("author", filters.author);
  set("owner", filters.ownerUserId);
  set("tags", filters.tags.length > 0 ? filters.tags.join(",") : null);
  for (const kind of ["functions", "implementations", "attributes"] as const)
    set(kind, filters[kind].length > 0 ? filters[kind].join(",") : null);
  set("q", gallerySearchQuery(filters.search) || null);
  set(
    "netlist",
    filters.netlistable ? "1" : filters.withoutNetlist ? "0" : null,
  );
  set("reference", filters.withoutReference ? "0" : null);
  set("sim", filters.sim ? "1" : null);
  set(
    "ai",
    filters.ai === "ai"
      ? "1"
      : filters.ai === "human"
        ? "0"
        : filters.ai === "dataset"
          ? "dataset"
          : null,
  );
  set(
    "subcomponents",
    filters.subcomponents === "only"
      ? "1"
      : filters.subcomponents === "hide"
        ? "0"
        : null,
  );
  set("liked", filters.liked ? "1" : null);
  // Category filtering was retired in favor of one tag vocabulary. Remove
  // old links instead of preserving a parameter the Gallery no longer reads.
  params.delete("category");
  set("attention", filters.attention ? "1" : null);
  set("reason", filters.attention ? filters.attentionKind : null);
  set("parts", filters.parts.length > 0 ? filters.parts.join(",") : null);
  set("source", filters.source ?? (filters.hideDatasets ? "community" : null));
  set("tier", filters.tier !== "auto" ? filters.tier : null);
  params.delete("verified");
  const query = params.toString();
  return query.length > 0 ? `?${query}` : "";
}

/**
 * The preference as browser storage keeps it: every filter but the search and
 * the netlist side. A reload clears both and returns to the stored tier; only
 * a link (or Back to one) narrows to one netlist side.
 */
export function storedGalleryFilters(filters: GalleryFilterState): string {
  const {
    search: _search,
    netlistable: _netlistable,
    withoutNetlist: _withoutNetlist,
    ...kept
  } = filters;
  return JSON.stringify(kept);
}

/**
 * A reloaded location's query: without the text search and the netlist side,
 * which a reload never keeps, every other parameter kept.
 */
function withoutReloadCleared(search: string): string {
  const params = new URLSearchParams(search);
  params.delete("q");
  params.delete("netlist");
  return params.toString();
}

/** A stored preference, or null when there is nothing legible to restore. */
export function parseStoredGalleryFilters(
  raw: string | null,
): GalleryFilterState | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const author = typeof record.author === "string" ? record.author.trim() : "";
  const ownerUserId =
    typeof record.ownerUserId === "string" ? record.ownerUserId.trim() : "";
  return {
    view: record.view === "shelf" ? "shelf" : "gallery",
    tier: readTier(record.tier),
    author: author.length > 0 ? author.slice(0, MAX_FILTER_LENGTH) : null,
    ownerUserId:
      ownerUserId.length > 0 ? ownerUserId.slice(0, MAX_FILTER_LENGTH) : null,
    tags: boundedTags(Array.isArray(record.tags) ? record.tags : []),
    functions: readGalleryConceptIds(
      Array.isArray(record.functions) ? record.functions : [],
    ),
    implementations: readGalleryConceptIds(
      Array.isArray(record.implementations) ? record.implementations : [],
    ),
    attributes: readGalleryConceptIds(
      Array.isArray(record.attributes) ? record.attributes : [],
    ),
    // An older store kept the search and the netlist side; neither is
    // restored (#1675).
    search: "",
    netlistable: false,
    withoutNetlist: false,
    withoutReference: record.withoutReference === true,
    sim: record.sim === true,
    ai: readAi(record.ai),
    subcomponents: readSubcomponents(record.subcomponents),
    liked: record.liked === true,
    attention: record.attention === true,
    attentionKind:
      record.attention === true ? readReason(record.attentionKind) : null,
    parts: boundedParts(Array.isArray(record.parts) ? record.parts : []),
    source:
      typeof record.source === "string"
        ? (gallerySourceByKey(record.source)?.key ?? null)
        : null,
    hideDatasets: record.hideDatasets === true,
  };
}

/** Where a page learns how it was loaded: `performance`, in a browser. */
interface NavigationTimingSource {
  getEntriesByType(type: "navigation"): readonly unknown[];
}

/**
 * Whether this page load is the reader reloading it, as Navigation Timing
 * tells; a browser that cannot say is taken as a fresh visit. It stays true
 * for the document's life, which is safe because the wall (GalleryFeed)
 * mounts once per document: the path picks the page once, with no client
 * routing back to the wall.
 */
export function isPageReload(
  timing: NavigationTimingSource | undefined = globalThis.performance as
    Performance | undefined,
): boolean {
  try {
    const [entry] = timing?.getEntriesByType("navigation") ?? [];
    return (entry as { type?: unknown } | undefined)?.type === "reload";
  } catch {
    return false;
  }
}

/**
 * The filters the wall opens with. A link that narrows the wall wins outright
 * — it is somebody's request for that slice — and otherwise the reader's own
 * last choice is restored, including the empty one they cleared on purpose.
 * A link to one circuit (`?entry=`) asks for the whole wall, where that
 * circuit is sure to be. A reload opens unsearched (#1675) and returns to the
 * stored tier: the address's `q` and `netlist` are read as absent, and every
 * other choice it names stands.
 */
export function resolveGalleryFilters(
  search: string,
  storedRaw: string | null,
  { reload = false }: { reload?: boolean } = {},
): GalleryFilterState {
  const { filters, narrowed, namesView } = parseGalleryFilterQuery(
    reload ? withoutReloadCleared(search) : search,
  );
  const stored = parseStoredGalleryFilters(storedRaw);
  const focused = galleryFocusEntryId(search);
  // A linked circuit of a reference dataset opens that dataset's wall.
  if (focused)
    return {
      ...filters,
      source: gallerySourceOfEntryId(focused)?.key ?? null,
    };
  if (narrowed || !stored) return filters;
  return { ...stored, view: namesView ? filters.view : stored.view };
}
