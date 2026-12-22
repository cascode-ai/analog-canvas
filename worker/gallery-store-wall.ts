import { reuseCounts } from "./gallery-store-credit";
import { discoveryOf } from "./gallery-store-discovery";
import { AI_SEATS } from "./auth";
// The public wall: its feed and filters, search, the counts beside them, the
// catalog, contributors, the Owner's Data tab, and likes.

import {
  GALLERY_COMPONENT_RANGES,
  componentRangeSql,
  requestedComponentRanges,
} from "./gallery-components";
import {
  authorStats,
  countAuthorTransistors,
  CURRENT_TRANSISTORS,
} from "./gallery-store-stats";
import { GALLERY_ISSUE_KINDS } from "./gallery-curation";
import { publicCard } from "./gallery-store-card";
import { HAS_TESTBENCH } from "./gallery-testbench";
import { GALLERY_PINNED_LIMIT } from "../apps/editor/src/gallery-presentation-order";
import { CARD_VIEWS } from "./gallery-store-views";
import {
  validGalleryFields,
  gallerySearchQuery,
} from "../apps/editor/src/gallery-search";
import {
  type EntrySummaryRow,
  type SqlStorage,
  classificationOf,
  sanitizeGalleryTags,
  summaryOf,
  unwrapTags,
} from "./gallery-store";
import { SIMULATION_CHECK_PASSES_INDEXED } from "./gallery-store-simulation-checks";
import { fixersOf } from "./gallery-store-fixes";
import { feedbackCountsOf } from "./gallery-store-reviews";
import {
  parentEntriesOf,
  subcomponentsByParentOf,
} from "./gallery-store-entries";
import { GalleryRevisionCache } from "./gallery-store-wall-cache";
import {
  conceptCondition,
  conceptCounts,
  GALLERY_CONCEPT_FILTERS,
  type GalleryConceptFilter,
  CLASSIFICATION_COLUMNS,
} from "./gallery-store-classification";
import {
  GALLERY_CONCEPTS,
  galleryConceptKeys,
  galleryTagGroupOf,
  requestedGalleryConcepts,
} from "../apps/editor/src/gallery-concepts";
import {
  GALLERY_ORIGIN_TAGS,
  galleryOriginTagMark,
} from "../apps/editor/src/gallery-origin-tags";
import { ANY_CUSTOM_TAG } from "../apps/editor/src/gallery-tag-label";
import {
  gallerySearchPlan,
  rankGalleryEntry,
  type GalleryMatchReason,
  type GallerySearchPlan,
} from "./gallery-search-rank";

const GALLERY_DEFAULT_LIST_LIMIT = 30;
const GALLERY_MAX_LIST_LIMIT = 60;

// Concept matches supply IDs. A primary-key probe for each match walks
// past the Project and SVG to reach the fields used by the filters.
const WALL_METADATA =
  "gallery_entries e INDEXED BY idx_gallery_entries_feed_stats_wall";

/** The search a feed request asks, if any. */
export function requestedSearch(body: Record<string, unknown>): string | null {
  return typeof body.q === "string" ? gallerySearchQuery(body.q) || null : null;
}

/** Every name a tag that is not Custom & legacy can have, as tags compare. */
const NAMED_TAG_KEYS = JSON.stringify([
  ...GALLERY_CONCEPTS.flatMap(galleryConceptKeys),
  ...GALLERY_ORIGIN_TAGS.map((tag) => tag.replace(/[ -]/gu, "")),
]);

/** The tags a request filters by, and whether any custom tag will do (#3176). */
function requestedTags(body: Record<string, unknown>): {
  tags: string[];
  anyCustom: boolean;
} {
  const asked: unknown[] = Array.isArray(body.tags) ? body.tags : [];
  return {
    tags: sanitizeGalleryTags(
      asked.filter((tag) => tag !== ANY_CUSTOM_TAG),
      256,
    ),
    anyCustom: asked.includes(ANY_CUSTOM_TAG),
  };
}

/** An entry whose curation asks its author to look again. */
const NEEDS_ATTENTION =
  "json_extract(CASE WHEN e.curation_json = '' THEN '{}' ELSE e.curation_json END, '$.attention.status') = 'needs-attention'";
/** An entry its author gave a reference image (#2129). */
const HAS_REFERENCE =
  "EXISTS (SELECT 1 FROM entry_references r WHERE r.entry_id = e.id)";
/** The findings of an entry's attention, one row each, for json_each. */
const ATTENTION_ISSUES =
  "json_each(CASE WHEN e.curation_json = '' THEN '{}' ELSE e.curation_json END, '$.attention.issues')";

/** The attention reason a request narrows to, when it names a known one. */
function requestedAttentionKind(body: Record<string, unknown>): string | null {
  return body.attention === true &&
    typeof body.attentionKind === "string" &&
    GALLERY_ISSUE_KINDS.includes(body.attentionKind)
    ? body.attentionKind
    : null;
}

/**
 * One thumb per account, and pressing it again takes it back. One of the
 * Owner's accounts gives one heart more with each press instead, so a circuit
 * it finds especially good weighs more on the wall; `take` takes one back,
 * the last one taking the like away. The entry has to exist and be public: a
 * like is not a way to discover a withdrawn one.
 */
export function toggleLike(
  sql: SqlStorage,
  id: string,
  userId: string,
  at: string,
  { owner = false, take = false }: { owner?: boolean; take?: boolean } = {},
): Response {
  const entry = sql
    .exec<{ status: string }>(
      "SELECT status FROM gallery_entries WHERE id = ?",
      id,
    )
    .toArray()[0];
  if (!entry || entry.status !== "public") {
    return Response.json({ error: "not-found" }, { status: 404 });
  }
  const hearts =
    sql
      .exec<{ hearts: number }>(
        "SELECT hearts FROM gallery_likes WHERE entry_id = ? AND user_id = ?",
        id,
        userId,
      )
      .toArray()[0]?.hearts ?? 0;
  const next = !owner
    ? Number(hearts === 0)
    : take
      ? Math.max(hearts - 1, 0)
      : hearts + 1;
  if (next === 0 && hearts > 0) {
    sql.exec(
      "DELETE FROM gallery_likes WHERE entry_id = ? AND user_id = ?",
      id,
      userId,
    );
  } else if (next > 0 && hearts === 0) {
    sql.exec(
      "INSERT INTO gallery_likes(entry_id, user_id, liked_at, hearts) VALUES (?, ?, ?, ?)",
      id,
      userId,
      at,
      next,
    );
  } else if (next !== hearts) {
    sql.exec(
      "UPDATE gallery_likes SET hearts = ? WHERE entry_id = ? AND user_id = ?",
      next,
      id,
      userId,
    );
  }
  const likes =
    sql
      .exec<{
        count: number;
      }>(
        "SELECT COALESCE(SUM(hearts), 0) AS count FROM gallery_likes WHERE entry_id = ?",
        id,
      )
      .toArray()[0]?.count ?? 0;
  return Response.json({ likes, likedByViewer: next > 0 });
}

/** SQL counterpart of the publication and testbench-reader rules, before pagination and counts. */
function simulationVisibility(body: Record<string, unknown>): {
  sql: string;
  bindings: string[];
} {
  if (body.simOwner === true) return { sql: "1", bindings: [] };
  const terms = ["e.public_simulation = 1"];
  const bindings: string[] = [];
  if (typeof body.viewerId === "string" && body.viewerId) {
    terms.push("e.owner_user_id = ?");
    bindings.push(body.viewerId);
  }
  if (body.simSeat === true) {
    for (const seat of AI_SEATS) {
      terms.push("(e.owner_user_id = ? AND e.author IN (?, ?))");
      bindings.push(
        seat.userId,
        seat.displayName,
        seat.formerName ?? seat.displayName,
      );
    }
  }
  return { sql: "(" + terms.join(" OR ") + ")", bindings };
}

export type ResolvedGalleryTier = "verified" | "netlist" | "all";

/** Fast covering-index check for whether this store holds any public verified circuit. */
export function hasPublicVerified(
  sql: SqlStorage,
  cache?: GalleryRevisionCache<boolean>,
): boolean {
  const probe = () =>
    sql
      .exec<{ found: number }>(
        `SELECT 1 AS found
         FROM gallery_entries e
         WHERE e.status = 'public' AND e.verified = 1
         LIMIT 1`,
      )
      .toArray().length > 0;
  return cache ? cache.read(sql, "verified", probe) : probe();
}

function resolvedTierOf(
  sql: SqlStorage,
  body: Record<string, unknown>,
  hasVerifiedCache?: GalleryRevisionCache<boolean>,
): ResolvedGalleryTier | null {
  if (body.verified === true || body.tier === "verified") return "verified";
  if (body.tier === "netlist") return "netlist";
  if (body.tier === "all") return "all";
  if (body.tier === "auto")
    return hasPublicVerified(sql, hasVerifiedCache) ? "verified" : "all";
  return null;
}

/**
 * The wall's narrowing, shared by the feed and its tag counts so a filter
 * means the same in both: Needs attention, With netlist and Liked narrow
 * the counts exactly as they narrow the wall. The tag counts leave out the
 * tag selection itself, or checking one tag would zero every other; each
 * concept kind's counts leave out that kind's selection the same way.
 */
function feedConditions(
  sql: SqlStorage,
  body: Record<string, unknown>,
  options: {
    tags: boolean;
    /** False leaves out a concept kind's choice, for its counts (#2756). */
    functions?: boolean;
    implementations?: boolean;
    attributes?: boolean;
    attentionKind?: boolean;
    parts?: boolean;
    /** False leaves out the tier choice, for its counts. */
    tier?: boolean;
    /** False leaves out the with/without netlist choice, for its counts. */
    netlist?: boolean;
    /** False leaves out the AI/by-hand choice, for its counts. */
    ai?: boolean;
    /** False leaves out the subcomponent/top-level choice, for its counts. */
    subcomponents?: boolean;
    hasVerifiedCache?: GalleryRevisionCache<boolean> | undefined;
  },
): {
  conditions: string[];
  bindings: (string | number)[];
  viewerId: string;
  filtersOnMetadata: boolean;
} {
  const author =
    typeof body.author === "string" && body.author.length > 0
      ? body.author
      : null;
  const ownerUserId =
    typeof body.ownerUserId === "string" && body.ownerUserId.length > 0
      ? body.ownerUserId
      : null;
  const viewerId = typeof body.viewerId === "string" ? body.viewerId : "";
  const conditions = ["e.status = 'public'"];
  const bindings: (string | number)[] = [];
  let filtersOnMetadata = false;
  // These predicates read columns beyond status, creation time and ID.
  function addMetadataFilter(predicate: string): void {
    filtersOnMetadata = true;
    conditions.push(predicate);
  }
  if (ownerUserId) {
    addMetadataFilter("e.owner_user_id = ?");
    bindings.push(ownerUserId);
  } else if (author) {
    // A byline ignores letter case, as `q` does (#2345). The covering wall
    // index still holds the byline, so the filter reads no wider rows.
    addMetadataFilter("e.author = ? COLLATE NOCASE");
    bindings.push(author);
  }
  if (options.tags) {
    const { tags, anyCustom } = requestedTags(body);
    if (anyCustom || tags.length > 8) {
      // Split the short stored list (,a,b,) and look up each tag in one
      // selection. SQL depth and bindings stay fixed even at 256 tags. A
      // custom tag is one no concept or origin is named by.
      addMetadataFilter(`EXISTS (
        SELECT 1 FROM json_each('[' || replace(json_quote(trim(e.tags, ',')), ',', '","') || ']') AS tag
        WHERE tag.value COLLATE NOCASE IN (SELECT value FROM json_each(?))
          ${anyCustom ? "OR (tag.value <> '' AND replace(replace(tag.value, ' ', ''), '-', '') NOT IN (SELECT value FROM json_each(?)))" : ""})`);
      bindings.push(JSON.stringify(tags));
      if (anyCustom) bindings.push(NAMED_TAG_KEYS);
    } else if (tags.length > 0) {
      // For a few tags direct matches cost less than splitting each row.
      addMetadataFilter(`(${tags.map(() => "e.tags LIKE ?").join(" OR ")})`);
      for (const tag of tags) bindings.push(`%,${tag},%`);
    }
  }
  // Concepts of one kind match any of them; kinds and tags narrow together.
  for (const [filter] of GALLERY_CONCEPT_FILTERS) {
    if (options[filter] === false) continue;
    const concept = conceptCondition(filter, body[filter]);
    if (!concept) continue;
    addMetadataFilter(concept.sql);
    bindings.push(concept.binding);
  }
  if (body.attention === true) {
    addMetadataFilter(NEEDS_ATTENTION);
    if (body.isAdmin !== true) {
      conditions.push("e.owner_user_id = ?");
      bindings.push(viewerId);
    }
    // One reason narrows Needs attention to the entries with that finding;
    // the reason counts leave it out, or choosing one would zero the rest.
    const kind =
      options.attentionKind === false ? null : requestedAttentionKind(body);
    if (kind) {
      conditions.push(
        `EXISTS (SELECT 1 FROM ${ATTENTION_ISSUES} AS issue
           WHERE json_extract(issue.value, '$.kind') = ?)`,
      );
      bindings.push(kind);
    }
  }
  if (options.tier !== false) {
    const tier = resolvedTierOf(sql, body, options.hasVerifiedCache);
    if (tier === "verified") addMetadataFilter("e.verified = 1");
    else if (tier === "netlist")
      addMetadataFilter("(e.verified = 1 OR e.netlistable = 1)");
  }
  // Two pairs whose sides exclude each other. Their counts leave their own
  // choice out, or choosing one side would zero the other beside it.
  if (options.netlist !== false) {
    if (body.netlistable === true) addMetadataFilter("e.netlistable = 1");
    else if (body.withoutNetlist === true)
      addMetadataFilter("e.netlistable = 0");
  }
  if (body.withoutReference === true) conditions.push(`NOT ${HAS_REFERENCE}`);
  if (body.sim === true) {
    const visible = simulationVisibility(body);
    if (body.simOwner !== true) addMetadataFilter(visible.sql);
    conditions.push(SIMULATION_CHECK_PASSES_INDEXED);
    bindings.push(...visible.bindings);
  }
  if (options.ai !== false && (body.ai === "ai" || body.ai === "human"))
    addMetadataFilter(`e.ai_generated = ${body.ai === "ai" ? 1 : 0}`);
  // A store holding none of the chosen kind (#1697) answers with none.
  if (options.ai !== false && body.ai === "none") conditions.push("0 = 1");
  // Subcomponents extracted from drawn blocks (#2658): show only them, hide
  // them, or show both.
  if (options.subcomponents !== false) {
    if (body.subcomponents === "only")
      addMetadataFilter("e.parent_entry_id IS NOT NULL");
    else if (body.subcomponents === "hide")
      addMetadataFilter("e.parent_entry_id IS NULL");
  }
  // A search narrows the wall before its counts and cursor, so totals, tags,
  // contributors and pages all describe the same circuits.
  const search = requestedSearch(body);
  if (search !== null) {
    conditions.push("e.id IN (SELECT value FROM json_each(?))");
    bindings.push(searchMatches(sql, body, search).ids);
  }
  // Several sizes mean any of them. The size counts leave the choice out,
  // or choosing one size would zero the others beside it.
  const ranges =
    options.parts === false ? [] : requestedComponentRanges(body.parts);
  if (ranges.length > 0) {
    const { sql, bindings: rangeBindings } = componentRangeSql(
      "e.component_count",
      ranges,
    );
    addMetadataFilter(sql);
    bindings.push(...rangeBindings);
  }
  // Whose likes: the session's, so a signed-out reader asking for their
  // liked circuits is answered with none instead of with everybody's.
  if (body.liked === true) {
    conditions.push(
      `EXISTS (SELECT 1 FROM gallery_likes
         WHERE entry_id = e.id AND user_id = ?)`,
    );
    bindings.push(viewerId);
  }
  return { conditions, bindings, viewerId, filtersOnMetadata };
}

/**
 * What a search's answer can follow, counted (#2160): an entry arriving or
 * leaving, or changing its id, words (name, byline, description, tags) or
 * status. A like, a netlist mark or a preview changes none, so the answer
 * stays. A trigger counts it in the write's own transaction.
 */
export function installSearchRevision(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS gallery_search_revision (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL
  )`);
  sql.exec(
    "INSERT OR IGNORE INTO gallery_search_revision (id, revision) VALUES (1, 0)",
  );
  for (const [name, event] of [
    ["insert", "INSERT"],
    ["delete", "DELETE"],
    ["update", "UPDATE OF id, name, author, description, tags, status"],
  ])
    sql.exec(`CREATE TRIGGER IF NOT EXISTS gallery_search_revision_${name}
      AFTER ${event} ON gallery_entries
      BEGIN
        UPDATE gallery_search_revision SET revision = revision + 1 WHERE id = 1;
      END`);
}

function searchRevision(sql: SqlStorage): number {
  return sql
    .exec<{ revision: number }>(
      "SELECT revision FROM gallery_search_revision WHERE id = 1",
    )
    .one().revision;
}

function searchFields(body: Record<string, unknown>): string[] | undefined {
  return validGalleryFields(body.fields) ? body.fields : undefined;
}

/** One key per meaning of a search: equivalent queries share it. */
function searchKey(search: string, body: Record<string, unknown>): string {
  return gallerySearchPlan(search, searchFields(body)).key;
}

/**
 * What a search answers in one store: the public circuits it matches, those
 * of tier 0 and 1 (every other one is tier 2), as JSON arrays of IDs for a
 * query's bindings, and why each tier-2 circuit matched.
 */
interface SearchAnswer {
  ids: string;
  tiers: [string, string];
  reasons: Record<string, GalleryMatchReason>;
}

/**
 * A search's answer, read from metadata alone, never Project Code or
 * previews; worked out once per request, however many of its counts ask,
 * and kept for the next reader of the same meaning until an entry's words,
 * classification or status change (#2160): public metadata only, the same
 * for every viewer. It is membership and tier alone: every order, count and
 * page is worked out from it per request, so likes need not clear it.
 */
function searchMatches(
  sql: SqlStorage,
  body: Record<string, unknown>,
  search: string,
): SearchAnswer {
  const known = searchMatchesByRequest.get(body);
  if (known !== undefined) return known;
  let cache = searchMatchesBySql.get(sql);
  if (!cache)
    searchMatchesBySql.set(
      sql,
      (cache = new GalleryRevisionCache<SearchAnswer>(searchRevision)),
    );
  const fields = searchFields(body);
  const plan = gallerySearchPlan(search, fields);
  const matches = cache.read(sql, plan.key, () =>
    matchingPublicIds(sql, search, plan, fields),
  );
  searchMatchesByRequest.set(body, matches);
  return matches;
}

function matchingPublicIds(
  sql: SqlStorage,
  search: string,
  plan: GallerySearchPlan,
  fields?: string[],
): SearchAnswer {
  // Off the card index alone: a row's description and tags sit beside or
  // behind its Project and preview (about 100 kB), and a plan reading them
  // off the rows walks that text for every public entry (#2160).
  const rows = sql
    .exec<{
      id: string;
      name: string;
      author: string;
      description: string | null;
      tags: string | null;
      facts: string | null;
      classification: string | null;
      classification_json: string | null;
    }>(
      `SELECT e.id, e.name, e.author, e.description, e.tags, e.classification_json,
         (SELECT facts FROM gallery_discovery WHERE id=e.id) AS facts,
         (SELECT classification FROM gallery_classification WHERE id=e.id AND pending=0) AS classification
         FROM gallery_entries e INDEXED BY idx_gallery_entries_card
        WHERE e.status = 'public'`,
    )
    .toArray();
  const ids: string[] = [];
  const tiers: [string[], string[]] = [[], []];
  const reasons: Record<string, GalleryMatchReason> = {};
  for (const row of rows) {
    const ranked = rankGalleryEntry(
      {
        name: row.name,
        author: row.author,
        description: row.description,
        tags: unwrapTags(row.tags),
        ...discoveryOf(row.facts),
        classification: classificationOf(row),
      },
      search,
      plan,
      fields,
    );
    if (!ranked) continue;
    ids.push(row.id);
    if (ranked.tier === 0 || ranked.tier === 1) tiers[ranked.tier].push(row.id);
    else if (ranked.reason) reasons[row.id] = ranked.reason;
  }
  return {
    ids: JSON.stringify(ids),
    tiers: [JSON.stringify(tiers[0]), JSON.stringify(tiers[1])],
    reasons,
  };
}

const searchMatchesByRequest = new WeakMap<object, SearchAnswer>();
/** Each store's searches, as long as its storage lives. */
const searchMatchesBySql = new WeakMap<
  SqlStorage,
  GalleryRevisionCache<SearchAnswer>
>();

/** A row's relevance tier in SQL, off a search's answer: 0, 1 or 2. */
const SEARCH_TIER =
  "(CASE WHEN e.id IN (SELECT value FROM json_each(?)) THEN 0 WHEN e.id IN (SELECT value FROM json_each(?)) THEN 1 ELSE 2 END)";

/**
 * The wall's orders (#1615): a shuffle, the default, that a seed keeps steady
 * from page to page; by time, newest or oldest first; by part count, most
 * or fewest first, circuits whose part count is unknown last either way; or
 * by likes, most first. A search without an explicit order sorts by
 * relevance (#2751): its tier, then newest first.
 */
export type WallOrder =
  "random" | "newest" | "oldest" | "parts" | "fewest" | "likes" | "relevance";

const KNOWN_PARTS =
  "CASE WHEN e.component_count_version > 0 THEN e.component_count END";
/** A circuit's likes: every account's hearts on it. */
const WALL_LIKES =
  "(SELECT COALESCE(SUM(hearts), 0) FROM gallery_likes WHERE entry_id = e.id)";
/** Part counts as each part order sorts them, unknown counts at the end. */
const WALL_PARTS = {
  parts: `COALESCE(${KNOWN_PARTS}, -1)`,
  fewest: `COALESCE(${KNOWN_PARTS}, 1000000000)`,
} as const;

export function wallOrder(body: Record<string, unknown>): {
  order: WallOrder;
  seed: string;
} {
  const seed =
    typeof body.seed === "string" && /^[a-z0-9]{1,16}$/u.test(body.seed)
      ? body.seed
      : "";
  if (
    body.order === "newest" ||
    body.order === "oldest" ||
    body.order === "parts" ||
    body.order === "fewest" ||
    body.order === "likes"
  )
    return { order: body.order, seed: "" };
  // A shuffle or no order: a search ranks by relevance instead.
  if (requestedSearch(body) !== null) return { order: "relevance", seed: "" };
  if (body.order === "random" && seed) return { order: "random", seed };
  return { order: "newest", seed: "" };
}

/** FNV-1a: a steady, well-spread position for one circuit under one seed. */
function shufflePosition(seed: string, id: string): number {
  let hash = 0x811c9dc5;
  for (const char of `${seed}|${id}`) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** A page's size as asked, within the wall's bounds. */
export function wallPageLimit(body: Record<string, unknown>): number {
  return Math.min(
    Math.max(Math.trunc(Number(body.limit) || GALLERY_DEFAULT_LIST_LIMIT), 1),
    GALLERY_MAX_LIST_LIMIT,
  );
}

/**
 * A row's place in an order, as a list asked for `sortKeys` gives it: the
 * wall merged from several stores (#1697) sorts their pages by it. Every
 * key is the same in every store, so one row's cursor resumes them all.
 */
export type WallSortKey = readonly (string | number)[];

const DESCENDING: Record<WallOrder, readonly boolean[]> = {
  newest: [true, true],
  oldest: [false, false],
  parts: [true, true, true],
  fewest: [false, true, true],
  likes: [true, true, true],
  random: [false, false],
  relevance: [false, true, true],
};

/** The pinned circuits at the wall's head, at most (#2758). */

export function compareWallKeys(
  order: WallOrder,
  left: WallSortKey,
  right: WallSortKey,
): number {
  for (let index = 0; index < left.length; index += 1) {
    const [a, b] = [left[index]!, right[index]!];
    if (a === b) continue;
    return (a < b ? -1 : 1) * (DESCENDING[order][index] ? -1 : 1);
  }
  return 0;
}

/** Cache only inputs interpreted by feedConditions, never paging or order. */
function statisticsKey(
  sql: SqlStorage,
  body: Record<string, unknown>,
  tier: ResolvedGalleryTier | null,
): string | null {
  const owner = typeof body.ownerUserId === "string" ? body.ownerUserId : "";
  // Only membership affects the viewer's facet and liked filter. Hearts
  // and other readers' Likes change live cards and order independently.
  const viewerId = typeof body.viewerId === "string" ? body.viewerId : "";
  const maxLikesInKey = 1024;
  const likedIds = viewerId
    ? sql
        .exec<{ entry_id: string }>(
          "SELECT entry_id FROM gallery_likes WHERE user_id=? ORDER BY entry_id LIMIT ?",
          viewerId,
          maxLikesInKey + 1,
        )
        .toArray()
        .map((row) => row.entry_id)
    : [];
  // Recompute rather than cache a partial membership list.
  if (likedIds.length > maxLikesInKey) return null;
  const search = requestedSearch(body);
  return JSON.stringify({
    owner,
    author: owner ? "" : typeof body.author === "string" ? body.author : "",
    tags: requestedTags(body).tags.sort(),
    anyCustomTag: requestedTags(body).anyCustom,
    ...Object.fromEntries(
      GALLERY_CONCEPT_FILTERS.map(([filter]) => [
        filter,
        requestedGalleryConcepts(body[filter]).sort(),
      ]),
    ),
    attention: body.attention === true,
    attentionKind: requestedAttentionKind(body),
    tier: tier ?? "",
    netlist:
      body.netlistable === true
        ? "with"
        : body.withoutNetlist === true
          ? "without"
          : "",
    ai: ["ai", "human", "none"].includes(String(body.ai)) ? body.ai : null,
    subcomponents:
      body.subcomponents === "only" || body.subcomponents === "hide"
        ? body.subcomponents
        : "",
    withoutReference: body.withoutReference === true,
    sim: body.sim === true,
    simOwner: body.simOwner === true,
    simSeat: body.simSeat === true,
    liked: body.liked === true,
    parts: requestedComponentRanges(body.parts).map((range) => range.key),
    search: searchKey(search ?? "", body),
    words: search ? searchRevision(sql) : null,
    viewerId,
    likedIds,
    isAdmin: body.isAdmin === true,
  });
}

export type GalleryWallStatistics = ReturnType<typeof wallStatistics>;

function wallStatistics(
  sql: SqlStorage,
  body: Record<string, unknown>,
  hasVerifiedCache?: GalleryRevisionCache<boolean>,
) {
  const { conditions, bindings, viewerId } = feedConditions(sql, body, {
    tags: true,
    hasVerifiedCache,
  });
  const visible = simulationVisibility(body);
  const counts = sql
    .exec<{
      total: number;
      attention: number;
      liked: number;
      without_reference: number;
      sim: number;
    }>(
      `SELECT COUNT(*) AS total,
         COUNT(CASE WHEN EXISTS (SELECT 1 FROM gallery_likes
           WHERE entry_id = e.id AND user_id = ?) THEN 1 END) AS liked,
         COUNT(CASE WHEN NOT ${HAS_REFERENCE} THEN 1 END) AS without_reference,
         COUNT(CASE WHEN ${visible.sql} AND ${SIMULATION_CHECK_PASSES_INDEXED} THEN 1 END) AS sim,
         COUNT(CASE WHEN ? != '' AND (? = 1 OR e.owner_user_id = ?)
           AND ${NEEDS_ATTENTION} THEN 1 END) AS attention
       FROM gallery_entries e WHERE ${conditions.join(" AND ")}`,
      viewerId,
      ...visible.bindings,
      viewerId,
      body.isAdmin === true ? 1 : 0,
      viewerId,
      ...bindings,
    )
    .toArray()[0];
  const pairs = pairCounts(sql, body, hasVerifiedCache);
  const tiers = tierCounts(sql, body, hasVerifiedCache);
  const attentionKinds =
    body.attention === true
      ? attentionKindCounts(sql, body, hasVerifiedCache)
      : undefined;
  const componentRanges = componentRangeCounts(sql, body, hasVerifiedCache);
  const authors = contributorCounts(sql, conditions, bindings);
  return {
    total: Number(counts?.total ?? 0),
    authors,
    filterCounts: {
      attention: Number(counts?.attention ?? 0),
      liked: Number(counts?.liked ?? 0),
      withoutReference: Number(counts?.without_reference ?? 0),
      sim: Number(counts?.sim ?? 0),
      ...pairs,
      ...tiers,
      ...(attentionKinds ? { attentionKinds } : {}),
      componentRanges,
    },
  };
}

export function list(
  sql: SqlStorage,
  body: Record<string, unknown>,
  cache?: GalleryRevisionCache<GalleryWallStatistics>,
  hasVerifiedCache?: GalleryRevisionCache<boolean>,
  reuseCache?: GalleryRevisionCache<Record<string, number>>,
): Response {
  const limit = wallPageLimit(body);
  // A cursor from before #2758 marked a pinned row with "!"; that row now
  // keeps its ordinary place, so the page resumes after it.
  const cursor =
    typeof body.cursor === "string" ? body.cursor.replace(/^!/u, "") : "";
  const resolvedTier = resolvedTierOf(sql, body, hasVerifiedCache);
  const normalizedBody =
    resolvedTier !== null && body.tier !== resolvedTier
      ? { ...body, tier: resolvedTier }
      : body;
  const firstPage =
    !cursor && body.statistics !== false && body.pinned !== true;
  const tierMeta = firstPage ? { effectiveTier: resolvedTier ?? "all" } : {};
  const key =
    firstPage && cache
      ? statisticsKey(sql, normalizedBody, resolvedTier)
      : null;
  const statistics = !firstPage
    ? {}
    : cache && key !== null
      ? cache.read(sql, key, () =>
          wallStatistics(sql, normalizedBody, hasVerifiedCache),
        )
      : wallStatistics(sql, normalizedBody, hasVerifiedCache);
  if (body.entries === false)
    return Response.json({
      entries: [],
      nextCursor: null,
      ...tierMeta,
      ...statistics,
    });
  const { conditions, bindings, viewerId, filtersOnMetadata } = feedConditions(
    sql,
    normalizedBody,
    { tags: true, hasVerifiedCache },
  );
  const { order, seed } = wallOrder(body);
  // A search's answer: its membership already narrows the conditions; its
  // tiers order a relevance page, and its reasons go with tier-2 rows.
  const search = requestedSearch(normalizedBody);
  const answer =
    search !== null ? searchMatches(sql, normalizedBody, search) : null;
  const tierSets = answer
    ? answer.tiers.map((ids) => new Set(JSON.parse(ids) as string[]))
    : [];
  const tierOf = (id: string) =>
    tierSets[0]?.has(id) ? 0 : tierSets[1]?.has(id) ? 1 : 2;
  // A page's rows, read by id alone: the order and the filters chose the
  // ids from the covering index, so no other row is read whole (each
  // carries its Project and preview).
  const visible = simulationVisibility(body);
  const rowsOf = (ids: readonly string[]) => {
    if (ids.length === 0) return [];
    const byId = new Map(
      select(
        [`e.id IN (${ids.map(() => "?").join(", ")})`],
        [],
        "",
        ids,
        "INDEXED BY idx_gallery_entries_card",
      ).map((row) => [row.id, row]),
    );
    return ids.flatMap((id) => byId.get(id) ?? []);
  };
  const select = (
    where: string[],
    whereBindings: readonly (string | number)[],
    tail: string,
    tailBindings: readonly unknown[],
    indexed = "",
  ) =>
    sql
      .exec<
        EntrySummaryRow & {
          status: string;
          likes: number;
          views: number;
          liked_by_viewer: number;
          simulation_passes: number;
          facts: string | null;
          publication_revision: number;
          has_reference: number;
          parts: number;
        }
      >(
        `SELECT e.status,e.id, e.name, e.author, e.description, e.created_at,
           (SELECT facts FROM gallery_discovery WHERE id=e.id) AS facts,
           ${CLASSIFICATION_COLUMNS},
           e.owner_user_id,
           e.schema_version, e.tags, e.curation_json, e.netlistable, e.preview_revision,
           e.preview_width, e.preview_height, e.component_count,
           e.component_count_version, e.ai_generated, e.parent_entry_id, e.pinned_at, e.highlighted, e.verified, e.hidden_readings, e.open_circuit,e.public_simulation,
           ${order === "fewest" ? WALL_PARTS.fewest : WALL_PARTS.parts} AS parts,
           (${visible.sql} AND ${SIMULATION_CHECK_PASSES_INDEXED}) AS simulation_passes,
           (SELECT seq FROM gallery_entry_changes WHERE entry_id=e.id) AS publication_revision,
           ${HAS_REFERENCE} AS has_reference,
           ${WALL_LIKES} AS likes, ${CARD_VIEWS} AS views,
           (SELECT COUNT(*) FROM gallery_likes
             WHERE entry_id = e.id AND user_id = ?) AS liked_by_viewer
         FROM gallery_entries e ${indexed}
         WHERE ${where.join(" AND ")} ${tail}`,
        ...visible.bindings,
        viewerId,
        ...whereBindings,
        ...tailBindings,
      )
      .toArray();
  let page: ReturnType<typeof select>;
  let nextCursor: string | null = null;
  // Each row's place in the order and the cursor that resumes after it.
  const placeOf = (row: (typeof page)[number]) => {
    if (order === "random") {
      const at = shufflePosition(seed, row.id);
      return { sortKey: [at, row.id], cursor: `r${at}|${row.id}` };
    }
    if (order === "parts" || order === "fewest")
      return {
        sortKey: [row.parts, row.created_at, row.id],
        cursor: `${order === "parts" ? "p" : "f"}${row.parts}|${row.created_at}|${row.id}`,
      };
    if (order === "likes")
      return {
        sortKey: [row.likes, row.created_at, row.id],
        cursor: `l${row.likes}|${row.created_at}|${row.id}`,
      };
    if (order === "relevance") {
      const tier = tierOf(row.id);
      return {
        sortKey: [tier, row.created_at, row.id],
        cursor: `t${tier}|${row.created_at}|${row.id}`,
      };
    }
    return {
      sortKey: [row.created_at, row.id],
      cursor: `${order === "oldest" ? "o" : ""}${row.created_at}|${row.id}`,
    };
  };
  if (Array.isArray(body.portfolioIds)) {
    page = rowsOf(body.portfolioIds).filter((row) => row.status === "public");
  } else if (body.pinned === true) {
    // The wall's head (#2758): the pinned circuits the filters and search
    // keep, last pinned first, never paged. The ordinary pages hold them in
    // their places as well; pinning changes no order.
    page = rowsOf(
      sql
        .exec<{ id: string }>(
          `SELECT e.id FROM ${WALL_METADATA}
           WHERE ${conditions.join(" AND ")} AND e.pinned_at IS NOT NULL
           ORDER BY e.pinned_at DESC, e.id DESC LIMIT ?`,
          ...bindings,
          GALLERY_PINNED_LIMIT,
        )
        .toArray()
        .map((row) => row.id),
    );
  } else if (order === "random") {
    // The filtered wall's ids are few and small; the seed orders them the
    // same way on every page, and the cursor is a place in that order (an
    // older cursor, an offset into it).
    const shuffled = sql
      .exec<{ id: string }>(
        `SELECT e.id FROM gallery_entries e WHERE ${conditions.join(" AND ")}`,
        ...bindings,
      )
      .toArray()
      .map(({ id }) => [shufflePosition(seed, id), id] as const)
      .sort((a, b) => compareWallKeys(order, a, b));
    const [, position, resumeId] = /^r(\d{1,10})\|(.+)$/u.exec(cursor) ?? [];
    const after = resumeId
      ? shuffled.findIndex(
          (key) =>
            compareWallKeys(order, key, [Number(position), resumeId]) > 0,
        )
      : /^r\d{1,6}$/u.test(cursor)
        ? Number(cursor.slice(1))
        : 0;
    const offset = after === -1 ? shuffled.length : after;
    page = rowsOf(shuffled.slice(offset, offset + limit).map(([, id]) => id));
    const last = page.at(-1);
    if (offset + limit < shuffled.length && last)
      nextCursor = placeOf(last).cursor;
  } else {
    // The time index can supply IDs in order for predicates on status and ID.
    // Sim visibility and tags need more columns. Select their matching IDs
    // from the metadata index to avoid visiting wide Project and SVG rows.
    const table =
      (order === "newest" || order === "oldest") && filtersOnMetadata
        ? WALL_METADATA
        : "gallery_entries e";
    // Each order's sort, its cursor's tag, and the comparison that resumes
    // after the cursor's row.
    const tailBindings: unknown[] = [];
    const sortBindings: unknown[] = [];
    const ascending = order === "oldest";
    const time = ascending
      ? "e.created_at ASC, e.id ASC"
      : "e.created_at DESC, e.id DESC";
    const after = ascending ? ">" : "<";
    if (order === "parts" || order === "fewest") {
      const key = WALL_PARTS[order];
      const direction = order === "parts" ? "<" : ">";
      const tag = order === "parts" ? "p" : "f";
      const [parts, rest] =
        new RegExp(`^${tag}(-?\\d+)\\|(.+)$`, "u").exec(cursor)?.slice(1) ?? [];
      if (parts !== undefined && rest !== undefined) {
        conditions.push(
          `(${key} ${direction} ? OR (${key} = ? AND (e.created_at || '|' || e.id) < ?))`,
        );
        tailBindings.push(Number(parts), Number(parts), rest);
      }
    } else if (order === "likes") {
      const [likes, rest] = /^l(\d+)\|(.+)$/u.exec(cursor)?.slice(1) ?? [];
      if (likes !== undefined && rest !== undefined) {
        conditions.push(
          `(${WALL_LIKES} < ? OR (${WALL_LIKES} = ? AND (e.created_at || '|' || e.id) < ?))`,
        );
        tailBindings.push(Number(likes), Number(likes), rest);
      }
    } else if (order === "relevance" && answer) {
      // The tier first, the same key in every store, so one cursor resumes
      // them all (#2751).
      const [tier, rest] = /^t([0-2])\|(.+)$/u.exec(cursor)?.slice(1) ?? [];
      if (tier !== undefined && rest !== undefined) {
        conditions.push(
          `(${SEARCH_TIER} > ? OR (${SEARCH_TIER} = ? AND (e.created_at || '|' || e.id) < ?))`,
        );
        tailBindings.push(
          ...answer.tiers,
          Number(tier),
          ...answer.tiers,
          Number(tier),
          rest,
        );
      }
      sortBindings.push(...answer.tiers);
    } else {
      const tag = ascending ? "o" : "";
      if (
        cursor &&
        cursor.startsWith(tag) &&
        (tag || !/^[ofplrt]/u.test(cursor))
      ) {
        conditions.push(`(e.created_at || '|' || e.id) ${after} ?`);
        tailBindings.push(cursor.slice(tag.length));
      }
    }
    const sort =
      order === "parts" || order === "fewest"
        ? `${WALL_PARTS[order]} ${order === "parts" ? "DESC" : "ASC"}, e.created_at DESC, e.id DESC`
        : order === "likes"
          ? `${WALL_LIKES} DESC, e.created_at DESC, e.id DESC`
          : order === "relevance" && answer
            ? `${SEARCH_TIER} ASC, e.created_at DESC, e.id DESC`
            : time;
    // The page's ids first, sorted off the covering index; then their rows.
    const ids = sql
      .exec<{ id: string }>(
        `SELECT e.id FROM ${table} WHERE ${conditions.join(" AND ")}
         ORDER BY ${sort} LIMIT ?`,
        ...bindings,
        ...tailBindings,
        ...sortBindings,
        limit + 1,
      )
      .toArray()
      .map((row) => row.id);
    const rows = rowsOf(ids);
    page = rows.slice(0, limit);
    const last = page.at(-1);
    if (rows.length > limit && last) nextCursor = placeOf(last).cursor;
  }
  const uses = reuseCounts(
    sql,
    page.map((row) => row.id),
    reuseCache,
  );
  // A dataset drawing someone fixed names them beside its byline.
  const fixers = fixersOf(
    sql,
    page.map((row) => row.id),
  );
  const parents = parentEntriesOf(
    sql,
    page.flatMap((row) => (row.parent_entry_id ? [row.parent_entry_id] : [])),
  );
  const subcomponentsByParent = subcomponentsByParentOf(
    sql,
    page.map((row) => row.id),
  );
  const feedback = feedbackCountsOf(
    sql,
    page.map((row) => row.id),
  );
  return Response.json({
    entries: page.map((row) => {
      const subcomponents = subcomponentsByParent.get(row.id);
      return {
        ...summaryOf(
          row,
          body.isAdmin === true ||
            (!!viewerId && viewerId === row.owner_user_id),
        ),
        ...(Object.hasOwn(uses, row.id) ? { reuseCount: uses[row.id] } : {}),
        ...(fixers.has(row.id) ? { fixedBy: fixers.get(row.id) } : {}),
        ...(row.parent_entry_id && parents.has(row.parent_entry_id)
          ? { parentEntry: parents.get(row.parent_entry_id) }
          : {}),
        ...(subcomponents?.length
          ? {
              subcomponents,
              subcomponentCount: subcomponents.length,
            }
          : {}),
        ...discoveryOf(row.facts),
        ...publicCard(sql, row.id, row.hidden_readings),
        ...(feedback.has(row.id) ? { feedback: feedback.get(row.id) } : {}),
        publicationRevision: row.publication_revision,
        ...(row.simulation_passes === 1 ? { simVerified: true } : {}),
        ...(row.has_reference === 1 ? { hasReference: true } : {}),
        ...(answer?.reasons[row.id]
          ? { matchReason: answer.reasons[row.id] }
          : {}),
        ...(body.sortKeys === true ? placeOf(row) : {}),
      };
    }),
    nextCursor,
    ...tierMeta,
    ...statistics,
    // Which search this answers, so a reader knows the counts are its.
    ...(requestedSearch(body) !== null
      ? { search: requestedSearch(body)!.trim() }
      : {}),
  });
}

/**
 * Both sides of the mutually exclusive pairs — with/without netlist,
 * AI-generated/by hand, and subcomponents/top-level circuits — each counted
 * with every other filter applied but its own pair's choice left out: what
 * choosing that side would show.
 */
const PAIR_COUNT_PREDICATES = {
  netlist: {
    omit: { netlist: false } as const,
    yes: "e.netlistable = 1",
    no: "e.netlistable = 0",
  },
  ai: {
    omit: { ai: false } as const,
    yes: "e.ai_generated = 1",
    no: "e.ai_generated = 0",
  },
  subcomponents: {
    omit: { subcomponents: false } as const,
    yes: "e.parent_entry_id IS NOT NULL",
    no: "e.parent_entry_id IS NULL",
  },
} as const;

function tierCounts(
  sql: SqlStorage,
  body: Record<string, unknown>,
  hasVerifiedCache?: GalleryRevisionCache<boolean>,
): {
  verified: number;
  netlistTier: number;
  allTiers: number;
  totalVerified: number;
} {
  const { conditions, bindings } = feedConditions(sql, body, {
    tags: true,
    tier: false,
    netlist: false,
    hasVerifiedCache,
  });
  const row = sql
    .exec<{
      all_tiers: number;
      verified: number;
      netlist_tier: number;
    }>(
      `SELECT COUNT(*) AS all_tiers,
         COUNT(CASE WHEN e.verified = 1 THEN 1 END) AS verified,
         COUNT(CASE WHEN e.verified = 1 OR e.netlistable = 1 THEN 1 END) AS netlist_tier
       FROM gallery_entries e WHERE ${conditions.join(" AND ")}`,
      ...bindings,
    )
    .one();
  const totalVerified = sql
    .exec<{ count: number }>(
      `SELECT COUNT(*) AS count
       FROM gallery_entries e
       WHERE e.status = 'public' AND e.verified = 1`,
    )
    .one().count;
  return {
    verified: Number(row.verified),
    netlistTier: Number(row.netlist_tier),
    allTiers: Number(row.all_tiers),
    totalVerified: Number(totalVerified),
  };
}

function pairCounts(
  sql: SqlStorage,
  body: Record<string, unknown>,
  hasVerifiedCache?: GalleryRevisionCache<boolean>,
): {
  netlistable: number;
  withoutNetlist: number;
  ai: number;
  human: number;
  subcomponents: number;
  topLevel: number;
} {
  const count = (pair: keyof typeof PAIR_COUNT_PREDICATES) => {
    const { omit, yes, no } = PAIR_COUNT_PREDICATES[pair];
    const { conditions, bindings } = feedConditions(sql, body, {
      tags: true,
      hasVerifiedCache,
      ...omit,
    });
    return sql
      .exec<{ yes: number; no: number }>(
        `SELECT COUNT(CASE WHEN ${yes} THEN 1 END) AS yes,
           COUNT(CASE WHEN ${no} THEN 1 END) AS no
         FROM ${WALL_METADATA} WHERE ${conditions.join(" AND ")}`,
        ...bindings,
      )
      .one();
  };
  const netlist = count("netlist");
  const ai = count("ai");
  const subcomponents = count("subcomponents");
  return {
    netlistable: Number(netlist.yes),
    withoutNetlist: Number(netlist.no),
    ai: Number(ai.yes),
    human: Number(ai.no),
    subcomponents: Number(subcomponents.yes),
    topLevel: Number(subcomponents.no),
  };
}

/**
 * How many entries fall in each size, with every other filter applied: the
 * counts beside the size choices.
 */
function componentRangeCounts(
  sql: SqlStorage,
  body: Record<string, unknown>,
  hasVerifiedCache?: GalleryRevisionCache<boolean>,
): Record<string, number> {
  const { conditions, bindings } = feedConditions(sql, body, {
    tags: true,
    parts: false,
    hasVerifiedCache,
  });
  const columns: string[] = [];
  const columnBindings: number[] = [];
  GALLERY_COMPONENT_RANGES.forEach((range, index) => {
    const { sql, bindings: rangeBindings } = componentRangeSql(
      "e.component_count",
      [range],
    );
    columns.push(`COUNT(CASE WHEN ${sql} THEN 1 END) AS r${index}`);
    columnBindings.push(...rangeBindings);
  });
  const row = sql
    .exec<Record<string, number>>(
      `SELECT ${columns.join(", ")}
       FROM gallery_entries e WHERE ${conditions.join(" AND ")}`,
      ...columnBindings,
      ...bindings,
    )
    .toArray()[0];
  return Object.fromEntries(
    GALLERY_COMPONENT_RANGES.map((range, index) => [
      range.key,
      Number(row?.[`r${index}`] ?? 0),
    ]),
  );
}

/**
 * How many entries under Needs attention carry each reason, with every
 * other filter applied: the counts beside the reason menu.
 */
function attentionKindCounts(
  sql: SqlStorage,
  body: Record<string, unknown>,
  hasVerifiedCache?: GalleryRevisionCache<boolean>,
): Record<string, number> {
  const { conditions, bindings } = feedConditions(sql, body, {
    tags: true,
    attentionKind: false,
    hasVerifiedCache,
  });
  const counts: Record<string, number> = {};
  for (const row of sql
    .exec<{ kind: string; count: number }>(
      `SELECT json_extract(issue.value, '$.kind') AS kind,
         COUNT(DISTINCT e.id) AS count
       FROM gallery_entries e, ${ATTENTION_ISSUES} AS issue
       WHERE ${conditions.join(" AND ")}
       GROUP BY kind`,
      ...bindings,
    )
    .toArray()) {
    if (GALLERY_ISSUE_KINDS.includes(row.kind))
      counts[row.kind] = Number(row.count);
  }
  return counts;
}

/** Complete public metadata index for server-rendered, directly readable pages. */
export function catalog(sql: SqlStorage): Response {
  const rows = sql
    .exec<EntrySummaryRow & { likes: number }>(
      `SELECT e.id, e.name, e.author, e.description, e.created_at,
         e.owner_user_id, e.schema_version, e.tags, e.curation_json,
         e.netlistable, e.ai_generated, e.preview_revision, e.preview_width,
         e.preview_height, e.parent_entry_id, e.pinned_at, e.highlighted, e.verified, e.hidden_readings, e.open_circuit,e.public_simulation,
         ${CLASSIFICATION_COLUMNS},
         ${WALL_LIKES} AS likes
       FROM gallery_entries e WHERE e.status = 'public'
       ORDER BY e.name COLLATE NOCASE ASC, e.name ASC, e.id ASC`,
    )
    .toArray();
  const entries = rows.map((row) => summaryOf(row));
  const tagCounts = new Map<string, number>();
  const groupCounts = new Map<string, number>();
  for (const entry of entries) {
    for (const tag of entry.tags) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
    for (const group of new Set(entry.tags.map(galleryTagGroupOf))) {
      groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1);
    }
  }
  return Response.json({
    entries,
    total: entries.length,
    netlistable: entries.filter((entry) => entry.netlistable).length,
    tags: [...tagCounts.entries()]
      .sort((left, right) => left[0].localeCompare(right[0], "en"))
      .map(([tag, count]) => ({ tag, count, group: galleryTagGroupOf(tag) })),
    groups: [...groupCounts.entries()]
      .sort((left, right) => left[0].localeCompare(right[0], "en"))
      .map(([group, count]) => ({ group, count })),
    authors: contributorCounts(sql, ["e.status = 'public'"], []),
  });
}

/**
 * The Owner's Data tab (#1446): each author's public circuits counted, or
 * with `author` (an account ID, or `legacy:` and a byline) that author's
 * public circuits. Public facts only: what the wall shows.
 */
export function ownerData(
  sql: SqlStorage,
  body: Record<string, unknown>,
): Response {
  const parts =
    "CASE WHEN e.component_count_version > 0 THEN e.component_count END";
  // Opens in all, and since `since` (the last seven days, from the route).
  const opens =
    "(SELECT COALESCE(SUM(o.opens), 0) FROM gallery_entry_opens o WHERE o.entry_id = e.id)";
  const since = typeof body.since === "string" ? body.since : "9999";
  const recent =
    "(SELECT COALESCE(SUM(o.opens), 0) FROM gallery_entry_opens o WHERE o.entry_id = e.id AND o.day >= ?)";
  if (typeof body.author === "string") {
    const legacy = body.author.startsWith("legacy:")
      ? body.author.slice("legacy:".length)
      : null;
    countAuthorTransistors(sql, body.author);
    const rows = sql
      .exec<{
        id: string;
        name: string;
        created_at: string;
        parts: number | null;
        transistors: number | null;
        netlistable: number;
        ai_generated: number;
        simulatable: number;
        likes: number;
        opens: number;
        recent: number;
      }>(
        `SELECT e.id, e.name, e.created_at, ${parts} AS parts,
                t.transistors, e.netlistable, e.ai_generated,
                ${HAS_TESTBENCH} AS simulatable, ${WALL_LIKES} AS likes,
                ${opens} AS opens, ${recent} AS recent
         FROM gallery_entries e
         ${CURRENT_TRANSISTORS}
         WHERE e.status = 'public' AND ${
           legacy === null
             ? "e.owner_user_id = ?"
             : "COALESCE(e.owner_user_id, '') = '' AND e.author = ?"
         }
         ORDER BY e.created_at DESC, e.id DESC`,
        since,
        legacy ?? body.author,
      )
      .toArray();
    return Response.json({
      circuits: rows.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        parts: row.parts,
        transistors: row.transistors === null ? null : Number(row.transistors),
        netlistable: row.netlistable === 1,
        simulatable: Number(row.simulatable) === 1,
        aiGenerated: row.ai_generated === 1,
        likes: Number(row.likes),
        opens: Number(row.opens),
        opensLastWeek: Number(row.recent),
      })),
      ...authorStats(sql, body.author),
    });
  }
  const authors = sql
    .exec<{
      author: string;
      key: string;
      circuits: number;
      components: number | null;
      transistors: number | null;
      counted: number;
      ai: number;
      netlist: number;
      likes: number;
      opens: number;
      latest: string;
    }>(
      `SELECT MAX(e.author) AS author,
              COALESCE(NULLIF(e.owner_user_id, ''), 'legacy:' || e.author)
                AS key,
              COUNT(*) AS circuits,
              SUM(${parts}) AS components, SUM(t.transistors) AS transistors,
              COUNT(t.entry_id) AS counted,
              SUM(e.ai_generated = 1) AS ai, SUM(e.netlistable = 1) AS netlist,
              SUM(${WALL_LIKES}) AS likes, SUM(${opens}) AS opens,
              MAX(e.created_at) AS latest
       FROM gallery_entries e INDEXED BY idx_gallery_entries_feed_stats_wall
       ${CURRENT_TRANSISTORS}
       WHERE e.status = 'public' AND TRIM(e.author) <> ''
       GROUP BY key
       ORDER BY circuits DESC, author COLLATE NOCASE ASC, author ASC`,
    )
    .toArray();
  return Response.json({
    authors: authors.map((row) => ({
      author: row.author,
      key: row.key,
      circuits: Number(row.circuits),
      components: row.components === null ? null : Number(row.components),
      // Counted so far: the scheduled pass counts the rest (pending).
      transistors: Number(row.transistors ?? 0),
      transistorsPending: Number(row.circuits) - Number(row.counted),
      ai: Number(row.ai),
      withNetlist: Number(row.netlist),
      likes: Number(row.likes),
      opens: Number(row.opens),
      latest: row.latest,
    })),
    mostOpened: mostOpened(sql, opens, recent, since),
  });
}

/** The public circuits opened most, at most fifty, each with its author. */
function mostOpened(
  sql: SqlStorage,
  opens: string,
  recent: string,
  since: string,
) {
  return sql
    .exec<{
      id: string;
      name: string;
      author: string;
      opens: number;
      recent: number;
    }>(
      `SELECT * FROM (
         SELECT e.id, e.name, e.author, ${opens} AS opens, ${recent} AS recent
         FROM gallery_entries e INDEXED BY idx_gallery_entries_feed_stats_wall
         WHERE e.status = 'public')
       WHERE opens > 0
       ORDER BY opens DESC, recent DESC, id ASC
       LIMIT 50`,
      since,
    )
    .toArray()
    .map((row) => ({
      id: row.id,
      name: row.name,
      author: row.author,
      opens: Number(row.opens),
      opensLastWeek: Number(row.recent),
    }));
}

/**
 * Public tag counts plus deduplicated circuit totals for each visual group,
 * and each function, implementation and attribute's circuits (#2756): every
 * count under the wall's filters, its own kind's choice left out.
 */
export function tagCounts(
  sql: SqlStorage,
  body: Record<string, unknown>,
  hasVerifiedCache?: GalleryRevisionCache<boolean>,
): Response {
  const { conditions, bindings } = feedConditions(sql, body, {
    tags: false,
    hasVerifiedCache,
  });
  const rows = sql
    .exec<{ tags: string | null }>(
      `SELECT e.tags FROM gallery_entries e WHERE ${conditions.join(" AND ")}`,
      ...bindings,
    )
    .toArray();
  const counts = new Map<string, number>();
  const groupCounts = new Map<string, number>();
  for (const row of rows) {
    const rowTags = unwrapTags(row.tags);
    for (const tag of rowTags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    // An origin tag is the Source row's, in no group.
    for (const group of new Set(
      rowTags
        .filter((tag) => !galleryOriginTagMark(tag))
        .map(galleryTagGroupOf),
    )) {
      groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1);
    }
  }
  const tags = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "en"))
    .map(([tag, count]) => ({ tag, count }));
  const groups = [...groupCounts.entries()].map(([group, count]) => ({
    group,
    count,
  }));
  let attributed = 0;
  const concepts = Object.fromEntries(
    GALLERY_CONCEPT_FILTERS.map(([filter]) => {
      const counted = feedConditions(sql, body, {
        tags: true,
        [filter]: false,
        hasVerifiedCache,
      });
      // The Design Attributes heading counts circuits, not attributes: one
      // circuit may carry several (#2751).
      if (filter === "attributes")
        attributed = Number(
          sql
            .exec<{ count: number }>(
              `SELECT COUNT(DISTINCT c.id) AS count
               FROM gallery_classification_concepts c
               JOIN gallery_entries e ON e.id = c.id
               WHERE c.kind = 'attribute' AND ${counted.conditions.join(" AND ")}`,
              ...counted.bindings,
            )
            .one().count,
        );
      return [
        filter,
        conceptCounts(sql, filter, counted.conditions, counted.bindings),
      ];
    }),
  ) as Record<GalleryConceptFilter, { id: string; count: number }[]>;
  return Response.json({ tags, groups, ...concepts, attributed });
}

/** Public contributors ranked by visible circuits and keyed by identity. */
export function authorCounts(sql: SqlStorage): Response {
  return Response.json({
    authors: contributorCounts(sql, ["e.status = 'public'"], []),
  });
}

function contributorCounts(
  sql: SqlStorage,
  conditions: readonly string[],
  bindings: readonly (string | number)[],
) {
  const rows = sql
    .exec<{
      author: string;
      owner_user_id: string | null;
      count: number;
    }>(
      `SELECT MAX(e.author) AS author, e.owner_user_id, COUNT(*) AS count
       FROM gallery_entries e
       WHERE ${conditions.join(" AND ")} AND TRIM(e.author) <> ''
       GROUP BY COALESCE(NULLIF(e.owner_user_id, ''), 'legacy:' || e.author)
       ORDER BY count DESC, author COLLATE NOCASE ASC, author ASC`,
      ...bindings,
    )
    .toArray();
  return rows.map((row) => ({
    author: row.author,
    ownerUserId: row.owner_user_id,
    count: Number(row.count),
  }));
}
