import {
  creditMetrics,
  directoryGroups,
  contributorsPerPage,
  profileRecordsShown,
} from "../apps/editor/src/gallery-contributors";
import { validPortfolioHandle } from "../apps/editor/src/page-routes";
import { callGallery } from "./gallery-requests";
import type { GalleryEnv, GalleryEntrySummary } from "./gallery-store";
import { portfolioBatchSize, type Identity } from "./portfolio-identity";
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

async function usernames(env: GalleryEnv, people: { actor: string | null }[]) {
  const ids = [
    ...new Set(
      people.flatMap((person) => (person.actor ? [person.actor] : [])),
    ),
  ];
  const names = new Map<string, string>();
  for (const actors of actorBatches(ids)) {
    const result = await lookup<{ names: Record<string, string> }>(env, {
      actors,
    });
    for (const [id, name] of Object.entries(result.names)) names.set(id, name);
  }
  return <T extends { actor: string | null; author: string }>({
    actor,
    ...person
  }: T) => ({
    ...person,
    author: publicName(person.author),
    username: actor ? names.get(actor) : undefined,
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

type CardCredit = ReturnType<typeof cardCredits>[number];
async function publicCredits(env: GalleryEnv, cards: CardCredit[]) {
  const link = await usernames(
    env,
    cards.flatMap((c) => [c, ...c.fixers]),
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
export async function bylinesResponse(env: GalleryEnv, ids: string[]) {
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
  const link = await publicCredits(env, cards);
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
async function directoryCounts(storesOfWall: ReturnType<typeof wallStoresOf>) {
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
  return totals;
}

function circularSlice(items: string[], start: number, limit: number) {
  if (!items.length) return [];
  const offset = start % items.length;
  const part = items.slice(offset, offset + limit);
  return part.concat(items.slice(0, Math.min(offset, limit - part.length)));
}

function weeklyCandidates(actors: string[], start: number, size: number) {
  if (actors.length <= portfolioBatchSize) return actors;
  const selected = circularSlice(actors, start, size);
  // Spread reserves across the rest of the ring. A cluster of unavailable
  // accounts next to this week's primary slots shouldn't empty the image.
  const slots = portfolioBatchSize - size;
  const stride = (actors.length - size) / slots;
  for (let i = 0; i < slots; i++) {
    const index = (start + size + Math.floor(i * stride)) % actors.length;
    selected.push(...actors.slice(index, index + 1));
  }
  return selected;
}

export async function contributorNames(env: GalleryEnv) {
  const counts = await directoryCounts(wallStoresOf(env, null, false));
  const actors = [...counts]
    .filter(([, c]) => c.circuits || c.fixes || c.reviews)
    .sort(
      ([leftActor, left], [rightActor, right]) =>
        right.circuits - left.circuits ||
        right.fixes - left.fixes ||
        right.reviews - left.reviews ||
        leftActor.localeCompare(rightActor),
    )
    .map(([actor]) => actor);
  if (!actors.length) return [];
  // Walk the identity ring in equal turns, independent of credit totals.
  // One directory batch includes reserves for hidden and nonhuman accounts.
  const size = 24;
  const week = Math.floor((Date.now() - Date.UTC(1970, 0, 5)) / 604800000);
  const candidates = weeklyCandidates(actors, week * size, size);
  const { people } = await lookup<{ people: Contributor[] }>(env, {
    directory: true,
    actors: candidates,
  });
  const visible = new Map(
    people
      .filter((person) => !person.ai)
      .map((person) => [person.actor, person.displayName]),
  );
  const names = (ids: string[]) =>
    ids.flatMap((actor) => visible.get(actor) ?? []);
  if (actors.length <= portfolioBatchSize)
    return circularSlice(names(candidates), week * size, size);
  // Everyone gets a primary turn. Vary who fills an unused place so a
  // hidden neighbour doesn't give the same account every extra turn.
  const primary = names(candidates.slice(0, size));
  if (primary.length === size) return primary;
  const reserves = names(candidates.slice(size));
  return primary.concat(circularSlice(reserves, week, size - primary.length));
}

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
  // The answer names the columns and groups worth showing: a credit no
  // one in the group has, or a group with no one, is left out.
  function page<T>(
    rows: T[],
    count: (r: T) => number,
    tie: (r: T) => string,
    shown: { metrics?: string[]; groups?: string[] } = {},
  ) {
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
      ...shown,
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
      { metrics: ["circuits"] },
    );
  }
  const totals = await directoryCounts(storesOfWall);
  const groups = new Set<boolean>();
  const metrics = new Set<string>(["circuits"]);
  function include(actor: string, ai: boolean) {
    groups.add(ai);
    const counts = totals.get(actor);
    if (counts && ai === (group === "ai"))
      for (const key of creditMetrics) if (counts[key] > 0) metrics.add(key);
  }
  const people = (
    await Promise.all(
      [...actorBatches([...totals.keys()])].map(async (actors) => {
        const batch = await lookup<{
          people: Contributor[];
          membership?: { ai: boolean; positions: number[] }[];
        }>(env, { directory: true, actors, query });
        if (batch.membership) {
          for (const { ai, positions } of batch.membership)
            for (const position of positions) include(actors[position]!, ai);
        } else {
          // Unfiltered reads and older account authorities return all names.
          for (const person of batch.people) include(person.actor, person.ai);
        }
        return batch.people;
      }),
    )
  ).flat();
  const members = people.flatMap(({ actor, username, displayName, ai }) => {
    const counts = totals.get(actor);
    return counts && ai === (group === "ai")
      ? [{ username, displayName, ...counts }]
      : [];
  });
  // A rank by a credit lists only those who have it; a search finds anyone.
  const rows = members.filter((row) =>
    query
      ? row.username.includes(query) ||
        row.displayName.toLowerCase().includes(query)
      : row[metric] > 0,
  );
  return page(
    rows,
    (r) => r[metric],
    (r) => r.username,
    {
      metrics: creditMetrics.filter((key) => metrics.has(key)),
      groups: directoryGroups.filter((key) =>
        key === "datasets"
          ? storesOfWall.some((store) => store.source)
          : groups.has(key === "ai"),
      ),
    },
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
  // Views are public facts about public circuits; a hidden profile already
  // answered 404 to everyone but its owner.
  const insights = profile.human;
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
        : params.get("records") === "1"
          ? "contributions"
          : params.get("overview") === "1"
            ? "overview"
            : "everything";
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
  if (view === "contributions") {
    // The contribution records alone, for a profile already showing its
    // works and counts. "everything" (no view named) answers tabs from
    // before `overview` and `records`.
    const [{ reuses }, contributions] = await Promise.all([
      stored<ReturnType<typeof portfolioWorks>>(env, "portfolio-works", {
        actor,
      }),
      Promise.all(
        wallStoresOf(env, null, false).map((store) =>
          stored<ReturnType<typeof technicalCredit>>(
            store.env,
            "technical-credit",
            { actor },
          ),
        ),
      ),
    ]);
    // Each store lists its latest; the merge keeps the latest of them all.
    const newest = <T extends { at: string }>(rows: T[]) =>
      rows
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, profileRecordsShown);
    return answer({
      reuses,
      fixes: newest(contributions.flatMap((c) => c.fixes)),
      reviews: newest(contributions.flatMap((c) => c.reviews)),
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
