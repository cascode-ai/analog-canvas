import { afterEach, expect, it, vi } from "vitest";
import { galleryFlagCommandPrefix } from "../apps/editor/src/gallery-flag-command";
import { GALLERY_SOURCES, galleryStoreName } from "./gallery-sources";
import { pair } from "./regional-resource-actions.test-support";
import {
  ORIGIN,
  adminOf,
  environment,
  extractableProjectText,
  makerOf,
  ownerAccountOf,
  projectText,
  route,
  submitOne,
  type Harness,
} from "./gallery.test-support";

afterEach(() => vi.unstubAllGlobals());

it("keeps the latest browser choice when an older command first reaches the writer late", async () => {
  const env = environment();
  const cookie = await adminOf(env);
  const id = await submitOne(env, "Ordered presentation", { cookie });
  const browser = "a".repeat(32);
  const pin = (enabled: boolean, order: number) =>
    route(
      env,
      new Request(`${ORIGIN}/api/gallery/${id}/presentation`, {
        method: "PATCH",
        headers: {
          origin: ORIGIN,
          cookie,
          "idempotency-key":
            galleryFlagCommandPrefix(browser, id, "pinned") +
            String(order).padStart(16, "0"),
        },
        body: JSON.stringify({ pinned: enabled }),
      }),
    );
  const latest = await pin(false, 2);
  expect(latest.status).toBe(200);
  expect(await latest.json()).toMatchObject({
    presentation: { pinnedAt: null },
  });
  const late = await pin(true, 1);
  expect(late.status).toBe(409);
  expect(await late.json()).toEqual({ error: "action-superseded" });
  expect((await pin(false, 2)).status).toBe(200);
  expect((await pin(true, 3)).status).toBe(200);
});

/** An Owner API token for the account `cookie` signs in. */
async function ownerTokenOf(env: Harness, cookie: string): Promise<string> {
  const response = await env.authDurable.fetch(
    new Request(`${ORIGIN}/api/auth/owner-tokens`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookie },
      body: JSON.stringify({ label: "presentation-cli" }),
    }),
  );
  return ((await response.json()) as { token: string }).token;
}

it("pins and highlights a card one key at a time, for a maintainer's session or the Owner's token (#2758)", async () => {
  const env = environment();
  const author = await makerOf(env);
  const admin = await adminOf(env);
  const id = await submitOne(env, "Presentation test ADC", { cookie: author });
  const change = (headers: Record<string, string>, body: unknown) =>
    route(
      env,
      new Request(`${ORIGIN}/api/gallery/${id}/presentation`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
  const session = (cookie: string, origin = ORIGIN) => ({ cookie, origin });
  const bearer = async (cookie: string) => ({
    Authorization: `Bearer ${await ownerTokenOf(env, cookie)}`,
  });
  const card = async () =>
    (
      await (
        await route(env, new Request(ORIGIN + "/api/gallery?source=community"))
      ).json()
    ).entries[0];
  expect((await change(session(""), { pinned: true })).status).toBe(401);
  expect((await change(session(author), { pinned: true })).status).toBe(403);
  expect((await change(session(author), { highlighted: true })).status).toBe(
    403,
  );
  expect(
    (await change(session(admin, "https://other.example"), { pinned: true }))
      .status,
  ).toBe(403);
  const maker = await change(await bearer(author), { pinned: true });
  expect(maker.status).toBe(403);
  expect(await maker.json()).toEqual({ error: "owner-only" });
  for (const body of [
    { field: "pinned", enabled: true },
    { pinned: true, highlighted: true },
    { pinned: "yes" },
    { name: true },
    {},
    [true],
  ]) {
    const refused = await change(session(admin), body);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "invalid-fields" });
  }
  expect((await change(session(admin), { pinned: true })).status).toBe(200);
  const { pinnedAt } = await card();
  expect(Date.parse(pinnedAt)).not.toBeNaN();
  const owner = await bearer(await ownerAccountOf(env));
  expect((await change(owner, { highlighted: true })).status).toBe(200);
  // A pin keeps its time: pinning it again changes nothing.
  expect((await change(owner, { pinned: true })).status).toBe(200);
  expect(await card()).toMatchObject({ id, pinnedAt, highlighted: true });
  expect((await change(owner, { pinned: false })).status).toBe(200);
  expect((await card()).pinnedAt).toBeUndefined();
  expect((await card()).highlighted).toBe(true);
  expect((await change(session(admin), { highlighted: false })).status).toBe(
    200,
  );
  expect((await card()).highlighted).toBeUndefined();
});

it("lists every managed public circuit for admins without changing ordinary order or the six-pin wall head", async () => {
  const env = environment();
  const admin = await adminOf(env);
  const flash = await submitOne(env, "Flash ADC", { cookie: admin });
  const pipeline = await submitOne(env, "Pipeline ADC", { cookie: admin });
  const request = (path: string, init?: RequestInit) =>
    route(env, new Request(ORIGIN + path, init));
  // Seven of a dataset's circuits, one more than the head holds.
  const datasets = Array.from(
    { length: 7 },
    (_, index) => `ag-${2752 + index}`,
  );
  const imported = await request("/api/gallery/sources/analoggenie/entries", {
    method: "POST",
    headers: { cookie: await ownerAccountOf(env), origin: ORIGIN },
    body: JSON.stringify({
      entries: datasets.map((id, index) => ({
        id,
        name: `Dataset ADC ${index}`,
        createdAt: `2025-0${index + 1}-01T00:00:00Z`,
        tags: ["adc"],
        projectText: projectText(`Dataset ADC ${index}`),
      })),
    }),
  });
  expect(imported.status).toBe(200);
  expect(
    (
      await request(`/api/gallery/${flash}/like`, {
        method: "POST",
        headers: { cookie: admin, origin: ORIGIN },
      })
    ).status,
  ).toBe(200);
  const change = async (id: string, input: Record<string, boolean>) => {
    expect(
      (
        await request(`/api/gallery/${id}/presentation`, {
          method: "PATCH",
          headers: { cookie: admin, origin: ORIGIN },
          body: JSON.stringify(input),
        })
      ).status,
    ).toBe(200);
  };
  const pin = async (id: string, pinned: boolean) => {
    // A millisecond apart, so their pin times order them.
    await new Promise((resolve) => setTimeout(resolve, 2));
    await change(id, { pinned });
  };
  const managedPath = "/api/gallery/presentation";
  const managed = async () => {
    const response = await request(managedPath, { headers: { cookie: admin } });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return response.json();
  };
  expect((await request(managedPath)).status).toBe(401);
  const maker = await makerOf(env);
  expect(
    (await request(managedPath, { headers: { cookie: maker } })).status,
  ).toBe(403);
  const page = async (query: string, cursor = "", limit = 3) => {
    const response = await request(
      `/api/gallery?limit=${limit}&${query}&cursor=${encodeURIComponent(cursor)}`,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      entries: { id: string; pinnedAt?: string }[];
      nextCursor: string | null;
    };
  };
  async function walk(query: string) {
    const ids: string[] = [];
    let cursor = "";
    do {
      const result = await page(query, cursor);
      ids.push(...result.entries.map((entry) => entry.id));
      expect(ids.length).toBeLessThanOrEqual(9);
      cursor = result.nextCursor ?? "";
    } while (cursor);
    return ids;
  }
  const head = async (query = "") => {
    const result = await page(`pinned=1${query}`, "", 50);
    expect(result.nextCursor).toBeNull();
    return result.entries.map((entry) => entry.id);
  };
  const orders = [
    "order=newest",
    "order=oldest",
    "order=likes",
    "order=random&seed=abc12",
    "order=parts",
    "order=fewest",
  ];
  const before = await Promise.all(orders.map(walk));
  expect(before[1]!.slice(0, 7)).toEqual(datasets);
  expect(await head()).toEqual([]);
  for (const id of [...datasets, flash]) await pin(id, true);
  // A download or an export pages the same circuits in the same order.
  expect(await Promise.all(orders.map(walk))).toEqual(before);
  // The six latest pins the filters keep, the latest first; the seventh
  // keeps its place in the list.
  expect(await head()).toEqual([flash, ...datasets.slice(2).reverse()]);
  expect(await head("&order=oldest")).toEqual(await head());
  expect(await head("&q=flash")).toEqual([flash]);
  expect(await head("&ai=0")).toEqual([flash]);
  expect(await head("&ai=dataset")).toEqual(datasets.slice(1).reverse());
  await change(flash, { highlighted: true });
  await change(pipeline, { highlighted: true });
  const list = await managed();
  expect(list.entries.map(({ id }: { id: string }) => id)).toEqual([
    flash,
    ...datasets.toReversed(),
    pipeline,
  ]);
  expect(list.homePinnedIds).toEqual(await head());
  expect(list.entries.at(-1)).toMatchObject({
    id: pipeline,
    name: "Pipeline ADC",
    highlighted: true,
  });
  expect(list.entries[0]).toMatchObject({
    id: flash,
    pinnedAt: expect.any(String),
    highlighted: true,
  });
  await change(flash, { highlighted: false });
  expect((await managed()).entries[0]).toMatchObject({
    id: flash,
    pinnedAt: list.entries[0].pinnedAt,
  });
  expect((await managed()).entries[0].highlighted).toBeUndefined();
  await pin(flash, false);
  expect(await head()).toEqual(datasets.slice(1).reverse());
  const after = await managed();
  expect(after.homePinnedIds).toEqual(datasets.slice(1).reverse());
  expect(after.entries.map(({ id }: { id: string }) => id)).toEqual([
    ...datasets.toReversed(),
    pipeline,
  ]);
  expect(await Promise.all(orders.map(walk))).toEqual(before);

  const recycled = await request(`/api/gallery/${pipeline}/recycle`, {
    method: "POST",
    headers: { cookie: admin, origin: ORIGIN },
  });
  expect(recycled.status).toBe(200);
  expect((await managed()).entries.map(({ id }: { id: string }) => id)).toEqual(
    datasets.toReversed(),
  );
});

it("reports a failed store without returning a partial presentation list", async () => {
  const env = environment();
  const admin = await adminOf(env);
  const id = await submitOne(env, "Community pin", { cookie: admin });
  const pinned = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${id}/presentation`, {
      method: "PATCH",
      headers: { cookie: admin, origin: ORIGIN },
      body: JSON.stringify({ pinned: true }),
    }),
  );
  expect(pinned.status).toBe(200);
  const list = () =>
    route(
      env,
      new Request(ORIGIN + "/api/gallery/presentation", {
        headers: { cookie: admin },
      }),
    );
  expect(await (await list()).json()).toMatchObject({ homePinnedIds: [id] });

  const stores = env.GALLERY;
  const unavailable = galleryStoreName(GALLERY_SOURCES[0]!);
  env.GALLERY = {
    getByName(name) {
      if (name !== unavailable) return stores.getByName(name);
      return {
        fetch: async () =>
          Response.json({ error: "unavailable" }, { status: 503 }),
      };
    },
  };
  const failed = await list();
  expect(failed.status).toBe(503);
  expect(failed.headers.get("cache-control")).toBe("no-store");
  expect(await failed.json()).toEqual({
    error: "gallery-presentation-unavailable",
  });
});

it("confirms a presentation change at its publication origin and replica across a lost reply", async () => {
  const { cn, overseas, publish, auth, loseNextReply } = await pair();
  const id = await publish(overseas);
  const path = `/api/gallery/${id}/presentation`;
  const admin = await auth.connect(await adminOf(auth.source));
  const update = (change: Record<string, unknown>, key: string) =>
    cn.route(
      new Request(ORIGIN + path, {
        method: "PATCH",
        headers: { origin: ORIGIN, cookie: admin, "idempotency-key": key },
        body: JSON.stringify(change),
      }),
    );
  expect(
    (await cn.call(path, "PATCH", "author", { pinned: true })).status,
  ).toBe(403);
  loseNextReply();
  expect((await update({ pinned: true }, "pin")).status).toBe(503);
  cn.restart();
  expect((await update({ pinned: true }, "pin")).status).toBe(200);
  expect((await update({ highlighted: true }, "highlight")).status).toBe(200);
  expect((await update({ pinned: true }, "pin")).status).toBe(200);
  // The pin's time travels with the replica.
  const pinnedAt: unknown[] = [];
  for (const site of [cn, overseas]) {
    const wall = await (
      await site.call("/api/gallery?source=community")
    ).json();
    expect(wall.entries[0]).toMatchObject({ id, highlighted: true });
    pinnedAt.push(wall.entries[0].pinnedAt);
  }
  expect(typeof pinnedAt[0]).toBe("string");
  expect(pinnedAt[1]).toBe(pinnedAt[0]);
  expect((await update({ pinned: false }, "unpin")).status).toBe(200);
  expect((await update({ pinned: true }, "pin")).status).toBe(409);
  const card = (await (await cn.call(`/api/gallery/${id}?summary=1`)).json())
    .entry;
  expect(card.highlighted).toBe(true);
  expect(card.pinnedAt).toBeUndefined();
  // Hidden card readings are presentation too: written at the origin, copied.
  expect((await update({ hiddenReadings: ["Gain"] }, "hide-gain")).status).toBe(
    200,
  );
  for (const site of [cn, overseas])
    expect(
      (await (await site.call(`/api/gallery/${id}?summary=1`)).json()).entry
        .hiddenReadings,
    ).toEqual(["Gain"]);
  expect((await update({ hiddenReadings: [] }, "show-gain")).status).toBe(200);
  for (const site of [cn, overseas])
    expect(
      (await (await site.call(`/api/gallery/${id}?summary=1`)).json()).entry
        .hiddenReadings,
    ).toBeUndefined();

  // CN still shows the unpinned state when its forwarding route is disabled.
  const writerAdmin = await adminOf(auth.source);
  const locallyPinned = await overseas.route(
    new Request(ORIGIN + path, {
      method: "PATCH",
      headers: { origin: ORIGIN, cookie: writerAdmin },
      body: JSON.stringify({ pinned: true }),
    }),
  );
  expect(locallyPinned.status).toBe(200);
  cn.env.RESOURCE_ACTION_PEER = "";
  expect((await update({ pinned: false }, "fallback")).status).toBe(409);
  expect((await update({ pinned: false }, "unpin")).status).toBe(409);
});

it("acknowledges the writer's Pin before replication and confirms the local copy after a lost reply", async () => {
  const { cn, overseas, publish, auth, loseNextReply } = await pair();
  const id = await publish(overseas);
  const path = `/api/gallery/${id}/presentation`;
  const admin = await auth.connect(await adminOf(auth.source));
  const pin = () =>
    cn.route(
      new Request(ORIGIN + path, {
        method: "PATCH",
        headers: {
          origin: ORIGIN,
          cookie: admin,
          "idempotency-key": "pin-async",
          prefer: "respond-async",
        },
        body: JSON.stringify({ pinned: true }),
      }),
    );
  loseNextReply();
  expect((await pin()).status).toBe(503);
  const accepted = await pin();
  expect(accepted.status).toBe(202);
  const { propagation, presentation } = await accepted.json();
  expect(propagation).toMatchObject({
    writer: "overseas",
    epoch: expect.any(String),
    sequence: expect.any(Number),
  });
  const statusPath =
    path +
    "/sync?" +
    new URLSearchParams({
      writer: propagation.writer,
      epoch: propagation.epoch,
      sequence: String(propagation.sequence),
    });
  const status = () =>
    cn.route(new Request(ORIGIN + statusPath, { headers: { cookie: admin } }));
  expect((await cn.call(statusPath)).status).toBe(403);
  expect(await (await status()).json()).toEqual({ state: "syncing" });
  const writer = await (
    await overseas.call(`/api/gallery/${id}?summary=1`)
  ).json();
  expect(writer.entry.pinnedAt).toBe(presentation.pinnedAt);
  const replica = await (await cn.call(`/api/gallery/${id}?summary=1`)).json();
  expect(replica.entry.pinnedAt).toBeUndefined();

  const sync = (site: typeof cn, suffix: string, body?: string) =>
    site.route(
      new Request(ORIGIN + "/api/resource-sync/gallery/" + suffix, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: "Bearer " + site.env.RESOURCE_SYNC_TOKEN },
        ...(body === undefined ? {} : { body }),
      }),
    );
  const local = await (await sync(cn, "status")).json();
  const change = await sync(
    overseas,
    `changes?after=${local.received.sequence}`,
  );
  expect((await sync(cn, "changes", await change.text())).status).toBe(200);
  expect(await (await status()).json()).toMatchObject({
    state: "synced",
    pinnedAt: presentation.pinnedAt,
  });
});

it.each(["cn", "overseas"] as const)(
  "confirms a foreign presentation write from %s even if catch-up for a later unrelated write fails",
  async (entranceRegion) => {
    const pairOfSites = await pair();
    const { cn, overseas, publish, auth } = pairOfSites;
    const entrance = pairOfSites[entranceRegion];
    const writer = entrance === cn ? overseas : cn;
    const id = await publish(writer);
    const unrelated = await publish(writer);
    const authorityAdmin = await adminOf(auth.source);
    const domesticAdmin = await auth.connect(authorityAdmin);
    const mark = (site: typeof writer, entry: string) =>
      site.route(
        new Request(`${ORIGIN}/api/gallery/${entry}/presentation`, {
          method: "PATCH",
          headers: {
            origin: ORIGIN,
            cookie: site === cn ? domesticAdmin : authorityAdmin,
          },
          body: JSON.stringify({ highlighted: true }),
        }),
      );
    const stores = writer.env.GALLERY;
    let addUnrelatedWrite = true;
    writer.env.GALLERY = {
      getByName(name) {
        const store = stores.getByName(name);
        return {
          async fetch(url, init) {
            if (addUnrelatedWrite && url.endsWith("/resource-sync/status")) {
              addUnrelatedWrite = false;
              expect((await mark(writer, unrelated)).status).toBe(200);
            }
            return store.fetch(url, init);
          },
        };
      },
    };
    pairOfSites.beforeNextCatchup(async () => pairOfSites.loseNextCatchup());
    const response = await mark(entrance, id);
    for (const site of [entrance, writer]) {
      const result = await site.call(`/api/gallery/${id}?summary=1`);
      expect((await result.json()).entry.highlighted).toBe(true);
    }
    expect(response.status, await response.text()).toBe(200);
  },
);

it("grants and revokes Verified on community and dataset circuits for admins and Owner tokens, lists them in managed presentation, and replicates across regions", async () => {
  const env = environment();
  const author = await makerOf(env);
  const admin = await adminOf(env);
  const ownerCookie = await ownerAccountOf(env);
  const ownerBearer = {
    Authorization: `Bearer ${await ownerTokenOf(env, ownerCookie)}`,
  };
  const authorBearer = {
    Authorization: `Bearer ${await ownerTokenOf(env, author)}`,
  };
  const communityId = await submitOne(env, "Verified OTA", { cookie: author });
  const imported = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/sources/analoggenie/entries`, {
      method: "POST",
      headers: { cookie: ownerCookie, origin: ORIGIN },
      body: JSON.stringify({
        entries: [
          {
            id: "ag-9001",
            name: "Verified Dataset LNA",
            tags: ["lna"],
            projectText: projectText("Verified Dataset LNA"),
          },
        ],
      }),
    }),
  );
  expect(imported.status).toBe(200);

  const patch = (id: string, headers: Record<string, string>, body: unknown) =>
    route(
      env,
      new Request(`${ORIGIN}/api/gallery/${id}/presentation`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
  const session = (cookie: string, origin = ORIGIN) => ({ cookie, origin });

  expect(
    (await patch(communityId, session(""), { verified: true })).status,
  ).toBe(401);
  expect(
    (await patch(communityId, session(author), { verified: true })).status,
  ).toBe(403);
  expect(
    (await patch(communityId, authorBearer, { verified: true })).status,
  ).toBe(403);
  for (const invalid of [{ verified: 1 }, { pinned: true, verified: true }]) {
    expect((await patch(communityId, session(admin), invalid)).status).toBe(
      400,
    );
  }

  const verifiedCommunity = await patch(communityId, session(admin), {
    verified: true,
  });
  expect(verifiedCommunity.status).toBe(200);
  expect(await verifiedCommunity.json()).toEqual({
    id: communityId,
    status: "public",
    presentation: { verified: true },
  });

  const verifiedDataset = await patch("ag-9001", ownerBearer, {
    verified: true,
  });
  expect(verifiedDataset.status).toBe(200);
  expect(await verifiedDataset.json()).toEqual({
    id: "ag-9001",
    status: "public",
    presentation: { verified: true },
  });

  // Wall summaries and entry summaries expose verified: true.
  const wall = await (
    await route(env, new Request(`${ORIGIN}/api/gallery`))
  ).json();
  expect(
    wall.entries.find((e: { id: string }) => e.id === communityId)?.verified,
  ).toBe(true);
  expect(
    wall.entries.find((e: { id: string }) => e.id === "ag-9001")?.verified,
  ).toBe(true);

  // Managed presentation list includes verified-only entries across stores.
  const managed = await (
    await route(
      env,
      new Request(`${ORIGIN}/api/gallery/presentation`, {
        headers: { cookie: admin },
      }),
    )
  ).json();
  expect(managed.entries.map((e: { id: string }) => e.id).sort()).toEqual(
    ["ag-9001", communityId].sort(),
  );
  expect(
    managed.entries.every((e: { verified?: boolean }) => e.verified === true),
  ).toBe(true);

  // Ordered browser command supersede works for verified too.
  const browser = "b".repeat(32);
  const late = await patch(
    communityId,
    {
      ...session(admin),
      "idempotency-key":
        galleryFlagCommandPrefix(browser, communityId, "verified") +
        String(1).padStart(16, "0"),
    },
    { verified: false },
  );
  expect(late.status).toBe(200);
  const newer = await patch(
    communityId,
    {
      ...session(admin),
      "idempotency-key":
        galleryFlagCommandPrefix(browser, communityId, "verified") +
        String(3).padStart(16, "0"),
    },
    { verified: true },
  );
  expect(newer.status).toBe(200);
  const stale = await patch(
    communityId,
    {
      ...session(admin),
      "idempotency-key":
        galleryFlagCommandPrefix(browser, communityId, "verified") +
        String(2).padStart(16, "0"),
    },
    { verified: false },
  );
  expect(stale.status).toBe(409);

  // Clearing verified omits the field from summaries and drops it from managed presentation.
  const cleared = await patch("ag-9001", session(admin), { verified: false });
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toEqual({
    id: "ag-9001",
    status: "public",
    presentation: { verified: false },
  });
  const detailAfterClear = await (
    await route(env, new Request(`${ORIGIN}/api/gallery/ag-9001?summary=1`))
  ).json();
  expect(detailAfterClear.entry.verified).toBeUndefined();
  const managedAfterClear = await (
    await route(
      env,
      new Request(`${ORIGIN}/api/gallery/presentation`, {
        headers: { cookie: admin },
      }),
    )
  ).json();
  expect(managedAfterClear.entries.map((e: { id: string }) => e.id)).toEqual([
    communityId,
  ]);

  // Regional async write + sync status confirms verified across cn and overseas.
  const { cn, overseas, publish, auth } = await pair();
  const regionalId = await publish(overseas);
  const domesticAdmin = await auth.connect(await adminOf(auth.source));
  const asyncAccepted = await cn.route(
    new Request(`${ORIGIN}/api/gallery/${regionalId}/presentation`, {
      method: "PATCH",
      headers: {
        origin: ORIGIN,
        cookie: domesticAdmin,
        "idempotency-key": "verify-async",
        prefer: "respond-async",
      },
      body: JSON.stringify({ verified: true }),
    }),
  );
  expect(asyncAccepted.status).toBe(202);
  const acceptedPayload = await asyncAccepted.json();
  expect(acceptedPayload.presentation).toEqual({ verified: true });
  const sync = (site: typeof cn, suffix: string, body?: string) =>
    site.route(
      new Request(ORIGIN + "/api/resource-sync/gallery/" + suffix, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: "Bearer " + site.env.RESOURCE_SYNC_TOKEN },
        ...(body === undefined ? {} : { body }),
      }),
    );
  const local = await (await sync(cn, "status")).json();
  const delta = await sync(
    overseas,
    `changes?after=${local.received.sequence}`,
  );
  expect((await sync(cn, "changes", await delta.text())).status).toBe(200);
  const syncStatusUrl =
    `${ORIGIN}/api/gallery/${regionalId}/presentation/sync?` +
    new URLSearchParams({
      writer: acceptedPayload.propagation.writer,
      epoch: acceptedPayload.propagation.epoch,
      sequence: String(acceptedPayload.propagation.sequence),
    });
  const syncStatus = await cn.route(
    new Request(syncStatusUrl, { headers: { cookie: domesticAdmin } }),
  );
  expect(await syncStatus.json()).toMatchObject({
    state: "synced",
    verified: true,
  });
});

it("clears Verified when drawing or Project content changes while preserving Verified on metadata updates and maintenance passes", async () => {
  const env = environment();
  const author = await makerOf(env);
  const admin = await adminOf(env);
  const owner = await ownerAccountOf(env);
  const id = await submitOne(env, "Initial OTA", { cookie: author });

  const setVerified = async (entryId: string, enabled = true) => {
    const res = await route(
      env,
      new Request(`${ORIGIN}/api/gallery/${entryId}/presentation`, {
        method: "PATCH",
        headers: {
          cookie: admin,
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ verified: enabled }),
      }),
    );
    expect(res.status).toBe(200);
  };
  const summaryOfEntry = async (entryId: string) => {
    const res = await route(
      env,
      new Request(`${ORIGIN}/api/gallery/${entryId}?summary=1`),
    );
    expect(res.status).toBe(200);
    return (
      (await res.json()) as {
        entry: {
          verified?: boolean;
          previewRevision: string;
          curationRevision: number;
        };
      }
    ).entry;
  };

  await setVerified(id, true);
  expect((await summaryOfEntry(id)).verified).toBe(true);

  // 1. Metadata-only details PATCH preserves Verified.
  const detailsRes = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${id}`, {
      method: "PATCH",
      headers: {
        cookie: author,
        origin: ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Renamed OTA",
        description: "Updated description only",
      }),
    }),
  );
  expect(detailsRes.status).toBe(200);
  const afterDetails = await summaryOfEntry(id);
  expect(afterDetails.verified).toBe(true);

  // 2. Curation PATCH (tags/attention) preserves Verified.
  const curationRes = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${id}/curation`, {
      method: "PATCH",
      headers: {
        cookie: author,
        origin: ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        tags: ["ota", "cmos"],
        expectedPreviewRevision: afterDetails.previewRevision,
        expectedCurationRevision: afterDetails.curationRevision,
      }),
    }),
  );
  expect(curationRes.status).toBe(200);
  expect((await summaryOfEntry(id)).verified).toBe(true);

  // 3. Other presentation flags preserve Verified.
  expect(
    (
      await route(
        env,
        new Request(`${ORIGIN}/api/gallery/${id}/presentation`, {
          method: "PATCH",
          headers: {
            cookie: admin,
            origin: ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({ highlighted: true }),
        }),
      )
    ).status,
  ).toBe(200);
  expect((await summaryOfEntry(id)).verified).toBe(true);

  // 4. Maintenance passes (schema-current, netlist-badges, label-looks-store) preserve Verified.
  expect(
    (
      await route(
        env,
        new Request(`${ORIGIN}/api/gallery/maintenance/schema-current`, {
          method: "POST",
          headers: {
            cookie: admin,
            origin: ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({ apply: true }),
        }),
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await route(
        env,
        new Request(`${ORIGIN}/api/gallery/maintenance/netlist-badges`, {
          method: "POST",
          headers: {
            cookie: admin,
            origin: ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({ limit: 50 }),
        }),
      )
    ).status,
  ).toBe(200);
  const fullBeforeLabel = (await (
    await route(env, new Request(`${ORIGIN}/api/gallery/${id}`))
  ).json()) as { projectText: string; entry: { schemaVersion: number } };
  const labelStoreRes = await env.GALLERY.getByName("gallery").fetch(
    "https://gallery/label-looks-store",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id,
        originalProjectText: fullBeforeLabel.projectText,
        projectText: fullBeforeLabel.projectText,
        schemaVersion: fullBeforeLabel.entry.schemaVersion,
        svgText: '<svg viewBox="0 0 120 90"></svg>',
      }),
    },
  );
  expect(labelStoreRes.status).toBe(200);
  expect((await summaryOfEntry(id)).verified).toBe(true);

  // 5. Community PUT changing drawing/Project content clears Verified.
  const putRes = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${id}`, {
      method: "PUT",
      headers: {
        cookie: author,
        origin: ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Renamed OTA",
        description: "Updated circuit drawing",
        tags: ["ota"],
        projectText: extractableProjectText("Renamed OTA"),
      }),
    }),
  );
  expect(putRes.status).toBe(200);
  expect((await summaryOfEntry(id)).verified).toBeUndefined();

  // 6. Re-verify the updated drawing, then restore the earlier version -> clears Verified.
  await setVerified(id, true);
  expect((await summaryOfEntry(id)).verified).toBe(true);
  const versionsRes = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${id}/versions`),
  );
  const versionsPayload = (await versionsRes.json()) as {
    versions: Array<{ versionId: string }>;
  };
  const previousVersionId = versionsPayload.versions[0]?.versionId ?? "";
  expect(previousVersionId.length).toBeGreaterThan(0);
  const restoreRes = await route(
    env,
    new Request(
      `${ORIGIN}/api/gallery/${id}/versions/${previousVersionId}/restore`,
      {
        method: "POST",
        headers: { cookie: author, origin: ORIGIN },
      },
    ),
  );
  expect(restoreRes.status).toBe(200);
  expect((await summaryOfEntry(id)).verified).toBeUndefined();

  // 7. Direct DO update-entry changing Project clears Verified.
  await setVerified(id, true);
  expect((await summaryOfEntry(id)).verified).toBe(true);
  const directUpdate = await env.GALLERY.getByName("gallery").fetch(
    "https://gallery/update-entry",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id,
        projectText: extractableProjectText("Direct update"),
        schemaVersion: fullBeforeLabel.entry.schemaVersion,
        svgText: '<svg viewBox="0 0 200 100"></svg>',
      }),
    },
  );
  expect(directUpdate.status).toBe(200);
  expect((await summaryOfEntry(id)).verified).toBeUndefined();

  // 8. Dataset import: identical Project re-import preserves Verified; modified Project or dataset fix clears Verified.
  const initialDatasetProject = projectText("Dataset Folded Cascode");
  const importDataset = (text: string, description = "Initial") =>
    route(
      env,
      new Request(`${ORIGIN}/api/gallery/sources/analoggenie/entries`, {
        method: "POST",
        headers: {
          cookie: owner,
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          entries: [
            {
              id: "ag-9002",
              name: "Dataset Folded Cascode",
              description,
              tags: ["ota"],
              projectText: text,
            },
          ],
        }),
      }),
    );
  expect((await importDataset(initialDatasetProject)).status).toBe(200);
  await setVerified("ag-9002", true);
  expect((await summaryOfEntry("ag-9002")).verified).toBe(true);

  // Re-importing identical Project with updated description preserves Verified.
  expect(
    (await importDataset(initialDatasetProject, "Refined description")).status,
  ).toBe(200);
  expect((await summaryOfEntry("ag-9002")).verified).toBe(true);

  // Fixing dataset drawing via PUT clears Verified.
  const fixRes = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/ag-9002`, {
      method: "PUT",
      headers: {
        cookie: admin,
        origin: ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectText: extractableProjectText("Dataset Folded Cascode"),
      }),
    }),
  );
  expect(fixRes.status).toBe(200);
  expect((await summaryOfEntry("ag-9002")).verified).toBeUndefined();

  // Re-verify, then re-import changed Project via POST /sources/<key>/entries -> clears Verified.
  await setVerified("ag-9002", true);
  expect((await summaryOfEntry("ag-9002")).verified).toBe(true);
  expect(
    (await importDataset(initialDatasetProject, "Back to v1")).status,
  ).toBe(200);
  expect((await summaryOfEntry("ag-9002")).verified).toBeUndefined();
});
