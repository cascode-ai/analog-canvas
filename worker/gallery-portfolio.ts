import {
  creditMetrics,
  directoryGroups,
  contributorsPerPage,
} from "../apps/editor/src/gallery-contributors";
import { validPortfolioHandle } from "../apps/editor/src/page-routes";
import { callGallery } from "./gallery-requests";
import type { GalleryEnv, GalleryEntrySummary } from "./gallery-store";
import {
  canReadTraffic,
  portfolioBatchSize,
  type Identity,
} from "./portfolio-identity";
import type {
  contributorCountsByActor,
  cardCredits,
  circuitTree,
  portfolioWorks,
  previewCounts,
  technicalCredit,
} from "./gallery-store-credit";
import { wallStoresOf } from "./gallery-wall-merge";
import { gallerySourceOfEntryId } from "./gallery-sources";
import { publicName } from "./open-circuit";
import { answer } from "./regional-auth-contract";

async function lookup<T>(env: GalleryEnv, input: object): Promise<T> {
  const response = await env.AUTH?.getByName("auth").fetch(
    "https://auth/internal/portfolio",
    { method: "POST", body: JSON.stringify(input) },
  );
  if (!response?.ok) throw Error("Identity unavailable");
  return response.json();
}

function* actorBatches(ids: string[]) {
  for (let i = 0; i < ids.length; i += portfolioBatchSize)
    yield ids.slice(i, i + portfolioBatchSize);
}

async function usernames(
  env: GalleryEnv,
  people: { actor: string | null }[],
  cards?: { viewer: string | undefined },
) {
  const ids = [
    ...new Set(
      people.flatMap((person) => (person.actor ? [person.actor] : [])),
    ),
  ];
  const names = new Map<string, string>();
  const traffic = new Set<string>();
  for (const actors of actorBatches(ids)) {
    const result = await lookup<{
      names: Record<string, string>;
      traffic?: string[];
    }>(env, {
      actors,
      ...(cards ? { cards: true, viewer: cards.viewer } : {}),
    });
    for (const actor of result.traffic ?? []) traffic.add(actor);
    for (const [id, name] of Object.entries(result.names)) names.set(id, name);
  }
  return <
    T extends { actor: string | null; author: string; opens?: number | null },
  >({
    actor,
    opens,
    ...person
  }: T) => ({
    ...person,
    author: publicName(person.author),
    username: actor ? names.get(actor) : undefined,
    ...(opens !== undefined && actor && traffic.has(actor) ? { opens } : {}),
  });
}

async function stored<T>(
  env: GalleryEnv,
  operation: string,
  input: Record<string, unknown>,
) {
  const { status, payload } = await callGallery<T>(env, operation, input);
  if (status !== 200) throw Error("Gallery unavailable");
  return payload;
}

type CardCredit = Omit<ReturnType<typeof cardCredits>[number], "opens">;
async function publicCredits(
  env: GalleryEnv,
  cards: CardCredit[],
  options?: { viewer: string | undefined },
) {
  const link = await usernames(
    env,
    cards.flatMap((c) => [c, ...c.fixers]),
    options,
  );
  return <T extends CardCredit>({ fixers, ...card }: T) => ({
    ...link(card),
    fixers: fixers.map(link),
  });
}

export async function treeResponse(env: GalleryEnv, id: string) {
  const tree = await stored<ReturnType<typeof circuitTree>>(
    env,
    "circuit-tree",
    { id },
  );
  if (!tree) return answer({ error: "not-found" }, 404);
  const link = await publicCredits(env, [
    tree.current,
    ...tree.upstream,
    ...tree.downstream,
  ]);
  return answer({
    current: link(tree.current),
    upstream: tree.upstream.map(link),
    downstream: tree.downstream.map(link),
    unavailable: tree.unavailable,
  });
}

function invalidBatch(ids: string[]) {
  return (
    ids.length > 60 || ids.some((id) => !/^[a-zA-Z0-9_-]{1,100}$/u.test(id))
  );
}
export async function bylinesResponse(
  env: GalleryEnv,
  ids: string[],
  viewer?: string,
) {
  if (invalidBatch(ids)) return answer({ error: "invalid-request" }, 400);
  const cards = (
    await Promise.all(
      wallStoresOf(env, null, false).map((store) => {
        const keys = ids.filter(
          (id) => gallerySourceOfEntryId(id)?.key === store.source?.key,
        );
        return keys.length
          ? stored<ReturnType<typeof cardCredits>>(store.env, "card-credits", {
              ids: keys,
            })
          : [];
      }),
    )
  ).flat();
  const link = await publicCredits(env, cards, { viewer });
  return answer({ cards: cards.map(link) });
}

export async function visibleProfile(
  env: GalleryEnv,
  username: string,
  viewer?: string,
) {
  if (!validPortfolioHandle(username)) return null;
  return (await lookup<{ profile: Identity | null }>(env, { username, viewer }))
    .profile;
}

type Contributor = Pick<Identity, "actor" | "username" | "displayName"> & {
  ai: boolean;
};
export async function directoryResponse(
  env: GalleryEnv,
  params: URLSearchParams,
) {
  const query = (params.get("q") ?? "").trim().toLowerCase().replace(/^@/u, "");
  const group = params.get("group") ?? "people";
  const metric = creditMetrics.find(
    (key) => key === (params.get("sort") ?? "circuits"),
  );
  const offset = Number(params.get("offset") ?? 0);
  const limit = Math.min(
    contributorsPerPage,
    Number(params.get("limit") ?? contributorsPerPage),
  );
  const direction = params.get("direction") ?? "desc";
  if (
    !directoryGroups.some((key) => key === group) ||
    !metric ||
    query.length > 80 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    !["asc", "desc"].includes(direction)
  )
    return answer({ error: "invalid-request" }, 400);
  function page<T>(rows: T[], count: (r: T) => number, tie: (r: T) => string) {
    rows.sort(
      (a, b) =>
        (direction === "asc" ? 1 : -1) * (count(a) - count(b)) ||
        (tie(a) < tie(b) ? -1 : tie(a) > tie(b) ? 1 : 0),
    );
    return answer({
      total: rows.length,
      rows: rows
        .slice(offset, offset + limit)
        .map((row, i) => ({ ...row, rank: offset + i + 1 })),
    });
  }
  const storesOfWall = wallStoresOf(env, null, false);
  if (group === "datasets") {
    const datasets = await Promise.all(
      storesOfWall.flatMap(({ env: store, source }) =>
        source &&
        (source.name.toLowerCase().includes(query) ||
          source.key.includes(query))
          ? [
              stored<{ count: number }>(store, "public-count", {}).then(
                ({ count }) => ({ ...source, circuits: count }),
              ),
            ]
          : [],
      ),
    );
    return page(
      datasets,
      (r) => r.circuits,
      (r) => r.key,
    );
  }
  const stores = await Promise.all(
    storesOfWall.map((store) =>
      stored<ReturnType<typeof contributorCountsByActor>>(
        store.env,
        "contributor-counts",
        { includeWorks: !store.source },
      ),
    ),
  );
  const totals = new Map<string, ReturnType<typeof previewCounts>>();
  for (const store of stores)
    for (const { actor, ...counts } of store) {
      const row = totals.get(actor);
      if (!row) totals.set(actor, counts);
      else {
        row.fixes += counts.fixes;
        row.reviews += counts.reviews;
      }
    }
  const ids = [...totals.keys()];
  const rows = [];
  for (const actors of actorBatches(ids)) {
    const { people } = await lookup<{ people: Contributor[] }>(env, {
      directory: true,
      actors,
    });
    for (const { actor, username, displayName, ai } of people) {
      if (
        ai !== (group === "ai") ||
        !(username.includes(query) || displayName.toLowerCase().includes(query))
      )
        continue;
      const counts = totals.get(actor);
      if (counts) rows.push({ username, displayName, ...counts });
    }
  }
  return page(
    rows,
    (r) => r[metric],
    (r) => r.username,
  );
}

export async function contributorProfiles(env: GalleryEnv, ids: string[]) {
  if (invalidBatch(ids)) return answer({ error: "invalid-request" }, 400);
  const actors = await stored<string[]>(env, "contributor-actors", { ids });
  const { names } = await lookup<{ names: Record<string, string> }>(env, {
    actors,
  });
  return answer({ names });
}

export async function portfolioResponse(
  env: GalleryEnv,
  username: string,
  params: URLSearchParams,
  viewer?: string,
) {
  const profile = await visibleProfile(env, username, viewer);
  if (!profile) return answer({ error: "not-found" }, 404);
  const actor = profile.actor;
  const insights = canReadTraffic(profile, viewer);
  const offset = Math.max(
    0,
    Math.min(
      Number.MAX_SAFE_INTEGER,
      Math.trunc(Number(params.get("offset"))) || 0,
    ),
  );
  const view =
    params.get("preview") === "1"
      ? "preview"
      : params.has("insights")
        ? "insights"
        : params.get("overview") === "1"
          ? "overview"
          : "records";
  if (view === "insights") {
    const period = params.get("insights") ?? "";
    if (!insights) return answer({ error: "not-found" }, 404);
    if (!["7", "30", "90"].includes(period))
      return answer({ error: "invalid-period" }, 400);
    return answer(
      await stored(env, "portfolio-insights", {
        actor,
        days: Number(period),
        offset,
      }),
    );
  }
  if (view === "preview") {
    const stores = await Promise.all(
      wallStoresOf(env, null, false).map((store) =>
        stored<ReturnType<typeof previewCounts>>(store.env, "preview-counts", {
          actor,
          includeWorks: !store.source,
        }),
      ),
    );
    const counts = { circuits: 0, reuses: 0, fixes: 0, reviews: 0 };
    for (const target of stores) {
      counts.circuits += target.circuits;
      counts.reuses += target.reuses;
      counts.fixes += target.fixes;
      counts.reviews += target.reviews;
    }
    return answer({
      username: profile.username,
      displayName: profile.displayName,
      affiliation: profile.details.affiliation,
      counts,
    });
  }
  const overview = view === "overview";
  const [{ circuits, reuses }, contributions] = await Promise.all([
    stored<ReturnType<typeof portfolioWorks>>(env, "portfolio-works", {
      actor,
      overview,
    }),
    Promise.all(
      wallStoresOf(env, null, false).map((store) =>
        overview
          ? stored<ReturnType<typeof previewCounts>>(
              store.env,
              "preview-counts",
              { actor, includeWorks: false },
            )
          : stored<ReturnType<typeof technicalCredit>>(
              store.env,
              "technical-credit",
              { actor },
            ),
      ),
    ),
  ]);
  const mine = viewer === actor;
  const pins = profile.pins.filter((id) =>
    circuits.some((c) => c.id === id && c.owned),
  );
  const ordered = circuits
    .map((c) => c.id)
    .sort((a, b) => (pins.indexOf(a) + 1 || 7) - (pins.indexOf(b) + 1 || 7));
  const page = ordered.slice(offset, offset + 30);
  const { entries } = await stored<{ entries: GalleryEntrySummary[] }>(
    env,
    "list",
    { portfolioIds: page, statistics: false, viewerId: viewer ?? "" },
  );
  const header = {
    username: profile.username,
    displayName: profile.displayName,
    ...profile.details,
    mine,
    insights: insights || undefined,
    pins,
    entries: entries.map(({ ownerUserId, ...entry }) => ({
      ...entry,
      canPin: mine && ownerUserId === actor,
    })),
  };
  if (overview && typeof reuses === "number") {
    const counts = { circuits: ordered.length, reuses, fixes: 0, reviews: 0 };
    for (const target of contributions) {
      if (typeof target.fixes === "number") counts.fixes += target.fixes;
      if (typeof target.reviews === "number") counts.reviews += target.reviews;
    }
    return answer({ ...header, counts });
  }
  const fixes = contributions
    .flatMap((c) => (Array.isArray(c.fixes) ? c.fixes : []))
    .sort((a, b) => b.at.localeCompare(a.at));
  const reviews = contributions
    .flatMap((c) => (Array.isArray(c.reviews) ? c.reviews : []))
    .sort((a, b) => b.at.localeCompare(a.at));
  return answer({ ...header, circuits: ordered, reuses, fixes, reviews });
}
