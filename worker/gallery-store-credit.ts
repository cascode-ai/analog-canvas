import { AI_SEATS } from "./auth";
import { profileRecordsShown } from "../apps/editor/src/gallery-contributors";
import { gallerySourceOfEntryId } from "./gallery-sources";
import type { GalleryRevisionCache } from "./gallery-store-wall-cache";
import type { SqlStorage } from "./gallery-store";
import { activeReviews } from "./gallery-store-reviews";
import { publicName } from "./open-circuit";
import type { GalleryOrigin } from "./gallery-lineage";
import { VIEWS_SINCE } from "../apps/editor/src/gallery-views";
import { PERIOD_VIEWS } from "./gallery-store-views";

// A curator can sign the publication of a child attributed to its parent's
// account (#2658). Only AI seats can take over another seat's work (#1499).
// A legacy seat without a creation grant has no reliable pre-transfer actor
// unless the Owner recorded the current seat's credit (gallery-creator-credit).
const seats = AI_SEATS.map(({ userId }) => "'" + userId + "'").join(",");
export const humanProviders = "('email','github','google')";
const publisher = "json_extract(e.open_circuit,'$.history[0].publisher')";
// The table stores Project and SVG payloads before the grant ledger. Keep
// scans on cards and read the local provider by key only for legacy claims.
const cardsTable = "gallery_entries e INDEXED BY idx_gallery_entries_card";
const creator = `CASE WHEN json_extract(e.open_circuit,'$.history[0].target')='new'
 THEN CASE WHEN json_type(e.open_circuit,'$.originalActor') IS NOT NULL
 THEN json_extract(e.open_circuit,'$.originalActor')
 WHEN ${publisher} IN (${seats}) THEN ${publisher}
 WHEN e.owner_user_id IN (${seats}) AND json_array_length(e.open_circuit,'$.history')>1 THEN NULL
 ELSE e.owner_user_id END
 WHEN json_extract(e.open_circuit,'$.legacyCredit.actor') = e.owner_user_id THEN e.owner_user_id
 WHEN e.owner_user_id NOT IN (${seats}) AND
 (SELECT legacy.submitter_provider FROM gallery_entries legacy WHERE legacy.id=e.id)
 IN ${humanProviders} THEN e.owner_user_id END`;
const origins = `${cardsTable}, json_each(e.open_circuit,'$.sources') s`;
const source = "json_extract(s.value,'$.entryId')";

export function reuseCounts(
  sql: SqlStorage,
  ids: string[],
  cache?: GalleryRevisionCache<Record<string, number>>,
): Record<string, number> {
  if (!ids.length || ids.every((id) => gallerySourceOfEntryId(id))) return {};
  // Visibility and open_circuit change the same revision on either writer.
  const count = () =>
    Object.fromEntries(
      sql
        .exec<{ src: string; n: number }>(
          `SELECT ${source} AS src, COUNT(DISTINCT e.id) AS n
 FROM ${origins}
 WHERE e.status='public' GROUP BY src`,
        )
        .toArray()
        .map((row) => [row.src, row.n]),
    );
  return cache ? cache.read(sql, "reuse", count) : count();
}

type Work = {
  id: string;
  name: string;
  author: string;
  actor: string | null;
  revisionId: string | null;
};
const byline = `CASE WHEN (${creator}) IS NOT e.owner_user_id
 AND json_extract(e.open_circuit,'$.history[0].target')='new'
 THEN COALESCE(json_extract(e.open_circuit,'$.original'),e.author)
 ELSE e.author END`;
const work = `e.id,e.name,${byline} AS author,${creator} AS actor,
 CASE WHEN json_extract(e.open_circuit,'$.drawing') IS NOT NULL
 THEN json_extract(e.open_circuit,'$.current') END AS revisionId`;

// A period of whole UTC days ending today, never before views began.
function period(days: number) {
  const date = new Date();
  const end = date.toISOString().slice(0, 10);
  date.setUTCDate(date.getUTCDate() - days + 1);
  const start = date.toISOString().slice(0, 10);
  return { start: start < VIEWS_SINCE ? VIEWS_SINCE : start, end };
}

export function cardCredits(sql: SqlStorage, ids: string[]) {
  const cards = sql
    .exec<Work>(
      `SELECT ${work} FROM ${cardsTable} WHERE e.status='public'
 AND e.id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(ids),
    )
    .toArray();
  return cards.map(fixerCredits(sql, ids));
}

function fixerCredits(sql: SqlStorage, ids: string[]) {
  type Fixer = { id: string; actor: string; author: string };
  const fixes = sql
    .exec<Fixer>(
      `SELECT e.id,f.editor_id AS actor,f.editor_name AS author
 FROM entry_fixes f JOIN ${cardsTable} ON e.id=f.entry_id WHERE e.status='public'
 AND f.kind='edit' AND e.id IN (SELECT value FROM json_each(?)) ORDER BY f.created_at,f.id`,
      JSON.stringify(ids),
    )
    .toArray();
  const byWork = new Map<string, Map<string, Fixer>>();
  for (const fix of fixes) {
    const people = byWork.get(fix.id) ?? new Map<string, Fixer>();
    people.set(fix.actor || fix.author, fix);
    byWork.set(fix.id, people);
  }
  return <T extends Work>(card: T) => ({
    ...card,
    fixers: [...(byWork.get(card.id)?.values() ?? [])],
  });
}

type Edge = Work & {
  kind: GalleryOrigin["kind"];
  revision: string;
  contributor: string;
};
function group(edges: Edge[]) {
  const groups = new Map<
    string,
    Work & {
      kinds: string[];
      revisions: { id: string; kind: string; author: string }[];
    }
  >();
  for (const { kind, revision, contributor, ...card } of edges) {
    const item = groups.get(card.id) ?? {
      ...card,
      kinds: [] as string[],
      revisions: [] as { id: string; kind: string; author: string }[],
    };
    if (!item.kinds.includes(kind)) item.kinds.push(kind);
    if (!item.revisions.some((r) => r.id === revision && r.kind === kind))
      item.revisions.push({
        id: revision,
        kind,
        author: publicName(contributor),
      });
    groups.set(card.id, item);
  }
  return [...groups.values()];
}
const edge = `json_extract(s.value,'$.revisionId') AS revision,json_extract(s.value,'$.kind') AS kind,
json_extract(s.value,'$.contributor') AS contributor`;
export function circuitTree(sql: SqlStorage, id: string) {
  const current = sql
    .exec<Work & { sources: string | null }>(
      `SELECT ${work},json_extract(e.open_circuit,'$.sources') AS sources FROM ${cardsTable}
 WHERE e.id=? AND e.status='public'`,
      id,
    )
    .toArray()[0];
  if (!current) return null;
  const { sources, ...card } = current;
  const up = sql
    .exec<Edge>(
      `SELECT ${work},${edge} FROM json_each(?) s CROSS JOIN ${cardsTable}
 ON e.id=${source} WHERE e.status='public' ORDER BY s.key`,
      sources,
    )
    .toArray();
  const down = sql
    .exec<Edge>(
      `SELECT ${work},${edge} FROM ${origins} WHERE e.status='public' AND ${source}=? ORDER BY e.id,s.key`,
      id,
    )
    .toArray();
  const upstream = group(up),
    downstream = group(down);
  const attach = fixerCredits(
    sql,
    [card, ...upstream, ...downstream].map((item) => item.id),
  );
  return {
    current: attach(card),
    upstream: upstream.map(attach),
    downstream: downstream.map(attach),
    unavailable: up.length < JSON.parse(sources ?? "[]").length,
  };
}

const creditedOwner = `COALESCE((${creator}),e.owner_user_id)`;
const other = (who: string) =>
  `e.status='public' AND ${creditedOwner} IS NOT ${who}`;
const authored = `FROM ${cardsTable}
 WHERE e.status='public' AND (e.owner_user_id=? OR json_extract(e.open_circuit,'$.history[0].target')='new')
 AND (${creator})=?`;
// Expand confirmed sources before looking up each original by id. Joining
// the two public sets first multiplies the cost by the author's catalog.
const reusePairs = (
  who = "?",
) => `FROM ${origins} CROSS JOIN originals o ON o.id=${source}
 WHERE e.status='public' AND json_array_length(e.open_circuit,'$.sources')>0 AND (${creator})<>${who} GROUP BY e.id,o.id`;
const eligibleFixes = (
  all = false,
) => `FROM entry_fixes f CROSS JOIN ${cardsTable} ON f.entry_id=e.id
 WHERE ${all ? "" : "f.editor_id=? AND "} f.kind='edit' AND ${other(all ? "f.editor_id" : "?")}`;
const technicalReview =
  "r.visibility='public' AND r.verdict IN ('issue','pass')";
const eligibleReviews = `FROM ${activeReviews} r CROSS JOIN ${cardsTable} ON r.entry_id=e.id
 WHERE r.reviewer_id=? AND ${technicalReview} AND ${other("?")}`;

// Each store sends one count vector per credited actor. Source and target
// ids are local to the community store. Technical targets have unique prefixes.
export function contributorCountsByActor(
  sql: SqlStorage,
  includeWorks: boolean,
) {
  type Row = ReturnType<typeof previewCounts> & { actor: string };
  const rows = new Map<string, Row>();
  function add(key: keyof ReturnType<typeof previewCounts>, query: string) {
    for (const { actor, n } of sql
      .exec<{ actor: string | null; n: number }>(query)
      .toArray()) {
      if (!actor) continue;
      const row = rows.get(actor) ?? {
        actor,
        circuits: 0,
        reuses: 0,
        fixes: 0,
        reviews: 0,
      };
      row[key] = n;
      rows.set(actor, row);
    }
  }
  if (includeWorks) {
    add(
      "circuits",
      `SELECT ${creator} AS actor, COUNT(*) n FROM ${cardsTable} WHERE e.status='public' GROUP BY actor`,
    );
    add(
      "reuses",
      `WITH originals AS (SELECT e.id,${creator} AS actor FROM ${cardsTable} WHERE e.status='public')
      SELECT actor,COUNT(*) n FROM (SELECT o.actor ${reusePairs("o.actor")}) GROUP BY actor`,
    );
  }
  add(
    "fixes",
    `SELECT f.editor_id AS actor, COUNT(DISTINCT e.id) n ${eligibleFixes(true)} GROUP BY actor`,
  );
  // Resolve each reviewed work once, even when thousands of reviews refer
  // to it. Keep SQLite on the card index under production table statistics.
  add(
    "reviews",
    `WITH targets AS MATERIALIZED (
      SELECT e.id,${creditedOwner} AS owner FROM (SELECT DISTINCT entry_id FROM entry_reviews) ids
      CROSS JOIN ${cardsTable} ON e.id=ids.entry_id WHERE e.status='public'
    ) SELECT r.reviewer_id AS actor, COUNT(DISTINCT t.id) n
      FROM targets t CROSS JOIN ${activeReviews} r ON r.entry_id=t.id
      WHERE ${technicalReview} AND t.owner IS NOT r.reviewer_id GROUP BY actor`,
  );
  return [...rows.values()];
}

function personalReuses(sql: SqlStorage, actor: string) {
  return sql
    .exec<{ n: number }>(
      `WITH originals AS (SELECT e.id ${authored})
    SELECT COUNT(*) n FROM (SELECT 1 ${reusePairs()})`,
      actor,
      actor,
      actor,
    )
    .one().n;
}

// Keep review notes, revision histories and individual targets inside
// the store for previews. Reference stores supply technical credit only.
export function previewCounts(
  sql: SqlStorage,
  actor: string,
  includeWorks: boolean,
) {
  const count = (query: string, ...params: string[]) =>
    sql.exec<{ n: number }>(query, ...params).one().n;
  return {
    circuits: includeWorks
      ? count(`SELECT COUNT(*) n ${authored}`, actor, actor)
      : 0,
    reuses: includeWorks ? personalReuses(sql, actor) : 0,
    fixes: count(
      `SELECT COUNT(DISTINCT e.id) n ${eligibleFixes()}`,
      actor,
      actor,
    ),
    reviews: count(
      `SELECT COUNT(DISTINCT e.id) n ${eligibleReviews}`,
      actor,
      actor,
    ),
  };
}

export function portfolioInsights(
  sql: SqlStorage,
  actor: string,
  days: number,
  offset: number,
  cache: GalleryRevisionCache<Record<string, number>>,
) {
  const { start, end } = period(days);
  const daily = sql
    .exec<{ day: string; views: number }>(
      `WITH works AS (SELECT e.id ${authored})
     SELECT o.day,SUM(o.opens) AS views FROM works w CROSS JOIN gallery_entry_opens o
     ON o.entry_id=w.id AND o.day BETWEEN ? AND ? GROUP BY o.day ORDER BY o.day`,
      actor,
      actor,
      start,
      end,
    )
    .toArray();
  // Only circuits viewed in the period are listed; `quiet` counts the rest.
  const rows = sql
    .exec<{ id: string; name: string; views: number; likes: number }>(
      `SELECT id,name,views,likes FROM (SELECT e.id,e.name,e.created_at,${PERIOD_VIEWS} AS views,
     (SELECT COALESCE(SUM(hearts),0) FROM gallery_likes WHERE entry_id=e.id) AS likes
     ${authored}) WHERE views>0 ORDER BY views DESC,created_at DESC,id LIMIT 31 OFFSET ?`,
      start,
      end,
      actor,
      actor,
      offset,
    )
    .toArray();
  // The Reuses column shows when any of the author's circuits was reused,
  // whichever page is shown; the cached map covers every source.
  const viewed = sql
    .exec<{ id: string; views: number }>(
      `SELECT e.id,${PERIOD_VIEWS} AS views ${authored}`,
      start,
      end,
      actor,
      actor,
    )
    .toArray();
  const works = viewed.map((row) => row.id);
  const reuses = reuseCounts(sql, works, cache);
  return {
    since: VIEWS_SINCE,
    start,
    end,
    daily,
    views: daily.reduce((total, row) => total + row.views, 0),
    entries: rows
      .slice(0, 30)
      .map((row) => ({ ...row, reuses: reuses[row.id] ?? 0 })),
    more: rows.length > 30,
    quiet: viewed.filter((row) => !row.views).length,
    reused: works.some((id) => (reuses[id] ?? 0) > 0),
  };
}

export function portfolioWorks(
  sql: SqlStorage,
  actor: string,
  overview = false,
) {
  const circuits = sql
    .exec<{ id: string; owned: number }>(
      `SELECT e.id,e.owner_user_id=? AS owned ${authored} ORDER BY e.created_at DESC,e.id`,
      actor,
      actor,
      actor,
    )
    .toArray();
  if (overview) return { circuits, reuses: personalReuses(sql, actor) };
  const reuses = sql
    .exec<{
      id: string;
      name: string;
      author: string;
      at: string;
      sourceId: string;
      sourceName: string;
      revision: string;
    }>(
      `WITH originals AS (
 SELECT e.id,e.name ${authored})
 SELECT e.id,e.name,${byline} AS author,e.created_at AS at,o.id AS sourceId,o.name AS sourceName,MIN(json_extract(s.value,'$.revisionId')) AS revision
 ${reusePairs()} ORDER BY e.created_at DESC,e.id,o.id LIMIT ${profileRecordsShown}`,
      actor,
      actor,
      actor,
    )
    .toArray();
  return {
    circuits,
    reuses: reuses.map(publicWork),
  };
}
function publicWork<T extends { author: string }>(row: T) {
  return { ...row, author: publicName(row.author) };
}
type RecordTarget = {
  id: string;
  name: string;
  author: string;
  recordId: string;
  at: string;
};
// Rank narrow keys before loading notes. Limiting raw rows first would
// let repeated reports on one drawing crowd other drawings off the page.
function latestTargets(source: string, record: "f" | "r") {
  const direction = record === "f" ? "DESC" : "ASC";
  return `WITH ranked AS (
    SELECT e.id,${record}.id AS recordId,${record}.created_at AS at,
      ROW_NUMBER() OVER (PARTITION BY e.id ORDER BY ${record}.created_at DESC,${record}.id ${direction}) AS position
    ${source}
  ), latest AS (
    SELECT id,recordId,at FROM ranked WHERE position=1
    ORDER BY at DESC,recordId ${direction} LIMIT ${profileRecordsShown}
  ) SELECT e.id,e.name,${byline} AS author,l.recordId,l.at
    ${record === "r" ? ",r.verdict AS kind,r.note" : ""}
    FROM latest l CROSS JOIN ${cardsTable} ON e.id=l.id
    ${record === "r" ? "CROSS JOIN entry_reviews r ON r.id=l.recordId" : ""}
    ORDER BY l.at DESC,l.recordId ${direction}`;
}
export function technicalCredit(sql: SqlStorage, actor: string) {
  const fixes = sql
    .exec<RecordTarget>(latestTargets(eligibleFixes(), "f"), actor, actor)
    .toArray();
  const reviews = sql
    .exec<RecordTarget & { kind: string }>(
      latestTargets(eligibleReviews, "r"),
      actor,
      actor,
    )
    .toArray();
  return { fixes: fixes.map(publicWork), reviews: reviews.map(publicWork) };
}
// A count row can describe an owner with only transferred or unresolved
// work. A profile action needs at least one unambiguous public authorship.
export function contributorActors(sql: SqlStorage, ids: string[]) {
  return sql
    .exec<{ id: string }>(
      `SELECT DISTINCT e.owner_user_id AS id FROM ${cardsTable}
 WHERE e.status='public' AND e.owner_user_id IN (SELECT value FROM json_each(?))
 AND e.owner_user_id=(${creator})`,
      JSON.stringify(ids),
    )
    .toArray()
    .map((row) => row.id);
}
export function ownedWorks(sql: SqlStorage, actor: string) {
  return sql
    .exec<{ id: string }>(
      `SELECT e.id FROM ${cardsTable} WHERE e.status='public'
 AND e.owner_user_id=? AND (${creator})=?`,
      actor,
      actor,
    )
    .toArray()
    .map((row) => row.id);
}
