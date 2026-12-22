// Concept filters, counts and each entry's effective classification (#2756):
// every spelling of a concept filters and counts as one, from the store's
// local index, and Statistics read the same classification.

import { strFromU8, unzipSync } from "fflate";
import { expect, it } from "vitest";
import { GalleryDO } from "./index";
import {
  refreshGalleryCardsForStores,
  refreshGalleryStatistics,
} from "./gallery-maintenance";
import {
  type Harness,
  ORIGIN,
  adminOf,
  cookieHeaders,
  environment,
  extractableProjectText,
  route,
  submissionRequest,
} from "./gallery.test-support";
import { sanitizeGalleryTags, wrapTags } from "./gallery-store";

const FIXTURES = [
  ["Op amp A", ["op amp", "folded cascode"]],
  ["Op amp B", ["op-amp", "two stage", "low-power"]],
  ["Op amp C", ["OpAmp"]],
  ["OTA D", ["OTA", "folded cascode", "low-power"]],
  ["SAR E", ["sar"]],
  ["Custom F", ["my bench"]],
] as const;

type Row = {
  id: string;
  name: string;
  classification: Record<string, unknown>;
};

async function wall() {
  const env = environment();
  const cookie = await adminOf(env);
  const ids: Record<string, string> = {};
  for (const [name, tags] of FIXTURES) {
    const response = await route(
      env,
      submissionRequest(
        { name, tags, projectText: extractableProjectText(name) },
        { cookie },
      ),
    );
    expect(response.status).toBe(201);
    ids[name] = ((await response.json()) as { id: string }).id;
    // Stored as written before publishing canonicalized tags, as legacy rows are.
    env.gallerySql.exec(
      "UPDATE gallery_entries SET tags = ? WHERE id = ?",
      wrapTags(sanitizeGalleryTags(tags)),
      ids[name],
    );
  }
  return { env, cookie, ids };
}

async function list(env: Harness, query = "") {
  const response = await route(
    env,
    new Request(`${ORIGIN}/api/gallery?tier=all&limit=50&${query}`),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { entries: Row[]; total?: number };
}
const names = async (env: Harness, query: string) =>
  (await list(env, query)).entries.map((entry) => entry.name).sort();

async function counts(env: Harness, query = "") {
  const response = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/tags?${query}`),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as Record<
    "functions" | "implementations" | "attributes",
    { id: string; count: number }[]
  >;
}

it("filters and counts every spelling of one concept as that concept", async () => {
  const { env } = await wall();
  expect(await counts(env)).toMatchObject({
    functions: [
      { id: "operational-amplifier", count: 3 },
      // `sar` implies an ADC when no tag names a function.
      { id: "adc", count: 1 },
      { id: "ota", count: 1 },
    ],
    implementations: [
      { id: "folded-cascode", count: 2 },
      { id: "sar", count: 1 },
      { id: "two-stage", count: 1 },
    ],
    attributes: [{ id: "low-power", count: 2 }],
  });
  expect(await names(env, "functions=operational-amplifier")).toEqual([
    "Op amp A",
    "Op amp B",
    "Op amp C",
  ]);
  // Any of a kind, and every kind.
  expect(await names(env, "functions=operational-amplifier,ota")).toHaveLength(
    4,
  );
  expect(
    await names(
      env,
      "functions=operational-amplifier,ota&implementations=folded-cascode&attributes=low-power",
    ),
  ).toEqual(["OTA D"]);
  // An id the taxonomy does not hold narrows to nothing.
  expect((await list(env, "functions=retired-concept")).entries).toEqual([]);
  // A custom tag still filters by its exact text.
  expect(await names(env, "tags=my%20bench")).toEqual(["Custom F"]);
});

it("groups alias spellings on the server, so the first paint needs no aliases", async () => {
  const { env } = await wall();
  const summary = (await (
    await route(env, new Request(`${ORIGIN}/api/gallery/tags`))
  ).json()) as { tagGroups: Record<string, string> };
  // Only alias spellings: canonical tags group from the first-paint view.
  expect(summary.tagGroups).toEqual({
    "op amp": "Amplifiers",
    "op-amp": "Amplifiers",
    opamp: "Amplifiers",
  });
  const rows = (await list(env)).entries as unknown as {
    name: string;
    tagGroups?: Record<string, string>;
  }[];
  const tagGroups = Object.fromEntries(
    rows.map(({ name, tagGroups }) => [name, tagGroups]),
  );
  expect(tagGroups["Op amp A"]).toEqual({ "op amp": "Amplifiers" });
  expect(tagGroups["Op amp C"]).toEqual({ opamp: "Amplifiers" });
  expect(tagGroups["SAR E"]).toBeUndefined();
  expect(tagGroups["Custom F"]).toBeUndefined();
});

it("names each tag's held concept on a row, so a card can show and choose it (#2751)", async () => {
  const { env } = await wall();
  const rows = (await list(env)).entries as unknown as {
    name: string;
    tagConcepts?: Record<string, { id: string; tag: string }>;
  }[];
  const of = Object.fromEntries(
    rows.map(({ name, tagConcepts }) => [name, tagConcepts]),
  );
  expect(of["Op amp B"]).toEqual({
    "op-amp": { id: "operational-amplifier", tag: "operational amplifier" },
    "two stage": { id: "two-stage", tag: "two stage" },
    "low-power": { id: "low-power", tag: "low power" },
  });
  expect(of["SAR E"]).toEqual({ sar: { id: "sar", tag: "sar" } });
  // A tag naming no concept is the author's own: no entry, and none at all.
  expect(of["Custom F"]).toBeUndefined();
});

it("leaves each facet's own selection out of its counts", async () => {
  const { env } = await wall();
  const all = await counts(env);
  const byFunction = await counts(env, "functions=operational-amplifier");
  expect(byFunction.functions).toEqual(all.functions);
  expect(byFunction.implementations).toEqual([
    { id: "folded-cascode", count: 1 },
    { id: "two-stage", count: 1 },
  ]);
  expect(byFunction.attributes).toEqual([{ id: "low-power", count: 1 }]);
  const byImplementation = await counts(env, "implementations=folded-cascode");
  expect(byImplementation.implementations).toEqual(all.implementations);
  expect(byImplementation.functions).toEqual([
    { id: "operational-amplifier", count: 1 },
    { id: "ota", count: 1 },
  ]);
  expect(
    (await counts(env, "attributes=low-power&tags=my%20bench")).attributes,
  ).toEqual([]);
});

async function filteredWall() {
  const { env, ids } = await wall();
  env.gallerySql.exec(
    `UPDATE gallery_entries SET verified=1, ai_generated=1,
       component_count=CASE WHEN id=? THEN 25 ELSE 14 END,
       parent_entry_id=CASE WHEN id=? THEN ? END,
       pinned_at=CASE WHEN id=? THEN '2026-12-20' ELSE '2026-12-21' END`,
    ids["Op amp B"],
    ids["OTA D"],
    ids["Op amp A"],
    ids["Op amp A"],
  );
  env.galleryQueries.length = 0;
  const query =
    "tier=auto&ai=1&functions=operational-amplifier,ota&implementations=folded-cascode,two-stage&parts=11-20,21-30&subcomponents=0";
  return { env, query, ids };
}

function expectMetadataReads(env: Harness, selection: string) {
  const queries = env.galleryQueries.filter(
    (q) => q.includes(selection) && q.includes("gallery_entries e"),
  );
  expect(queries.length).toBeGreaterThan(0);
  for (const query of queries) {
    // SQLite versions choose different indexes for the same query. Require
    // an explicit plan constraint as well as coverage on the test runtime.
    expect(query).toContain("gallery_entries e INDEXED BY");
    const reads = env.gallerySql
      .exec<{ detail: string }>(
        "EXPLAIN QUERY PLAN " + query,
        ...Array((query.match(/\?/gu) ?? []).length).fill(null),
      )
      .toArray()
      .map((row) => row.detail)
      .filter((step) => /^(SCAN|SEARCH) e /u.test(step));
    expect(reads, query).toEqual([expect.stringContaining("COVERING INDEX")]);
  }
}

it("keeps all combined-filter counts and candidate IDs covered after upgrading an older wall", async () => {
  const { env, query, ids } = await filteredWall();
  const pages = async () => {
    const result: Record<string, string[]> = {};
    for (const order of [
      "random",
      "likes",
      "parts",
      "fewest",
      "newest",
      "oldest",
    ]) {
      const page = await route(
        env,
        new Request(`${ORIGIN}/api/gallery?${query}&order=${order}&seed=wall`),
      );
      const { entries } = (await page.json()) as { entries: Row[] };
      result[order] = entries.map((row) => row.id);
    }
    return result;
  };
  const before = await pages();
  expect(before.parts).toEqual([ids["Op amp B"], ids["Op amp A"]]);
  expect(before.fewest).toEqual([ids["Op amp A"], ids["Op amp B"]]);
  // An upgraded store can have the parent index before the wall index.
  const ddl = env.gallerySql
    .exec<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE name='idx_gallery_entries_feed_stats_wall'",
    )
    .one().sql;
  env.gallerySql.exec("DROP INDEX idx_gallery_entries_feed_stats_wall");
  env.gallerySql.exec(ddl);
  expect((await counts(env, query)).functions).toEqual([
    { id: "operational-amplifier", count: 2 },
  ]);
  expect(await pages()).toEqual(before);
  expectMetadataReads(env, "gallery_classification_concepts");
});

it("counts both sides of the subcomponent filter from metadata for combined concepts and sizes", async () => {
  const { env, query } = await filteredWall();
  const response = await route(
    env,
    new Request(`${ORIGIN}/api/gallery?${query}&order=random&seed=wall`),
  );
  expect(await response.json()).toMatchObject({
    total: 2,
    filterCounts: { subcomponents: 1, topLevel: 2 },
  });
  expectMetadataReads(env, "e.parent_entry_id IS NOT NULL THEN");
});

it("selects matching top-level pins from metadata in most recently pinned order", async () => {
  const { env, query } = await filteredWall();
  const response = await route(
    env,
    new Request(`${ORIGIN}/api/gallery?${query}&pinned=1`),
  );
  expect(await response.json()).toMatchObject({
    entries: [{ name: "Op amp B" }, { name: "Op amp A" }],
    nextCursor: null,
  });
  expectMetadataReads(env, "e.pinned_at IS NOT NULL");
});

it("answers a selection of any size with the same bounded request", async () => {
  const { env } = await wall();
  const many = [
    "operational-amplifier",
    ...Array.from({ length: 199 }, (_, index) => `concept-${index}`),
  ].join(",");
  env.galleryQueries.length = 0;
  expect(await names(env, "functions=operational-amplifier")).toHaveLength(3);
  const one = env.galleryQueries.filter((text) =>
    text.includes("gallery_classification_concepts"),
  );
  env.galleryQueries.length = 0;
  expect(await names(env, `functions=${many}`)).toHaveLength(3);
  expect(
    env.galleryQueries.filter((text) =>
      text.includes("gallery_classification_concepts"),
    ),
  ).toEqual(one);
});

it("carries the effective classification with provenance in rows, details and downloads", async () => {
  const { env, ids } = await wall();
  const opAmp = {
    group: "Amplifiers",
    function: "operational-amplifier",
    implementations: ["folded-cascode"],
    attributes: [],
    provenance: "tags",
  };
  const rows = (await list(env)).entries;
  expect(rows.find((row) => row.name === "Op amp A")?.classification).toEqual(
    opAmp,
  );
  expect(rows.find((row) => row.name === "Custom F")?.classification).toEqual({
    group: null,
    function: null,
    implementations: [],
    attributes: [],
    provenance: "tags",
  });
  const details = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${ids["Op amp A"]}?summary=1`),
  );
  const { entry } = (await details.json()) as {
    entry: { classification: unknown; revisionId: string };
  };
  expect(entry.classification).toEqual(opAmp);
  const download = await route(
    env,
    new Request(
      `${ORIGIN}/api/gallery/${ids["Op amp A"]}?artifact=zip&revisionId=${entry.revisionId}`,
    ),
  );
  expect(download.status).toBe(200);
  const files = unzipSync(new Uint8Array(await download.arrayBuffer()));
  expect(JSON.parse(strFromU8(files["manifest.json"]!)).classification).toEqual(
    opAmp,
  );
});

it("fills a gap from a replicated platform classification once the pass reads it", async () => {
  const { env, ids } = await wall();
  // As the owning region's curation writes it (#2756 stage 2).
  const recorded = {
    function: "adc",
    implementations: ["sar", "flash"],
    source: "agent",
    reviewed: false,
    by: "agent:model@1",
    at: "2026-12-20T00:00:00.000Z",
    taxonomyVersion: 2,
    receipt: "receipt-1",
  };
  for (const name of ["Custom F", "Op amp C"])
    env.gallerySql.exec(
      "UPDATE gallery_entries SET classification_json=? WHERE id=?",
      JSON.stringify(recorded),
      ids[name],
    );
  await refreshGalleryCardsForStores(env);
  expect(await names(env, "functions=adc")).toEqual(["Custom F", "SAR E"]);
  const rows = (await list(env)).entries;
  expect(rows.find((row) => row.name === "Custom F")?.classification).toEqual({
    group: "Conversion",
    function: "adc",
    implementations: ["sar", "flash"],
    attributes: [],
    provenance: "platform",
  });
  // The author's tags come first.
  expect(
    rows.find((row) => row.name === "Op amp C")?.classification,
  ).toMatchObject({ function: "operational-amplifier", provenance: "tags" });
  env.gallerySql.exec(
    "UPDATE gallery_entries SET classification_json=? WHERE id=?",
    JSON.stringify({ ...recorded, reviewed: true, source: "curator" }),
    ids["Op amp C"],
  );
  await refreshGalleryCardsForStores(env);
  expect(await names(env, "functions=adc")).toEqual([
    "Custom F",
    "Op amp C",
    "SAR E",
  ]);
  expect((await names(env, "functions=operational-amplifier")).sort()).toEqual([
    "Op amp A",
    "Op amp B",
  ]);
});

it("derives Statistics types from the same classification as the sidebar", async () => {
  const { env, cookie } = await wall();
  await refreshGalleryStatistics(env, 100);
  const response = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/stats`, {
      headers: cookieHeaders(cookie),
    }),
  );
  const { summary } = (await response.json()) as {
    summary: { types: { type: string | null; circuits: number }[] };
  };
  const sidebar = new Map<string | null, number>();
  for (const row of (await list(env)).entries) {
    const group = row.classification.group as string | null;
    sidebar.set(group, (sidebar.get(group) ?? 0) + 1);
  }
  expect(
    Object.fromEntries(summary.types.map((each) => [each.type, each.circuits])),
  ).toEqual(Object.fromEntries(sidebar));
  expect(Object.fromEntries(sidebar)).toEqual({
    Amplifiers: 4,
    Conversion: 1,
    null: 1,
  });
});

it("reclassifies every entry after a taxonomy change without writing to the entries", async () => {
  const { env, ids } = await wall();
  const changes = async () =>
    (
      (await (
        await route(
          env,
          new Request(`${ORIGIN}/api/gallery/maintenance/changes`),
        )
      ).json()) as { latest: number }
    ).latest;
  const latest = await changes();
  // As the previous taxonomy left this store: an older version, and an
  // op amp it counted as an OTA.
  const sql = env.gallerySql;
  sql.exec("UPDATE gallery_classification_taxonomy SET version=version-1");
  sql.exec(
    "UPDATE gallery_classification_concepts SET concept='ota' WHERE id=? AND kind='function'",
    ids["Op amp A"],
  );
  sql.exec(
    "UPDATE gallery_classification SET classification=json_set(classification,'$.function','ota') WHERE id=?",
    ids["Op amp A"],
  );
  new GalleryDO(env.galleryStoreStates.get("gallery")!);
  // The classifications it replaces answer until the pass reaches them.
  expect(await names(env, "functions=ota")).toEqual(["OTA D", "Op amp A"]);
  await refreshGalleryCardsForStores(env);
  expect(await names(env, "functions=ota")).toEqual(["OTA D"]);
  expect(await names(env, "functions=operational-amplifier")).toHaveLength(3);
  expect(await changes()).toBe(latest);
});

it("canonicalizes tags on publish, update and curation, keeps any other text and reports each", async () => {
  const env = environment();
  const cookie = await adminOf(env);
  const published = await route(
    env,
    submissionRequest(
      {
        name: "Written tags",
        tags: ["运放", "自制基准板", "OPA", "!!!"],
        projectText: extractableProjectText("Written tags"),
      },
      { cookie },
    ),
  );
  expect(published.status).toBe(201);
  const { id, tagResolutions } = (await published.json()) as {
    id: string;
    tagResolutions: unknown[];
  };
  expect(tagResolutions).toEqual([
    {
      input: "运放",
      tag: "operational amplifier",
      resolution: "canonicalized",
    },
    { input: "自制基准板", tag: "自制基准板", resolution: "custom" },
    { input: "OPA", resolution: "dropped", reason: "duplicate" },
    { input: "!!!", resolution: "dropped", reason: "empty" },
  ]);
  const read = async () =>
    (
      (await (
        await route(
          env,
          new Request(`${ORIGIN}/api/gallery/${id}?summary=1`, {
            headers: cookieHeaders(cookie),
          }),
        )
      ).json()) as {
        entry: {
          tags: string[];
          previewRevision: string;
          curationRevision: number;
        };
      }
    ).entry;
  expect((await read()).tags).toEqual(["operational amplifier", "自制基准板"]);
  // A custom tag in any script filters by its text.
  expect(await names(env, `tags=${encodeURIComponent("自制基准板")}`)).toEqual([
    "Written tags",
  ]);

  const updated = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${id}`, {
      method: "PUT",
      headers: {
        ...cookieHeaders(cookie),
        "content-type": "application/json",
        Origin: ORIGIN,
      },
      body: JSON.stringify({
        name: "Written tags",
        description: "",
        tags: ["BGR", "my bench"],
        projectText: extractableProjectText("Written tags"),
      }),
    }),
  );
  expect(updated.status).toBe(200);
  expect(
    ((await updated.json()) as { tagResolutions: unknown[] }).tagResolutions,
  ).toEqual([
    { input: "BGR", tag: "bandgap", resolution: "canonicalized" },
    { input: "my bench", tag: "my bench", resolution: "custom" },
  ]);
  expect((await read()).tags).toEqual(["bandgap", "my bench"]);

  const current = await read();
  const curated = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${id}/curation`, {
      method: "PATCH",
      headers: {
        ...cookieHeaders(cookie),
        "content-type": "application/json",
        Origin: ORIGIN,
      },
      body: JSON.stringify({
        tags: ["op-amp", "bandgap"],
        expectedPreviewRevision: current.previewRevision,
        expectedCurationRevision: current.curationRevision,
      }),
    }),
  );
  expect(curated.status).toBe(200);
  expect((await read()).tags).toEqual(["operational amplifier", "bandgap"]);
});
