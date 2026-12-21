// Finding circuits by concept (#2751): concept filters with their counts,
// one answer for every spelling of a query, relevance tiers that page with
// one cursor across the community and dataset stores, a reason on each
// incidental match, and an explicit order that replaces relevance. The
// fixtures are #2751's 22 demo circuits.

import { expect, it } from "vitest";
import demo from "../fixtures/gallery-taxonomy/issue-2751-demo.json" with { type: "json" };
import { refreshGalleryCardsForStores } from "./gallery-maintenance";
import {
  type Harness,
  ORIGIN,
  adminOf,
  environment,
  extractableProjectText,
  ownerAccountOf,
  route,
  submissionRequest,
} from "./gallery.test-support";

type Row = {
  id: string;
  name: string;
  matchReason?: { field: string; tag?: string };
  classification: { function: string | null; provenance: string };
};
type Page = {
  entries: Row[];
  nextCursor: string | null;
  total?: number;
  search?: string;
};

/** The demo, published: community circuits by submission, Image2Net's by import. */
async function demoWall() {
  const env = environment();
  const admin = await adminOf(env);
  const owner = await ownerAccountOf(env);
  // Each demo id by the id its store gave it.
  const byStoreId = new Map<string, string>();
  for (const [index, entry] of demo.entries.entries()) {
    const sql = entry.id.startsWith("i2n-") ? null : env.gallerySql;
    if (!sql) {
      const response = await route(
        env,
        new Request(`${ORIGIN}/api/gallery/sources/image2net/entries`, {
          method: "POST",
          headers: {
            Origin: ORIGIN,
            Cookie: owner,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            entries: [
              {
                id: entry.id,
                name: entry.name,
                description: entry.description,
                tags: entry.tags,
                projectText: extractableProjectText(entry.name),
              },
            ],
          }),
        }),
      );
      expect(response.status).toBe(200);
      byStoreId.set(entry.id, entry.id);
    } else {
      const response = await route(
        env,
        submissionRequest(
          {
            name: entry.name,
            description: entry.description,
            tags: entry.tags,
            projectText: extractableProjectText(entry.name),
          },
          { cookie: admin, ip: `203.0.113.${index + 10}` },
        ),
      );
      expect(response.status).toBe(201);
      byStoreId.set(((await response.json()) as { id: string }).id, entry.id);
    }
  }
  const storeIdOf = new Map([...byStoreId].map(([store, id]) => [id, store]));
  // What a route cannot set: the demo's bylines, dates and netlist marks,
  // and the platform classifications the owning region's curation writes.
  for (const entry of demo.entries) {
    const sql = entry.id.startsWith("i2n-")
      ? env.galleryStoreStates.get("source:image2net")!.storage.sql
      : env.gallerySql;
    sql.exec(
      `UPDATE gallery_entries SET author=?, created_at=?, netlistable=?,
         classification_json=? WHERE id=?`,
      entry.author,
      entry.createdAt,
      entry.netlistable ? 1 : 0,
      "platform" in entry ? JSON.stringify(entry.platform) : null,
      storeIdOf.get(entry.id)!,
    );
  }
  await refreshGalleryCardsForStores(env);
  const read = async (query: string) => {
    const response = await route(
      env,
      new Request(`${ORIGIN}/api/gallery?tier=all&${query}`),
    );
    expect(response.status).toBe(200);
    const page = (await response.json()) as Page;
    return {
      ...page,
      entries: page.entries.map((row) => ({
        ...row,
        id: byStoreId.get(row.id) ?? row.id,
      })),
    };
  };
  const ids = async (query: string) =>
    (await read(`limit=50&${query}`)).entries.map((row) => row.id);
  return { env, read, ids };
}

async function counts(env: Harness, query: string) {
  const response = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/tags?tier=all&${query}`),
  );
  const payload = (await response.json()) as Record<
    "functions" | "implementations",
    { id: string; count: number }[]
  >;
  const byId = (list: { id: string; count: number }[]) =>
    Object.fromEntries(list.map(({ id, count }) => [id, count]));
  return {
    functions: byId(payload.functions),
    implementations: byId(payload.implementations),
  };
}

const search = (words: string) => `q=${encodeURIComponent(words)}`;

it("narrows a function by implementation with counts that match the list", async () => {
  const { env, ids } = await demoWall();
  // Scenario 1: four DACs, two of them current steering, one with no tags.
  expect((await ids("functions=dac")).sort()).toEqual(
    ["d5e9883yq8", "i2n-832", "wdy4zjh3ad", "yvx5ag5p47"].sort(),
  );
  expect(
    (await ids("functions=dac&implementations=current-steering")).sort(),
  ).toEqual(["i2n-832", "wdy4zjh3ad"]);
  const dac = await counts(env, "functions=dac");
  expect(dac.functions.dac).toBe(4);
  expect(dac.implementations).toMatchObject({
    "current-steering": 2,
    "r-2r": 1,
    "charge-redistribution": 1,
  });
  // Several implementations match any of them.
  expect(
    (await ids("functions=dac&implementations=current-steering,r-2r")).sort(),
  ).toEqual(["d5e9883yq8", "i2n-832", "wdy4zjh3ad"]);
});

it("ranks a function or implementation first, then titles, then incidental mentions", async () => {
  const { read, ids } = await demoWall();
  // Scenario 2: the three current-steering circuits (one a charge pump)
  // and the platform-classified Image2Net #832 come first, newest first.
  const steering = await read(`limit=50&${search("current steering")}`);
  expect(steering.entries.slice(0, 3).map((row) => row.id)).toEqual([
    "i2n-832",
    "zcey4k57w4",
    "wdy4zjh3ad",
  ]);
  // The R-2R DAC only carries the words as a tag, and says so.
  expect(steering.entries[3]).toMatchObject({
    id: "d5e9883yq8",
    matchReason: { field: "tag", tag: "current steering" },
  });
  expect(steering.entries.slice(0, 3).map((row) => row.matchReason)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  // Scenario 3: every spelling gives the same circuits in the same order.
  const spellings = [
    "运放",
    "Op Amp",
    "op-amp",
    "OPA",
    "Operational Amplifier",
  ];
  const answers = await Promise.all(
    spellings.map((words) => ids(search(words))),
  );
  for (const answer of answers) expect(answer).toEqual(answers[0]);
  // Two op amps by their function, then the one named 运放 in its title.
  expect(answers[0]!.slice(0, 3)).toEqual([
    "9gywtcdpjz",
    "947zh4nn9r",
    "hhwxryerbe",
  ]);
  const opAmp = await read(`limit=50&${search("运放")}`);
  expect(opAmp.entries.find((row) => row.id === "d5e9883yq8")).toMatchObject({
    // The publisher's "op amp", stored by its canonical tag.
    matchReason: { field: "tag", tag: "operational amplifier" },
  });
  expect(
    opAmp.entries.findIndex((row) => row.id === "d5e9883yq8"),
  ).toBeGreaterThan(2);
});

it("pages relevance with one cursor across the community and dataset stores", async () => {
  const { read, ids } = await demoWall();
  for (const words of ["current steering", "dac", "运放"]) {
    const whole = await ids(search(words));
    const paged: string[] = [];
    let cursor: string | null = "";
    while (cursor !== null) {
      const page = await read(
        `limit=2&${search(words)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      paged.push(...page.entries.map((row) => row.id));
      cursor = page.nextCursor;
    }
    expect(paged).toEqual(whole);
  }
});

it("keeps an explicit order through a search", async () => {
  const { ids } = await demoWall();
  const relevance = await ids(search("运放"));
  const newest = await ids(`${search("运放")}&order=newest`);
  expect([...newest].sort()).toEqual([...relevance].sort());
  const created = new Map(
    demo.entries.map((entry) => [entry.id, entry.createdAt]),
  );
  expect(newest).toEqual(
    [...newest].sort((a, b) => created.get(b)!.localeCompare(created.get(a)!)),
  );
  expect(newest).not.toEqual(relevance);
  // A shuffle the reader never chose is not an order: the search ranks.
  expect(await ids(`${search("运放")}&order=random&seed=abc`)).toEqual(
    relevance,
  );
});

it("narrows a search by function, source and netlist, each removable", async () => {
  const { ids } = await demoWall();
  const steeringDacs = "functions=dac&implementations=current-steering";
  // Scenario 4.
  expect(
    await ids(`${search("DAC")}&${steeringDacs}&ai=dataset&netlistable=1`),
  ).toEqual(["i2n-832"]);
  expect(
    (await ids(`${search("DAC")}&${steeringDacs}&netlistable=1`)).sort(),
  ).toEqual(["i2n-832", "wdy4zjh3ad"]);
  expect((await ids(`${search("DAC")}&${steeringDacs}`)).sort()).toEqual([
    "i2n-832",
    "wdy4zjh3ad",
  ]);
});

it("reads one answer per meaning: equivalent queries share a store's search", async () => {
  const { env, ids } = await demoWall();
  await ids(search("op-amp"));
  const scans = () =>
    env.galleryQueries.filter((query) =>
      query.includes(
        "AS classification\n         FROM gallery_entries e INDEXED BY idx_gallery_entries_card",
      ),
    ).length;
  const before = scans();
  expect(before).toBeGreaterThan(0);
  await ids(search("运放"));
  await ids(search("Operational Amplifier"));
  expect(scans()).toBe(before);
});
