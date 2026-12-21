// The community wall with the reference datasets in it (#1697): one wall,
// one order, and totals, filter counts and tag counts that add up across
// the community store and every dataset's. One dataset's wall, or the
// community's alone, is the same read over one store.

import { galleryAliasTagGroups } from "../apps/editor/src/gallery-concepts";
import { withGalleryStore } from "./gallery-datasets";
import {
  comparePresentationOrder,
  GALLERY_PINNED_LIMIT,
} from "../apps/editor/src/gallery-presentation-order";
import type { GalleryPresentationList } from "./gallery-presentation";
import { callGallery } from "./gallery-requests";
import { GALLERY_SOURCES, type GallerySource } from "./gallery-sources";
import type { GalleryEnv } from "./gallery-store";
import {
  compareWallKeys,
  requestedSearch,
  wallOrder,
  wallPageLimit,
  type WallSortKey,
} from "./gallery-store-wall";
import {
  GALLERY_CONCEPT_FILTERS,
  type GalleryConceptFilter,
} from "./gallery-store-classification";

interface WallPage {
  entries?: (Record<string, unknown> & {
    sortKey: WallSortKey;
    cursor: string;
  })[];
  nextCursor?: string | null;
  total?: number;
  filterCounts?: Record<string, unknown>;
  [field: string]: unknown;
}

/** A store a wall reads, and the dataset it holds (null: the community's). */
export interface WallStore {
  env: GalleryEnv;
  source: GallerySource | null;
  /** The requested wall's primary store; survives entry-store filtering. */
  primary: boolean;
}

/**
 * The stores a wall request reads: one dataset's (its `env` already that
 * store), the community's alone, or the community's and every dataset's.
 */
export function wallStoresOf(
  env: GalleryEnv,
  source: GallerySource | null,
  communityOnly: boolean,
): WallStore[] {
  if (source) return [{ env, source, primary: true }];
  if (communityOnly) return [{ env, source: null, primary: true }];
  return [
    { env, source: null, primary: true },
    ...GALLERY_SOURCES.map((each) => ({
      env: withGalleryStore(env, each),
      source: each,
      primary: false,
    })),
  ];
}

/**
 * How a circuit was made, as one store answers the choice: AI generated
 * (the AI mark), made by hand (a community circuit without it), or from a
 * reference dataset (whose circuits carry no mark). A store that holds
 * none of the chosen kind is asked for none.
 */
function storeBody(
  body: Record<string, unknown>,
  store: WallStore,
): Record<string, unknown> {
  if (body.ai === "human")
    return { ...body, ai: store.source ? "none" : "human" };
  if (body.ai === "dataset")
    return { ...body, ai: store.source ? null : "none" };
  return body;
}

/** An additional dataset that fails adds nothing; the primary keeps its errors. */
function readStore<T>(
  store: WallStore,
  operation: "list" | "tags",
  body: Record<string, unknown>,
): Promise<T | null> {
  // Earlier stores filter every saved pass, including private ones. Only a
  // store that implements the reader-scoped operation can contribute a match.
  const scoped = body.sim === true && body.simOwner !== true;
  const read = scoped ? operation + "-by-visible-sim" : operation;
  return callGallery<T>(store.env, read, storeBody(body, store)).then(
    ({ status, payload }) => {
      if (scoped && status === 404) return null;
      return store.primary || status === 200 ? payload : null;
    },
    (error: unknown) => {
      if (store.primary) throw error;
      return null;
    },
  );
}

/** One operation in every store. */
async function everyStore<T>(
  stores: readonly WallStore[],
  operation: "list" | "tags",
  body: Record<string, unknown>,
): Promise<(T | null)[]> {
  return Promise.all(
    stores.map((store) => readStore<T>(store, operation, body)),
  );
}

/** Counts added key by key, nested records too. */
function addCounts(
  into: Record<string, unknown>,
  from: Record<string, unknown> | undefined,
): Record<string, unknown> {
  for (const [key, value] of Object.entries(from ?? {})) {
    if (typeof value === "number") into[key] = Number(into[key] ?? 0) + value;
    else if (value && typeof value === "object")
      into[key] = addCounts(
        { ...((into[key] as Record<string, unknown> | undefined) ?? {}) },
        value as Record<string, unknown>,
      );
  }
  return into;
}

/**
 * A page of the wall. Each store answers its first page after the cursor
 * in the same order; the page is the first of all of them, and the last
 * one's cursor resumes every store. Made by hand counts the community's
 * unmarked circuits, Datasets every dataset's. Contributors stay the
 * community's; on the merged wall `sources` says how many of each
 * dataset's circuits the filtered wall holds.
 */
/**
 * Resolve `tier=auto` across every participating store in this wall scope so
 * an unverified secondary store does not fall back to `all` when another
 * store in the scope already has verified circuits.
 */
async function resolveWallTier(
  stores: readonly WallStore[],
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (body.tier !== "auto" || stores.length <= 1) return body;
  const flags = await Promise.all(
    stores.map((store) =>
      callGallery<{ hasVerified?: boolean }>(
        store.env,
        "has-verified",
        {},
      ).then(
        ({ status, payload }) => status === 200 && payload.hasVerified === true,
        (error: unknown) => {
          if (store.primary) throw error;
          return false;
        },
      ),
    ),
  );
  return {
    ...body,
    tier: flags.some(Boolean) ? "verified" : "all",
  };
}

export async function wallList(
  stores: readonly WallStore[],
  rawBody: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const body = await resolveWallTier(stores, rawBody);
  if (body.pinned === true) return pinnedHead(stores, body);
  const statistics = !body.cursor;
  const answers = await Promise.all(
    stores.map((store) => {
      const entries = store.source
        ? body.ai !== "human" && body.ai !== "ai"
        : body.ai !== "dataset";
      if (!entries && !statistics) return null;
      return readStore<WallPage>(store, "list", {
        ...body,
        entries,
        statistics,
        cacheStatistics: true,
        simCount: body.simOwner === true,
        sortKeys: true,
      });
    }),
  );
  const first = answers.find((_, index) => stores[index]!.primary) ?? {};
  const { order } = wallOrder(body);
  const limit = wallPageLimit(body);
  const pages = answers.filter((page): page is WallPage => page !== null);
  const merged = pages
    .flatMap((page) => page.entries ?? [])
    .sort((left, right) => compareWallKeys(order, left.sortKey, right.sortKey));
  const page = merged.slice(0, limit);
  const more =
    merged.length > limit || pages.some((each) => each.nextCursor != null);
  const countOf = (answer: WallPage | null, key: string) =>
    Number(answer?.filterCounts?.[key] ?? 0);
  const filterCounts = pages.some((answer) => answer.filterCounts)
    ? {
        ...answers.reduce<Record<string, unknown>>(
          (sum, answer) => addCounts(sum, answer?.filterCounts),
          {},
        ),
        human: answers.reduce(
          (sum, answer, index) =>
            stores[index]!.source ? sum : sum + countOf(answer, "human"),
          0,
        ),
        datasets: answers.reduce(
          (sum, answer, index) =>
            stores[index]!.source
              ? sum + countOf(answer, "ai") + countOf(answer, "human")
              : sum,
          0,
        ),
      }
    : undefined;
  const merging = stores.length > 1;
  const search = requestedSearch(body);
  return {
    ...first,
    ...(search !== null ? { search: search.trim() } : {}),
    entries: page.map(({ sortKey: _key, cursor: _cursor, ...entry }) => entry),
    nextCursor: more && page.length > 0 ? page.at(-1)!.cursor : null,
    ...(!body.cursor
      ? {
          total: pages.reduce((sum, each) => sum + Number(each.total ?? 0), 0),
          authors: first.authors ?? [],
        }
      : {}),
    ...(filterCounts ? { filterCounts } : {}),
    ...(merging && !body.cursor
      ? {
          sources: Object.fromEntries(
            stores.flatMap((store, index) =>
              store.source
                ? [[store.source.key, Number(answers[index]?.total ?? 0)]]
                : [],
            ),
          ),
        }
      : {}),
  };
}

/**
 * The wall's head (#2758): every store's pinned circuits under the same
 * filters and search, last pinned first, at most six. No counts, no pages.
 */
async function pinnedHead(
  stores: readonly WallStore[],
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const pages = await everyStore<{
    entries?: (Record<string, unknown> & { id: string; pinnedAt?: string })[];
  }>(stores, "list", { ...body, statistics: false });
  const entries = pages
    .flatMap((page) => page?.entries ?? [])
    .sort(comparePresentationOrder)
    .slice(0, GALLERY_PINNED_LIMIT);
  const search = requestedSearch(body);
  return {
    entries,
    nextCursor: null,
    ...(pages.some((page) => !Array.isArray(page?.entries))
      ? { partialPins: true }
      : {}),
    ...(search !== null ? { search: search.trim() } : {}),
  };
}

/** Settings needs the whole wall's presentation, or an explicit failure. */
export async function managedGalleryPresentation(
  env: GalleryEnv,
): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  try {
    const pages = await Promise.all(
      wallStoresOf(env, null, false).map(async (store) => {
        const { status, payload } = await callGallery<
          Pick<GalleryPresentationList, "entries">
        >(store.env, "managed-presentation", {});
        if (status !== 200 || !Array.isArray(payload.entries))
          throw new Error("Gallery store unavailable");
        return payload.entries;
      }),
    );
    const entries = pages.flat().sort(comparePresentationOrder);
    const homePinnedIds = entries
      .filter((entry) => entry.pinnedAt)
      .slice(0, GALLERY_PINNED_LIMIT)
      .map((entry) => entry.id);
    return Response.json(
      { entries, homePinnedIds } satisfies GalleryPresentationList,
      { headers },
    );
  } catch {
    return Response.json(
      { error: "gallery-presentation-unavailable" },
      { status: 503, headers },
    );
  }
}

type ConceptCounts = Record<
  GalleryConceptFilter,
  { id: string; count: number }[]
>;

/** Tag, family and concept counts of the wall, sorted as one store sorts them. */
export async function wallTagCounts(
  stores: readonly WallStore[],
  rawBody: Record<string, unknown>,
): Promise<
  {
    tags: { tag: string; count: number }[];
    /** The group of each tag spelled as an alias, so the first paint needs none. */
    tagGroups: Record<string, string>;
    groups: { group: string; count: number }[];
    attributed: number;
  } & ConceptCounts
> {
  const body = await resolveWallTier(stores, rawBody);
  const answers = await everyStore<
    {
      tags?: { tag: string; count: number }[];
      groups?: { group: string; count: number }[];
      attributed?: number;
    } & Partial<ConceptCounts>
  >(stores, "tags", body);
  const tags = new Map<string, number>();
  const groups = new Map<string, number>();
  let attributed = 0;
  const concepts = new Map(
    GALLERY_CONCEPT_FILTERS.map(([filter]) => [
      filter,
      new Map<string, number>(),
    ]),
  );
  for (const answer of answers) {
    for (const { tag, count } of answer?.tags ?? [])
      tags.set(tag, (tags.get(tag) ?? 0) + count);
    for (const { group, count } of answer?.groups ?? [])
      groups.set(group, (groups.get(group) ?? 0) + count);
    attributed += Number(answer?.attributed ?? 0);
    // A store from before #2756 answers no concept counts and adds none.
    for (const [filter, counts] of concepts)
      for (const { id, count } of answer?.[filter] ?? [])
        counts.set(id, (counts.get(id) ?? 0) + count);
  }
  const sorted = (counts: Map<string, number>) =>
    [...counts.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "en"),
    );
  return {
    tags: sorted(tags).map(([tag, count]) => ({ tag, count })),
    tagGroups: galleryAliasTagGroups([...tags.keys()]) ?? {},
    groups: [...groups.entries()].map(([group, count]) => ({ group, count })),
    attributed,
    ...(Object.fromEntries(
      [...concepts].map(([filter, counts]) => [
        filter,
        sorted(counts).map(([id, count]) => ({ id, count })),
      ]),
    ) as ConceptCounts),
  };
}

/**
 * The Owner's numbers (#1446): the community's authors, or one author's
 * circuits, with opens in all and in the last seven days (UTC, today
 * included); the most opened circuits come from the whole wall, the
 * reference datasets' too.
 */
export async function ownerData(
  env: GalleryEnv,
  author: string | null,
): Promise<unknown> {
  const since = new Date(Date.now() - 6 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  if (author)
    return (await callGallery(env, "owner-data", { author, since })).payload;
  const [community, ...datasets] = await Promise.all(
    wallStoresOf(env, null, false).map((store) =>
      callGallery<{
        mostOpened?: { opens: number; opensLastWeek: number }[];
      }>(store.env, "owner-data", { since }).then(({ payload }) => payload),
    ),
  );
  return {
    ...community,
    mostOpened: [community, ...datasets]
      .flatMap((payload) => payload?.mostOpened ?? [])
      .sort(
        (left, right) =>
          right.opens - left.opens || right.opensLastWeek - left.opensLastWeek,
      )
      .slice(0, 50),
  };
}
