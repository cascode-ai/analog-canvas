import { validPortfolioHandle } from "../apps/editor/src/page-routes";
import { callGallery } from "./gallery-requests";
import type { GalleryEnv, GalleryEntrySummary } from "./gallery-store";
import type { Identity } from "./portfolio-identity";
import type {
  cardCredits,
  circuitTree,
  portfolioWorks,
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

async function usernames(env: GalleryEnv, people: { actor: string | null }[]) {
  const ids = [
    ...new Set(
      people.flatMap((person) => (person.actor ? [person.actor] : [])),
    ),
  ];
  const names = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 100) {
    const result = await lookup<{ names: Record<string, string> }>(env, {
      actors: ids.slice(i, i + 100),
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

export async function treeResponse(env: GalleryEnv, id: string) {
  const tree = await stored<ReturnType<typeof circuitTree>>(
    env,
    "circuit-tree",
    { id },
  );
  if (!tree) return answer({ error: "not-found" }, 404);
  const link = await usernames(env, [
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

export async function bylinesResponse(env: GalleryEnv, ids: string[]) {
  if (ids.length > 60 || ids.some((id) => !/^[a-zA-Z0-9_-]{1,100}$/u.test(id)))
    return answer({ error: "invalid-request" }, 400);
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
  const link = await usernames(
    env,
    cards.flatMap((c) => [c, ...c.fixers]),
  );
  return answer({
    cards: cards.map(({ fixers, ...card }) => ({
      ...link(card),
      fixers: fixers.map(link),
    })),
  });
}

export async function portfolioResponse(
  env: GalleryEnv,
  username: string,
  viewer?: string,
  offset = 0,
) {
  if (!validPortfolioHandle(username))
    return answer({ error: "not-found" }, 404);
  const { profile } = await lookup<{ profile: Identity | null }>(env, {
    username,
  });
  if (!profile) return answer({ error: "not-found" }, 404);
  const actor = profile.actor;
  const { circuits, reuses } = await stored<ReturnType<typeof portfolioWorks>>(
    env,
    "portfolio-works",
    { actor },
  );
  const contributions = await Promise.all(
    wallStoresOf(env, null, false).map((store) =>
      stored<ReturnType<typeof technicalCredit>>(
        store.env,
        "technical-credit",
        { actor },
      ),
    ),
  );
  const fixes = contributions
    .flatMap((c) => c.fixes)
    .sort((a, b) => b.at.localeCompare(a.at));
  const reviews = contributions
    .flatMap((c) => c.reviews)
    .sort((a, b) => b.at.localeCompare(a.at));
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
  return answer({
    username: profile.username,
    displayName: profile.displayName,
    ...profile.details,
    mine,
    pins,
    circuits: ordered,
    reuses,
    fixes,
    reviews,
    entries: entries.map(({ ownerUserId, ...entry }) => ({
      ...entry,
      canPin: mine && ownerUserId === actor,
    })),
  });
}
