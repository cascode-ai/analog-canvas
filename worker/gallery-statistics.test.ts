import { expect, it } from "vitest";
import { GALLERY_SOURCES } from "./gallery-sources";
import {
  type Harness,
  ORIGIN,
  environment,
  extractableProjectText,
  makerOf,
  ownerAccountOf,
  route,
  submitOne,
} from "./gallery.test-support";

function aggregateQueries(env: Harness, store = "source:analoggenie") {
  return (env.galleryStoreQueries.get(store) ?? []).filter((query) =>
    /^\s*SELECT (?:COUNT|MAX|json_extract)/iu.test(query),
  );
}

async function wallFixture() {
  const env = environment();
  const owner = await ownerAccountOf(env);
  const importEntry = async (
    name = "Dataset",
    tags = ["amplifier"],
    id = "ag-1",
    source = "analoggenie",
  ) => {
    const response = await route(
      env,
      new Request(`${ORIGIN}/api/gallery/sources/${source}/entries`, {
        method: "POST",
        headers: {
          Origin: ORIGIN,
          Cookie: owner,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          entries: [
            { id, name, tags, projectText: extractableProjectText(name) },
          ],
        }),
      }),
    );
    expect(response.status).toBe(200);
  };
  const read = async (query = "", cookie = owner) => {
    const response = await route(
      env,
      new Request(`${ORIGIN}/api/gallery?${query}`, {
        headers: { Cookie: cookie },
      }),
    );
    expect(response.status).toBe(200);
    return response.json() as Promise<{
      entries: { id: string }[];
      nextCursor: string | null;
      total?: number;
      search?: string;
      authors?: { author: string; count: number }[];
      sources?: Record<string, number>;
      filterCounts?: Record<string, unknown>;
    }>;
  };
  await importEntry();
  return { env, owner, read, importEntry };
}

it("reads only community entries for human pages while keeping the first page's dataset facet", async () => {
  const { env, owner, read } = await wallFixture();
  const ids = [];
  for (let index = 0; index < 3; index++)
    ids.push(await submitOne(env, `Human ${index}`, { cookie: owner }));
  env.galleryStoreCalls.length = 0;
  const first = await read("ai=0&limit=2");
  expect(first.total).toBe(3);
  expect(first.filterCounts).toMatchObject({ human: 3, datasets: 1 });
  expect(first.sources?.analoggenie).toBe(0);
  const calls = env.galleryStoreCalls.filter(
    (call) => call.operation === "list",
  );
  // The community store and every dataset's.
  expect(calls).toHaveLength(GALLERY_SOURCES.length + 1);
  expect(calls.find((call) => call.store === "gallery")?.body).toMatchObject({
    entries: true,
    statistics: true,
  });
  for (const call of calls.filter((call) => call.store !== "gallery"))
    expect(call.body).toMatchObject({ entries: false, statistics: true });
  for (const [store, queries] of env.galleryStoreQueries)
    if (store !== "gallery")
      expect(
        queries.filter((query) => /^\s*SELECT e.id FROM/u.test(query)),
      ).toEqual([]);

  env.galleryStoreCalls.length = 0;
  for (const queries of env.galleryStoreQueries.values()) queries.length = 0;
  const second = await read(
    `ai=0&limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`,
  );
  expect(
    [...first.entries, ...second.entries].map((entry) => entry.id).sort(),
  ).toEqual(ids.sort());
  expect(env.galleryStoreCalls).toMatchObject([
    {
      store: "gallery",
      operation: "list",
      body: { entries: true, statistics: false },
    },
  ]);
  for (const field of ["total", "filterCounts", "authors", "sources"])
    expect(second).not.toHaveProperty(field);
  for (const [store, queries] of env.galleryStoreQueries) {
    if (store !== "gallery") expect(queries).toEqual([]);
    expect(
      queries.filter((query) => /^\s*SELECT (?:COUNT|MAX)/iu.test(query)),
    ).toEqual([]);
  }
});

it("keeps search and primary-wall semantics when dataset cursors skip community", async () => {
  const { env, read, importEntry } = await wallFixture();
  await importEntry("Dataset second", ["amplifier"], "ag-2");
  const first = await read("ai=dataset&q=dataset&limit=1");
  expect(first.authors).toEqual([]);
  expect(first.search).toBe("dataset");
  env.galleryStoreCalls.length = 0;
  const second = await read(
    `ai=dataset&q=dataset&limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`,
  );
  expect(second.search).toBe("dataset");
  expect(second.entries).toHaveLength(1);
  expect(env.galleryStoreCalls.every((call) => call.store !== "gallery")).toBe(
    true,
  );

  const namespace = env.GALLERY;
  env.GALLERY = {
    getByName(name: string) {
      if (name === "source:analoggenie")
        return {
          fetch: async () => {
            throw new Error("dataset offline");
          },
        };
      return namespace.getByName(name);
    },
  };
  expect((await read("ai=dataset")).total).toBe(0);
  await expect(read("ai=dataset&cursor=2020-01-01|x")).resolves.toMatchObject({
    entries: [],
  });
  await expect(read("source=analoggenie")).rejects.toThrow("dataset offline");
});

it("invalidates cached marks after recomputation without another import", async () => {
  const { env, read } = await wallFixture();
  const state = env.galleryStoreStates.get("source:analoggenie")!;
  state.storage.sql.exec(
    "UPDATE gallery_entries SET netlistable = 0, netlistable_version = 0",
  );
  const query = "source=analoggenie&netlistable=1";
  expect((await read(query)).total).toBe(0);
  env.galleryStoreQueries.get("source:analoggenie")!.length = 0;
  expect((await read(query)).total).toBe(0);
  expect(aggregateQueries(env)).toEqual([]);
  const refresh = await env.GALLERY.getByName("source:analoggenie").fetch(
    "https://gallery/netlistable-refresh",
    { method: "POST", body: "{}" },
  );
  expect(await refresh.json()).toMatchObject({ changed: 1, remaining: 0 });
  env.galleryStoreQueries.get("source:analoggenie")!.length = 0;
  expect((await read(query)).total).toBe(1);
  expect(aggregateQueries(env).length).toBeGreaterThan(0);
});

it("keeps a warm revision after a transaction rolls back and separates viewers", async () => {
  const { env, read } = await wallFixture();
  const query = "source=analoggenie&tags=amplifier";
  expect((await read(query)).total).toBe(1);
  const state = env.galleryStoreStates.get("source:analoggenie")!;
  expect(() =>
    state.storage.transactionSync(() => {
      state.storage.sql.exec("UPDATE gallery_entries SET tags = ',other,'");
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  env.galleryStoreQueries.get("source:analoggenie")!.length = 0;
  expect((await read(query)).total).toBe(1);
  expect(aggregateQueries(env)).toEqual([]);
  const member = await makerOf(env);
  expect((await read(query, member)).total).toBe(1);
  expect(aggregateQueries(env).length).toBeGreaterThan(0);
});

it("reuses normalized dataset statistics and invalidates a replaced import", async () => {
  const { env, read, importEntry } = await wallFixture();
  const queries = env.galleryStoreQueries.get("source:analoggenie")!;
  queries.length = 0;
  const first = await read("tags=amplifier,amplifier&q=DaTaSeT&limit=1");
  expect(first.total).toBe(1);
  expect(aggregateQueries(env).length).toBeGreaterThan(0);
  queries.length = 0;
  const warm = await read("tags=AMPLIFIER&q=dataset&limit=10&order=likes");
  expect(warm.total).toBe(1);
  expect(warm.filterCounts).toEqual(first.filterCounts);
  expect(aggregateQueries(env)).toEqual([]);
  expect(queries.some((query) => /^\s*SELECT e.id FROM/u.test(query))).toBe(
    true,
  );
  await importEntry("Dataset replaced", ["other"]);
  queries.length = 0;
  const changed = await read("tags=amplifier&q=dataset");
  expect(changed.total).toBe(0);
  expect(changed.sources?.analoggenie).toBe(0);
  expect(aggregateQueries(env).length).toBeGreaterThan(0);
});

it("separates administrator visibility for the same reader", async () => {
  const { env } = await wallFixture();
  env.galleryStoreStates.get("source:analoggenie")!.storage.sql.exec(
    "UPDATE gallery_entries SET owner_user_id = 'someone-else', curation_json = ?",
    JSON.stringify({
      attention: {
        status: "needs-attention",
        issues: [{ kind: "other", detail: "Review" }],
      },
    }),
  );
  const read = async (isAdmin: boolean) => {
    const response = await env.GALLERY.getByName("source:analoggenie").fetch(
      "https://gallery/list",
      {
        method: "POST",
        body: JSON.stringify({
          viewerId: "reviewer",
          isAdmin,
          attention: true,
          entries: false,
          statistics: true,
          cacheStatistics: true,
        }),
      },
    );
    return response.json();
  };
  await expect(read(false)).resolves.toMatchObject({ total: 0 });
  await expect(read(true)).resolves.toMatchObject({ total: 1 });
  env.galleryStoreQueries.get("source:analoggenie")!.length = 0;
  await expect(read(false)).resolves.toMatchObject({ total: 0 });
  expect(aggregateQueries(env)).toEqual([]);
});

it("evicts old filter combinations from the bounded dataset cache", async () => {
  const { env, read } = await wallFixture();
  expect((await read("source=analoggenie")).total).toBe(1);
  for (let index = 0; index < 150; index++)
    await read(`source=analoggenie&q=missing${index}`);
  env.galleryStoreQueries.get("source:analoggenie")!.length = 0;
  expect((await read("source=analoggenie")).total).toBe(1);
  expect(aggregateQueries(env).length).toBeGreaterThan(0);
});

it("finds the only public match on the final tag of 256", async () => {
  const { read } = await wallFixture();
  const tags = [
    ...Array.from({ length: 255 }, (_, n) => "other" + n),
    "amplifier",
  ];
  expect(await read("tags=" + tags.join(","), "")).toMatchObject({
    entries: [{ id: "ag-1" }],
    total: 1,
    nextCursor: null,
    filterCounts: { datasets: 1 },
  });
});

it("keeps global page boundaries, pins and facets for normalized tag selections", async () => {
  const { env, read, owner, importEntry } = await wallFixture();
  const id = await submitOne(env, "Dataset Community", { cookie: owner });
  const hidden = await submitOne(env, "Dataset hidden", { cookie: owner });
  const at = "2026-01-02T00:00:00.000Z";
  env.gallerySql.exec(
    "UPDATE gallery_entries SET tags=',amplifier,ota,',created_at=?,pinned_at=?,netlistable=1",
    at,
    at,
  );
  env.gallerySql.exec(
    "UPDATE gallery_entries SET status='recycled' WHERE id=?",
    hidden,
  );
  await importEntry("Dataset extra", ["ota"], "ag-2");
  await importEntry("Dataset excluded", ["amplifier"], "ag-3");
  await importEntry("Dataset unrelated", ["preamplifier"], "ag-4");
  const sql = env.galleryStoreStates.get("source:analoggenie")!.storage.sql;
  sql.exec(
    "UPDATE gallery_entries SET created_at='2026-01-01T00:00:00.000Z',netlistable=(id!='ag-3')",
  );
  sql.exec(
    "UPDATE gallery_entries SET created_at='2026-01-03T00:00:00.000Z' WHERE id='ag-2'",
  );
  for (const size of [1, 96, 235, 256]) {
    const tags =
      size === 1
        ? ["amplifier"]
        : [
            "OTA",
            " ota ",
            ...Array.from({ length: size - 2 }, (_, i) => "other" + i),
            " AMPLIFIER ",
          ];
    const query =
      // Newest first, chosen: a search's own order is its relevance.
      "q=dataset&order=newest&netlistable=1&limit=1&tags=" +
      encodeURIComponent(tags.join(","));
    const first = await read(query, "");
    const many = size > 1;
    expect(first).toMatchObject({
      total: many ? 3 : 2,
      entries: [{ id: many ? "ag-2" : id }],
      nextCursor: many ? "2026-01-03T00:00:00.000Z|ag-2" : at + "|" + id,
      filterCounts: {
        netlistable: many ? 3 : 2,
        withoutNetlist: 1,
        datasets: many ? 2 : 1,
        human: 1,
      },
    });
    const next = (cursor: string) =>
      read(query + "&cursor=" + encodeURIComponent(cursor), "");
    if (many)
      expect(await next(first.nextCursor!)).toMatchObject({
        entries: [{ id }],
        nextCursor: at + "|" + id,
      });
    expect(await next(at + "|" + id)).toMatchObject({
      entries: [{ id: "ag-1" }],
      nextCursor: null,
    });
    expect(await read(query + "&pinned=1", "")).toMatchObject({
      entries: [{ id }],
      nextCursor: null,
    });
  }
  expect(await read("tags=amp,missing", "")).toMatchObject({
    entries: [],
    total: 0,
    nextCursor: null,
  });
  const facets = await route(
    env,
    new Request(ORIGIN + "/api/gallery/tags?netlistable=1&q=dataset&tags=ota"),
  );
  expect((await facets.json()).tags).toEqual(
    expect.arrayContaining([
      { tag: "amplifier", count: 2 },
      { tag: "preamplifier", count: 1 },
    ]),
  );
});

it("reuses wall counts through reviews, pins, rule markers and another viewer's likes", async () => {
  const { env, read } = await wallFixture();
  const store = "source:analoggenie";
  const sql = env.galleryStoreStates.get(store)!.storage.sql;
  const query = "source=analoggenie";
  const initial = await read(query);
  env.galleryStoreQueries.get(store)!.length = 0;
  sql.exec(
    "INSERT INTO entry_reviews(id,entry_id,preview_revision,reviewer_id,reviewer_name,verdict,created_at) VALUES ('r','ag-1','','u','Reviewer','pass','2026-01-01')",
  );
  sql.exec(
    "UPDATE gallery_entries SET pinned_at='2026-01-01',netlistable_version=netlistable_version+1",
  );
  sql.exec(
    "INSERT INTO gallery_likes(entry_id,user_id,liked_at) VALUES ('ag-1','someone','2026-01-01')",
  );
  const warm = await read(query);
  expect(warm.filterCounts).toEqual(initial.filterCounts);
  expect(warm.entries).toMatchObject([{ likes: 1, likedByViewer: false }]);
  expect(aggregateQueries(env)).toEqual([]);
  sql.exec(
    "INSERT INTO entry_references VALUES ('ag-1','image/png','','rev','u','2026-01-01')",
  );
  expect((await read(query)).filterCounts).toMatchObject({
    withoutReference: 0,
  });
});
