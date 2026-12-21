import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { loadGalleryFeed } from "../gallery-client";
import {
  galleryAuthorsOf,
  galleryNarrowedByline,
  removeGalleryAuthorEntry,
} from "../gallery-contributor-order";
import { galleryEntryMatchesQuery } from "../gallery-search";
import { GalleryFeed } from "./gallery-feed";
import {
  canReuseGalleryLandingFeed,
  canReuseGalleryLandingTags,
  withGalleryLike,
  withoutManagedGalleryEntry,
} from "./gallery-feed-wall";
import {
  contributorBoardRows,
  GalleryCountPanel,
} from "./gallery-feed-count-panel";
import { GalleryWallTile } from "./gallery-feed-tile";
import { GalleryReadingCard } from "./gallery-reading-card";
import {
  galleryEmptySentence,
  GalleryWallEmpty,
  galleryWayOut,
} from "./gallery-feed-empty";
import { createDefaultGalleryFilters } from "../gallery-filters";

import {
  galleryFeedQueryKey,
  galleryQueryFromFilters,
  type GalleryFeedEntry,
} from "../gallery-client";
import { isRequestFailure, OFFLINE_FAILURE } from "../request-failure";

describe("Gallery landing preload", () => {
  const defaultFilters = {
    author: null,
    ownerUserId: null,
    tags: [] as string[],
    netlistable: false,
    liked: false,
    attention: false,
    parts: [] as string[],
  };

  it("is consumed only for the wall's first request, and only for its own query", () => {
    const unfiltered = galleryFeedQueryKey(defaultFilters);
    expect(
      canReuseGalleryLandingFeed(0, null, unfiltered, defaultFilters),
    ).toBe(true);
    // A preload from before queries were recorded asked the unfiltered wall.
    expect(canReuseGalleryLandingFeed(0, null, undefined, defaultFilters)).toBe(
      true,
    );
    expect(
      canReuseGalleryLandingFeed(0, null, undefined, {
        ...defaultFilters,
        tier: "auto",
      }),
    ).toBe(true);
    expect(canReuseGalleryLandingTags(undefined, "")).toBe(true);
    expect(canReuseGalleryLandingTags(undefined, "tier=auto")).toBe(true);
    expect(canReuseGalleryLandingTags(undefined, "author=alice")).toBe(false);
    expect(canReuseGalleryLandingTags("tier=auto", "tier=auto")).toBe(true);
    expect(
      canReuseGalleryLandingFeed(0, "default", unfiltered, defaultFilters),
    ).toBe(false);
    expect(
      canReuseGalleryLandingFeed(1, null, unfiltered, defaultFilters),
    ).toBe(false);
    for (const filters of [
      { ...defaultFilters, author: "alice" },
      { ...defaultFilters, ownerUserId: "account-alice" },
      { ...defaultFilters, tags: ["amplifier"] },
      { ...defaultFilters, netlistable: true },
      { ...defaultFilters, liked: true },
      { ...defaultFilters, attention: true },
      { ...defaultFilters, parts: ["11-20"] },
    ]) {
      // A remembered or linked narrowing preloads its own query ...
      expect(
        canReuseGalleryLandingFeed(
          0,
          null,
          galleryFeedQueryKey(filters),
          filters,
        ),
      ).toBe(true);
      // ... and never answers another one.
      expect(canReuseGalleryLandingFeed(0, null, unfiltered, filters)).toBe(
        false,
      );
    }
  });
});

function fetchStatus(status: number): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ error: "x" }), {
      status,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
}

function fetchReturning(payload: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
}

/** A page, or null for anything that is not one. */
const pageOf = (result: Awaited<ReturnType<typeof loadGalleryFeed>>) =>
  isRequestFailure(result) ? null : result;

describe("loadGalleryFeed", () => {
  it("says what a failed read failed on instead of calling the Gallery unavailable", async () => {
    expect(await loadGalleryFeed(fetchStatus(503))).toEqual({
      failure: "server-error",
      message: "The server could not answer (503). Try again later.",
    });
  });

  it("reads a thrown fetch as offline", async () => {
    expect(
      await loadGalleryFeed((async () => {
        throw new TypeError("Failed to fetch");
      }) as typeof fetch),
    ).toBe(OFFLINE_FAILURE);
  });

  it("returns a page of entries with its cursor", async () => {
    const page = pageOf(
      await loadGalleryFeed(
        fetchReturning({
          entries: [
            {
              id: "g1",
              name: "Ring",
              author: "tz",
              description: "",
              createdAt: "2026-08-21T00:00:00.000Z",
              schemaVersion: 23,
            },
          ],
          nextCursor: "2026-08-21T00:00:00.000Z|g1",
        }),
      ),
    );
    expect(page?.entries.map((entry) => entry.id)).toEqual(["g1"]);
    expect(page?.nextCursor).toBe("2026-08-21T00:00:00.000Z|g1");
  });

  it("builds the query only from the options that are set", async () => {
    const urls: string[] = [];
    const capturing = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    }) as typeof fetch;
    await loadGalleryFeed(capturing);
    await loadGalleryFeed(capturing, { author: "alice" });
    await loadGalleryFeed(capturing, {
      author: "alice",
      ownerUserId: "account-alice",
    });
    await loadGalleryFeed(capturing, { author: "alice", cursor: "c|1" });
    await loadGalleryFeed(capturing, { author: "alice", limit: 4 });
    await loadGalleryFeed(capturing, { netlistable: true, liked: true });
    // An unasked mark leaves the query alone, so the wall's own cache key and
    // the worker's fast path stay what they were.
    await loadGalleryFeed(capturing, { netlistable: false, liked: false });
    expect(urls).toEqual([
      "/api/gallery",
      "/api/gallery?author=alice",
      // An account narrows by its id; its byline may be a former one.
      "/api/gallery?owner=account-alice",
      "/api/gallery?author=alice&cursor=c%7C1",
      "/api/gallery?author=alice&limit=4",
      "/api/gallery?netlistable=1&liked=1",
      "/api/gallery",
    ]);
  });

  it("passes the server's total through and tolerates its absence", async () => {
    const withTotal = pageOf(
      await loadGalleryFeed(
        fetchReturning({ entries: [], nextCursor: null, total: 42 }),
      ),
    );
    expect(withTotal?.total).toBe(42);
    // An older worker without totals must read as "unknown", never as zero.
    const withoutTotal = pageOf(
      await loadGalleryFeed(fetchReturning({ entries: [] })),
    );
    expect(withoutTotal?.total).toBeNull();
  });

  it("keeps full quick-filter totals distinct from the loaded page", async () => {
    const filterCounts = { attention: 15, netlistable: 240, liked: 3 };
    const page = pageOf(
      await loadGalleryFeed(
        fetchReturning({
          entries: [],
          nextCursor: "next",
          total: 500,
          filterCounts,
        }),
      ),
    );
    expect(page?.filterCounts).toEqual(filterCounts);
    for (const invalid of [
      undefined,
      {},
      { ...filterCounts, liked: -1 },
      { ...filterCounts, liked: "3" },
    ]) {
      expect(
        pageOf(
          await loadGalleryFeed(
            fetchReturning({ entries: [], filterCounts: invalid }),
          ),
        )?.filterCounts,
      ).toBeUndefined();
    }
  });

  it("reads filtered contributor aggregates while tolerating older or invalid payloads", async () => {
    const authors = [{ author: "Alice", ownerUserId: "owner-a", count: 7 }];
    expect(
      pageOf(
        await loadGalleryFeed(
          fetchReturning({ entries: [], authors, nextCursor: "next" }),
        ),
      )?.authors,
    ).toEqual(authors);
    expect(
      pageOf(
        await loadGalleryFeed(fetchReturning({ entries: [], authors: [] })),
      )?.authors,
    ).toEqual([]);
    for (const invalid of [
      undefined,
      {},
      [null],
      [{ author: "Alice", count: -1 }],
      [{ author: "Alice", count: "1" }],
    ]) {
      expect(
        pageOf(
          await loadGalleryFeed(
            fetchReturning({ entries: [], authors: invalid }),
          ),
        )?.authors,
      ).toBeUndefined();
    }
  });
});

describe("contributors in matching entries", () => {
  const entry = (
    author: string,
    ownerUserId: string | null,
  ): GalleryFeedEntry => ({
    id: "entry",
    author,
    ownerUserId,
    name: "Circuit",
    description: "",
    createdAt: "",
    schemaVersion: 23,
  });
  it("groups stable accounts without merging same-name authors or blank bylines", () => {
    expect(
      galleryAuthorsOf([
        entry("Alice", "a"),
        entry("Alice", "b"),
        entry("Former name", "a"),
        entry("Alice", null),
        entry("Alice", null),
        entry("  ", "blank"),
      ]),
    ).toEqual([
      { author: "Alice", ownerUserId: null, count: 2 },
      { author: "Former name", ownerUserId: "a", count: 2 },
      { author: "Alice", ownerUserId: "b", count: 1 },
    ]);
  });
  it("drops empty contributors and re-ranks after a local removal without changing the prior snapshot", () => {
    const original = [
      { author: "Bob", ownerUserId: "b", count: 2 },
      { author: "Alice", ownerUserId: "a", count: 1 },
    ];
    const updated = removeGalleryAuthorEntry(original, entry("Bob", "b"));
    expect(updated.map((author) => author.author)).toEqual(["Alice", "Bob"]);
    expect(original[0]!.count).toBe(2);
    expect(removeGalleryAuthorEntry(original, entry(" ", "b"))).toEqual(
      original,
    );
    expect(removeGalleryAuthorEntry(updated, entry("Alice", "a"))).toEqual([
      { author: "Bob", ownerUserId: "b", count: 1 },
    ]);
  });
  it("names a wall narrowed to one account by its current byline", () => {
    const authors = [{ author: "Opus 5.5", ownerUserId: "a", count: 91 }];
    // A remembered filter or a link from before the account was renamed.
    expect(
      galleryNarrowedByline({ author: "Singh", ownerUserId: "a" }, authors),
    ).toBe("Opus 5.5");
    // A link naming only the account, once its contributors answer.
    expect(
      galleryNarrowedByline({ author: null, ownerUserId: "a" }, authors),
    ).toBe("Opus 5.5");
    expect(
      galleryNarrowedByline({ author: "Singh", ownerUserId: "a" }, []),
    ).toBe("Singh");
    // A byline alone, as an older link names a contributor.
    expect(
      galleryNarrowedByline({ author: "Bob", ownerUserId: null }, authors),
    ).toBe("Bob");
    expect(
      galleryNarrowedByline({ author: null, ownerUserId: null }, authors),
    ).toBeNull();
  });
});

describe("galleryEntryMatchesQuery", () => {
  const entry = {
    name: "Ring Oscillator",
    author: "Mei Chen",
    description: "Three-stage loop",
    tags: ["clocking"],
  };
  it("tolerates one ordinary typo per word without fuzzing short acronyms", () => {
    for (const query of [
      "rign",
      "oscilltor",
      "stgae",
      "clockign",
      "rign chne",
    ]) {
      expect(galleryEntryMatchesQuery(entry, query)).toBe(true);
    }
    expect(galleryEntryMatchesQuery({ ...entry, tags: ["ota"] }, "otb")).toBe(
      false,
    );
    expect(galleryEntryMatchesQuery(entry, "unrelated")).toBe(false);
  });
  it("treats an empty query as no filter and missing fields as absent", () => {
    expect(galleryEntryMatchesQuery(entry, "")).toBe(true);
    expect(
      galleryEntryMatchesQuery(
        { name: "R1", author: "", description: "" },
        "clock",
      ),
    ).toBe(false);
  });
});

describe("GalleryCountPanel", () => {
  it("shows the wall size, marks a filtered count, and hides an unknown one", () => {
    const render = (total: number | null, filtered = false) =>
      renderToStaticMarkup(
        createElement(GalleryCountPanel, { total, filtered }),
      );
    expect(render(1280)).toContain(`${(1280).toLocaleString()} circuits`);
    expect(render(1)).toContain("1 circuit");
    expect(render(1)).not.toContain("circuits");
    expect(render(1)).toContain("Show contributor leaderboard");
    // "Filtered" names the state; "match" belongs to the text query alone.
    expect(render(3, true)).toContain("3 filtered circuits");
    expect(render(1, true)).toContain("1 filtered circuit");
    // No total (older API, still loading): say nothing rather than guess.
    expect(render(null)).toBe("");
    // The last wall's count, held while a new one loads (#2160).
    const held = renderToStaticMarkup(
      createElement(GalleryCountPanel, {
        total: 78,
        filtered: true,
        busy: true,
      }),
    );
    expect(held).toContain("78 filtered circuits");
    expect(held).toContain('aria-busy="true"');
  });

  it("adds a visible-match clause while a search narrows the wall", () => {
    const render = (visible: number, settled: boolean) =>
      renderToStaticMarkup(
        createElement(GalleryCountPanel, {
          total: 128,
          filtered: false,
          search: { visible, settled },
        }),
      );
    // Mid-fetch the clause says it may still grow; settled it stops saying so.
    expect(render(3, false)).toContain("128 circuits · 3 matches so far");
    expect(render(3, true)).toContain("128 circuits · 3 matches");
    expect(render(3, true)).not.toContain("so far");
    expect(render(1, true)).toContain("· 1 match");
    expect(render(1, true)).not.toContain("1 matches");
    expect(render(0, false)).toContain("· 0 matches so far");
  });

  it("lists reference datasets among the contributors, ranked and marked, with a switch to hide them (#1574)", () => {
    const authors = [
      { author: "boboIC", ownerUserId: "u1", count: 86 },
      { author: "Rgeph", ownerUserId: "u2", count: 40 },
    ];
    const datasets = [{ key: "analoggenie", name: "AnalogGenie", count: 51 }];
    const names = (order: "count" | "name") =>
      contributorBoardRows(authors, datasets, order).map((row) =>
        row.kind === "author" ? row.option.author : row.dataset.name,
      );
    expect(names("count")).toEqual(["boboIC", "AnalogGenie", "Rgeph"]);
    expect(names("name")).toEqual(["AnalogGenie", "boboIC", "Rgeph"]);

    const community = renderToStaticMarkup(
      createElement(GalleryCountPanel, { total: 1161, authors, datasets }),
    );
    expect(community).toContain("2 authors · 1 dataset");
    expect(community).toContain(
      'data-testid="gallery-contributor-dataset-analoggenie"',
    );
    // Only the name may give way; the mark is its own box, the name whole
    // in the button's title (#2198).
    expect(community).toContain(
      '<span class="gallery-contributor-name">AnalogGenie</span><span class="gallery-contributor-tag">Dataset</span>',
    );
    expect(community).toContain('title="AnalogGenie"');
    // The dataset takes its place in the ranking: boboIC 1, AnalogGenie 2, Rgeph 3.
    expect(community).toContain('data-testid="gallery-contributor-row-1"');
    expect(community).toContain('data-testid="gallery-contributor-row-3"');
    expect(community).toMatch(
      /gallery-contributor-dataset-analoggenie"><span class="gallery-contributor-rank">2</,
    );
    // Shown by default; the checkbox beside "A to Z" hides them.
    expect(community).toMatch(
      /data-testid="gallery-contributor-datasets"[^>]*><input type="checkbox" checked=""/,
    );
    // Unticked, the wall and the list are the community's: the box stays
    // to bring the datasets back.
    const hidden = renderToStaticMarkup(
      createElement(GalleryCountPanel, {
        total: 1110,
        authors,
        datasets,
        hideDatasets: true,
      }),
    );
    expect(hidden).toContain("2 authors");
    expect(hidden).not.toContain("dataset-analoggenie");
    expect(hidden).toMatch(
      /data-testid="gallery-contributor-datasets"[^>]*><input type="checkbox"\/>/,
    );

    // On the dataset's own wall it is the contributor shown, with the way back.
    const datasetWall = renderToStaticMarkup(
      createElement(GalleryCountPanel, {
        total: 51,
        authors: [],
        datasets,
        author: "AnalogGenie",
        currentDataset: "analoggenie",
      }),
    );
    expect(datasetWall).toContain("1 dataset");
    expect(datasetWall).not.toContain("0 authors");
    expect(datasetWall).toContain("Circuits by AnalogGenie");
    expect(datasetWall).toContain('data-testid="gallery-contributor-all"');
    expect(datasetWall).toContain('aria-current="true"');
  });

  it("says how much of the community wall's total the datasets add (#1697)", () => {
    const datasets = [
      { key: "amsnet", name: "AMS-Net", count: 641 },
      { key: "circuitthink", name: "CircuitThink", count: 72 },
    ];
    const render = (props: Partial<Parameters<typeof GalleryCountPanel>[0]>) =>
      renderToStaticMarkup(
        createElement(GalleryCountPanel, {
          total: 2076,
          datasets,
          datasetShare: 713,
          ...props,
        }),
      );
    // The server's total already holds the datasets' circuits; the split
    // is in the title.
    const community = render({});
    expect(community).toContain(`${(2076).toLocaleString()} circuits`);
    expect(community).toContain(
      `title="${(1363).toLocaleString()} community · ${(713).toLocaleString()} from datasets"`,
    );
    // A dataset's own wall has no split.
    const own = render({
      total: 72,
      datasetShare: null,
      currentDataset: "circuitthink",
    });
    expect(own).toContain(">72 circuits<");
    expect(own).not.toContain("from datasets");
    expect(render({ filtered: true, total: 300, datasetShare: 40 })).toContain(
      "300 filtered circuits",
    );
  });
});

describe("GalleryFeed", () => {
  it("links the configured filing number at the bottom of the landing page", () => {
    const filingNumber = "京ICP备12345678号-1";
    const markup = renderToStaticMarkup(
      createElement(GalleryFeed, { filingNumber }),
    );
    expect(markup).toContain(
      `href="https://beian.miit.gov.cn/">${filingNumber}</a>`,
    );
    expect(renderToStaticMarkup(createElement(GalleryFeed))).not.toContain(
      "beian.miit.gov.cn",
    );
  });
});

describe("GalleryWallEmpty", () => {
  const empty = (
    state: Parameters<typeof GalleryWallEmpty>[0]["state"],
    filters = createDefaultGalleryFilters(),
    wayOut: Parameters<typeof GalleryWallEmpty>[0]["wayOut"] = [],
  ) =>
    renderToStaticMarkup(
      createElement(GalleryWallEmpty, {
        state,
        filters,
        narrowedName: null,
        signedIn: true,
        datasetName: null,
        wayOut,
        updateFilters: () => {},
        search: null,
      }),
    );

  it("says why a filtered wall could not load instead of claiming nothing matches (2026-10-23)", () => {
    const filtered = {
      ...createDefaultGalleryFilters(),
      tags: ["ldo"],
      attention: true,
    };
    const markup = empty(
      { status: "unavailable", failure: "Too many requests.", entries: [] },
      filtered,
    );
    expect(markup).toContain('data-testid="gallery-unavailable"');
    expect(markup).toContain("Too many requests.");
    expect(markup).not.toContain("No circuits match");
    expect(empty({ status: "ready", entries: [] }, filtered)).toContain(
      "No circuits match these filters.",
    );
  });

  it("says one sentence, whatever narrows the wall (#2758)", () => {
    const say = (
      chosen: Partial<ReturnType<typeof createDefaultGalleryFilters>>,
      context: Partial<Parameters<typeof galleryEmptySentence>[1]> = {},
    ) =>
      galleryEmptySentence(
        { ...createDefaultGalleryFilters(), ...chosen },
        {
          narrowedName: "Maker",
          signedIn: true,
          datasetName: null,
          search: null,
          ...context,
        },
      ).text;
    expect(say({})).toBe("No published circuits yet.");
    expect(say({}, { datasetName: "AMS-Net" })).toBe(
      "No AMS-Net circuits imported yet.",
    );
    expect(say({}, { activeTier: "verified" })).toBe(
      "No verified circuits yet.",
    );
    expect(say({}, { datasetName: "AMS-Net", activeTier: "verified" })).toBe(
      "No verified AMS-Net circuits imported yet.",
    );
    expect(
      say({ author: "Bob" }, { narrowedName: "Bob", activeTier: "verified" }),
    ).toBe("No verified circuits by Bob yet.");
    expect(
      say({ author: "Bob" }, { narrowedName: "Bob", activeTier: "netlist" }),
    ).toBe("No netlist-ready circuits by Bob yet.");
    // A search says it found nothing, never that the Gallery is empty.
    expect(say({}, { search: "zzqq" })).toBe("No circuits match “zzqq”.");
    expect(say({ sim: true }, { search: "zzqq" })).toBe(
      "No circuits match “zzqq” with these filters.",
    );
    expect(say({ tags: ["ota"] })).toBe("No circuits match the selected tags.");
    expect(say({ tags: ["ldo"], liked: true })).toBe(
      "No circuits match these filters.",
    );
    expect(say({ liked: true })).toBe("You have not liked any circuits yet.");
    expect(say({ liked: true, tags: ["ldo"] }, { signedIn: false })).toBe(
      "Sign in to collect the circuits you like.",
    );
    expect(say({ liked: true, netlistable: true })).toBe(
      "No circuits match these filters.",
    );
    expect(say({ attention: true })).toBe("No circuits here need attention.");
    expect(say({ author: "Maker" })).toBe("No public circuits by Maker yet.");
    expect(say({ author: "Maker", tags: ["ota"] })).toBe(
      "No circuits by Maker match these filters.",
    );
    expect(say({ author: "Maker" }, { search: "zzqq" })).toBe(
      "No circuits by Maker match “zzqq”.",
    );
    expect(say({ author: "Maker", withoutReference: true })).toBe(
      "Every public circuit by Maker has a reference image.",
    );
    // One paragraph, however many choices emptied the wall.
    const markup = empty(
      { status: "ready", entries: [] },
      { ...createDefaultGalleryFilters(), tags: ["ldo"], sim: true },
    );
    expect(markup.match(/class="gallery-status"/gu)).toHaveLength(1);
  });

  it("explains empty subcomponents and combined filter walls (#2658)", () => {
    expect(
      empty(
        { status: "ready", entries: [] },
        { ...createDefaultGalleryFilters(), subcomponents: "only" },
      ),
    ).toContain("No subcomponents here yet.");
    expect(
      empty(
        { status: "ready", entries: [] },
        { ...createDefaultGalleryFilters(), subcomponents: "hide" },
      ),
    ).toContain("No top-level circuits here yet.");
    expect(
      empty(
        { status: "ready", entries: [] },
        {
          ...createDefaultGalleryFilters(),
          withoutReference: true,
          subcomponents: "only",
        },
      ),
    ).toContain("No circuits match these filters.");
    expect(
      empty(
        { status: "ready", entries: [] },
        {
          ...createDefaultGalleryFilters(),
          liked: true,
          subcomponents: "only",
        },
      ),
    ).toContain("No circuits match these filters.");
  });

  it("names the filters whose removal brings circuits back, most first (#2758)", () => {
    const filters = {
      ...createDefaultGalleryFilters(),
      liked: true,
      parts: ["31-"],
      tags: ["ota"],
    };
    const wayOut = (counts: number[]) =>
      counts.map((count, index) => ({
        key: `filter-${index}`,
        label: ["Liked", "31+ components", "OTA"][index]!,
        remove: {},
        count,
      }));
    const line = (counts: number[]) =>
      empty({ status: "ready", entries: [] }, filters, wayOut(counts))
        .replace(/<[^>]+>/gu, "")
        .replace(/^.*?(?=Remove)/u, "");
    expect(line([12])).toBe("Remove Liked for 12 circuits.");
    expect(line([12, 1])).toBe(
      "Remove Liked for 12 circuits or 31+ components for 1.",
    );
    expect(line([12, 4, 1])).toBe(
      "Remove Liked for 12 circuits, 31+ components for 4, or OTA for 1.",
    );
    expect(line([1])).toBe("Remove Liked for 1 circuit.");
    // None to offer: the message stands alone.
    expect(empty({ status: "ready", entries: [] }, filters, [])).not.toContain(
      "gallery-way-out",
    );
  });

  it("counts what removing each choice brings back, several tags or sizes as one (#2758)", async () => {
    const asked: URLSearchParams[] = [];
    const fetchLike = (async (input: string) => {
      const params = new URL(input, "https://gallery.test").searchParams;
      asked.push(params);
      // Without Sim the read fails; without the size, nothing comes back.
      if (!params.has("sim"))
        return new Response("{}", { status: 503 }) as Response;
      const total = !params.has("liked") ? 12 : !params.has("tags") ? 4 : 0;
      return new Response(JSON.stringify({ entries: [], total }));
    }) as typeof fetch;
    const filters = {
      ...createDefaultGalleryFilters(),
      liked: true,
      sim: true,
      tags: ["ota", "ldo"],
      parts: ["0-10"],
    };
    const wayOut = await galleryWayOut(
      filters,
      galleryQueryFromFilters(filters, {}),
      fetchLike,
    );
    expect(wayOut.map(({ label, count }) => [label, count])).toEqual([
      ["Liked", 12],
      ["the 2 tags", 4],
    ]);
    expect(wayOut[1]?.remove).toEqual({ tags: [] });
    // One read for each of Liked, Sim, the size and the tags together.
    expect(asked).toHaveLength(4);
    expect(asked.every((params) => params.get("limit") === "1")).toBe(true);
  });

  it("offers one-click tier expansion when a search or filter matches broader tiers (#2914)", () => {
    const renderTierEmpty = (
      activeTier: "verified" | "netlist" | "all",
      filterCounts: {
        verified?: number;
        netlistTier?: number;
        allTiers?: number;
      },
    ) =>
      renderToStaticMarkup(
        createElement(GalleryWallEmpty, {
          state: { status: "ready", entries: [] },
          filters: { ...createDefaultGalleryFilters(), tags: ["pll"] },
          narrowedName: null,
          signedIn: true,
          datasetName: null,
          wayOut: [],
          updateFilters: () => {},
          search: null,
          activeTier,
          filterCounts: {
            attention: 0,
            netlistable: filterCounts.netlistTier ?? 0,
            liked: 0,
            ...filterCounts,
          },
        }),
      );

    const fromVerified = renderTierEmpty("verified", {
      verified: 0,
      netlistTier: 5,
      allTiers: 8,
    });
    expect(fromVerified).toContain('data-testid="gallery-empty-expand-tier"');
    expect(fromVerified).toContain("Show 5 netlist-ready circuits");
    expect(fromVerified).toContain("all 8 circuits");

    const fromVerifiedDraftsOnly = renderTierEmpty("verified", {
      verified: 0,
      netlistTier: 0,
      allTiers: 4,
    });
    expect(fromVerifiedDraftsOnly).toContain(
      'data-testid="gallery-empty-expand-tier"',
    );
    expect(fromVerifiedDraftsOnly).toContain("Show 4 circuits in all tiers");

    const fromNetlist = renderTierEmpty("netlist", {
      verified: 0,
      netlistTier: 0,
      allTiers: 3,
    });
    expect(fromNetlist).toContain('data-testid="gallery-empty-expand-tier"');
    expect(fromNetlist).toContain("Show 3 circuits in all tiers");

    const authorVerifiedEmpty = renderToStaticMarkup(
      createElement(GalleryWallEmpty, {
        state: { status: "ready", entries: [] },
        filters: { ...createDefaultGalleryFilters(), author: "Bob" },
        narrowedName: "Bob",
        signedIn: true,
        datasetName: null,
        wayOut: [],
        updateFilters: () => {},
        search: null,
        activeTier: "verified",
        filterCounts: {
          attention: 0,
          netlistable: 20,
          liked: 0,
          verified: 0,
          netlistTier: 20,
          allTiers: 25,
        },
      }),
    );
    expect(authorVerifiedEmpty).toContain("No verified circuits by Bob yet.");
    expect(authorVerifiedEmpty).not.toContain("No public circuits by Bob yet.");
    expect(authorVerifiedEmpty).toContain("Show 20 netlist-ready circuits");

    expect(
      renderTierEmpty("all", { verified: 0, netlistTier: 0, allTiers: 0 }),
    ).not.toContain("gallery-empty-expand-tier");
  });
});

describe("The Sim mark", () => {
  const entry: GalleryFeedEntry = {
    id: "divider01",
    name: "Divider",
    author: "Maker",
    ownerUserId: "maker",
    description: "",
    createdAt: "2026-10-09T08:00:00.000Z",
    previewRevision: "a".repeat(64),
    schemaVersion: 1,
    netlistable: true,
    aiGenerated: true,
  };
  const tile = (shown: GalleryFeedEntry, opened = false) => {
    const props = {
      entry: shown,
      linkedId: null,
      duplicates: new Map(),
      datasetWall: null,
      isOwner: false,
      viewerId: null,
      ownerBusy: null,
      selectedTags: [],
      selectAuthor: () => {},
      toggleLike: async () => undefined,
      toggleTag: () => {},
      chooseConcept: () => {},
      setRejecting: () => {},
      setReviewing: () => {},
      setPresentation: async () => {},
      withdrawEntry: async () => {},
    };
    return renderToStaticMarkup(
      opened
        ? createElement(GalleryReadingCard, {
            entryId: shown.id,
            entry: shown,
            from: { current: null },
            onClosed: () => {},
            tree: undefined,
            children: (reading) =>
              createElement(GalleryWallTile, { ...props, reading }),
          })
        : createElement(GalleryWallTile, props),
    );
  };

  it("shows an alias-spelled function tag by the server's grouping, as the author wrote it (#2756)", () => {
    const shown = {
      ...entry,
      name: "Bias block",
      tags: ["op-amp", "my bench"],
    };
    const id = `gallery-tile-tag-${entry.id}-op-amp`;
    expect(tile(shown)).not.toContain(id);
    expect(tile({ ...shown, tagGroups: { "op-amp": "Amplifiers" } })).toContain(
      id,
    );
  });

  it("shows a tag by its held concept's canonical name, and others as written (#2751)", () => {
    const shown: GalleryFeedEntry = {
      ...entry,
      name: "Bias block",
      tags: ["op-amp", "folded cascode", "my bench"],
      classification: {
        function: "operational-amplifier",
        implementations: [],
        attributes: [],
      },
      tagConcepts: {
        "op-amp": { id: "operational-amplifier", tag: "operational amplifier" },
        "folded cascode": { id: "folded-cascode", tag: "folded cascode" },
      },
    };
    const card = tile(shown, true);
    expect(card).toContain(
      `gallery-tile-tag-${entry.id}-operational-amplifier`,
    );
    expect(card).not.toContain(`gallery-tile-tag-${entry.id}-op-amp`);
    expect(card).toContain(`gallery-tile-tag-${entry.id}-my-bench`);
    // A concept the classification does not hold stays as written.
    expect(
      tile({ ...shown, classification: { function: null } }, true),
    ).toContain(`gallery-tile-tag-${entry.id}-op-amp`);
  });

  it("rounds a simulated reading to three figures and leaves a design target as set (#2758)", () => {
    const card = (source: "measured" | "target") =>
      tile({
        ...entry,
        card: { source, metrics: ["UGBW 11.9664 MHz"], conditions: [] },
        cardReadings: [{ label: "UGBW", value: "11.9664 MHz" }],
      });
    expect(card("measured")).toContain(">12.0 MHz<");
    // The hover keeps the reading in full.
    expect(card("measured")).toContain('title="UGBW 11.9664 MHz"');
    expect(card("target")).toContain(">11.9664 MHz<");
  });

  it("opens into the same card, with the rest of the circuit and a way into the editor (#2758)", () => {
    const shown = {
      ...entry,
      description: "Halves its input.",
      hasReference: true,
      tags: ["voltage divider", "resistive", "bias", "low power"],
    };
    const wall = tile(shown);
    expect(wall).toContain('<a class="gallery-tile" href="/g/divider01"');
    expect(wall).not.toContain("Halves its input.");
    expect(tile({ ...shown, publicSimulation: true }, true)).toContain(
      "Branch with Testbenches",
    );
    const opened = tile(shown, true);
    expect(opened).not.toContain("Branch with Testbenches");
    expect(opened).toContain('href="/editor?branchTests=divider01"');
    expect(opened).toContain("Branch a copy");
    expect(opened).toContain('<article class="gallery-tile is-reading"');
    expect(opened).not.toContain('<a class="gallery-tile"');
    expect(opened).toContain("Halves its input.");
    for (const tag of shown.tags)
      expect(opened).toContain(
        `data-testid="gallery-tile-tag-divider01-${tag.replace(/\s/gu, "-")}"`,
      );
    // Its Reference mark is a switch; the like stays where the card has it.
    expect(opened).toMatch(
      /<button type="button" class="gallery-tile-mark gallery-tile-reference"[^>]*aria-pressed="false"/u,
    );
    expect(opened).toContain('data-testid="gallery-like-divider01"');
    expect(opened).toMatch(
      /Download.*Project \(\.json\).*Reproduction package \(\.zip\).*Open in editor/u,
    );
    expect(opened).toContain(
      '<a class="gallery-reading-open" href="/g/divider01" data-testid="gallery-reading-open-divider01">Open in editor</a>',
    );
  });

  it("lets a reference dataset's circuit take a like on the community wall (#1697)", () => {
    expect(tile(entry)).toContain('data-testid="gallery-like-divider01"');
    const dataset = tile({ ...entry, id: "amsnet-12", ownerUserId: null });
    expect(dataset).toContain('data-testid="gallery-like-amsnet-12"');
  });

  it("follows Netlist and AI for a viewer the server sends it to, and is absent for anyone else", () => {
    // The server sends `simVerified` only to a viewer who may see it.
    const allowed = tile({ ...entry, simVerified: true });
    expect(allowed).toContain('data-testid="gallery-sim-divider01"');
    expect(allowed.indexOf("gallery-netlist-")).toBeLessThan(
      allowed.indexOf("gallery-ai-"),
    );
    expect(allowed.indexOf("gallery-ai-")).toBeLessThan(
      allowed.indexOf("gallery-sim-"),
    );
    expect(tile(entry)).not.toContain("gallery-sim-");
  });

  it("marks where a circuit came from beside Netlist, never among its tags", () => {
    const shown = tile({ ...entry, tags: ["virtuoso-exported", "ota"] });
    expect(shown).toContain('data-testid="gallery-origin-divider01"');
    expect(shown).toContain(">Virtuoso</span>");
    expect(shown.indexOf("gallery-ai-")).toBeLessThan(
      shown.indexOf("gallery-origin-"),
    );
    expect(shown).toContain("gallery-tile-tag-divider01-ota");
    expect(shown).not.toContain("gallery-tile-tag-divider01-virtuoso");
  });

  it("shows a Subcomponent side mark and bidirectional parent/subcomponent links on wall tiles (#2658)", () => {
    const sub = tile({
      ...entry,
      id: "ag-1070-cp",
      tags: ["charge pump"],
      parentEntryId: "ag-1070",
      parentEntry: { id: "ag-1070", name: "AnalogGenie #1070" },
    });
    expect(sub).toContain('data-testid="gallery-subcomponent-ag-1070-cp"');
    expect(sub).toContain(">Subcomponent</span>");
    expect(sub).toContain('data-testid="gallery-parent-ag-1070-cp"');
    expect(sub).toContain("AnalogGenie #1070");
    expect(sub).toContain("gallery-tile-tag-ag-1070-cp-charge-pump");

    const parent = tile({
      ...entry,
      id: "ag-1070",
      name: "AnalogGenie #1070",
      subcomponentCount: 2,
      subcomponents: [
        { id: "ag-1070-cp", name: "AnalogGenie #1070 · CP" },
        { id: "ag-1070-bias", name: "AnalogGenie #1070 · Bias" },
      ],
    });
    expect(parent).toContain(
      'data-testid="gallery-subcomponents-count-ag-1070"',
    );
    expect(parent).toContain(
      'data-testid="gallery-subcomponent-link-ag-1070-cp"',
    );
    expect(parent).toContain(">CP</button>");
    expect(parent).toContain(">Bias</button>");
  });

  it("renders the top-left 45° Verified corner ribbon on wall tiles, opened reading cards, and optimistic pending flags (#2914)", () => {
    expect(tile(entry)).not.toContain('data-testid="gallery-verified-badge"');

    const verifiedWall = tile({ ...entry, verified: true });
    expect(verifiedWall).toContain('class="gallery-verified-ribbon"');
    expect(verifiedWall).toContain('class="gallery-verified-ribbon-band"');
    expect(verifiedWall).toContain('data-testid="gallery-verified-badge"');
    expect(verifiedWall).toContain("<svg");
    expect(verifiedWall).toContain("Verified");
    expect(verifiedWall.indexOf("gallery-verified-ribbon")).toBeLessThan(
      verifiedWall.indexOf("gallery-tile-preview"),
    );
    expect(verifiedWall.match(/gallery-verified-badge/gu)).toHaveLength(1);

    const verifiedReading = tile({ ...entry, verified: true }, true);
    expect(verifiedReading).toContain('class="gallery-verified-ribbon"');
    expect(verifiedReading).toContain('data-testid="gallery-verified-badge"');

    const optimisticOn = renderToStaticMarkup(
      createElement(GalleryWallTile, {
        entry,
        linkedId: null,
        duplicates: new Map(),
        datasetWall: null,
        isOwner: true,
        viewerId: "admin",
        ownerBusy: null,
        pendingPresentation: { verified: true },
        selectedTags: [],
        selectAuthor: () => {},
        toggleLike: async () => undefined,
        toggleTag: () => {},
        chooseConcept: () => {},
        setRejecting: () => {},
        setReviewing: () => {},
        setPresentation: async () => {},
        withdrawEntry: async () => {},
      }),
    );
    expect(optimisticOn).toContain('data-testid="gallery-verified-badge"');

    const optimisticOff = renderToStaticMarkup(
      createElement(GalleryWallTile, {
        entry: { ...entry, verified: true },
        linkedId: null,
        duplicates: new Map(),
        datasetWall: null,
        isOwner: true,
        viewerId: "admin",
        ownerBusy: null,
        pendingPresentation: { verified: false },
        selectedTags: [],
        selectAuthor: () => {},
        toggleLike: async () => undefined,
        toggleTag: () => {},
        chooseConcept: () => {},
        setRejecting: () => {},
        setReviewing: () => {},
        setPresentation: async () => {},
        withdrawEntry: async () => {},
      }),
    );
    expect(optimisticOff).not.toContain('data-testid="gallery-verified-badge"');
  });
});

describe("withGalleryLike", () => {
  const entry = (
    id: string,
    author: string,
    extra: Partial<GalleryFeedEntry> = {},
  ): GalleryFeedEntry => ({
    id,
    name: id,
    author,
    ownerUserId: author,
    description: "",
    createdAt: "2026-10-09T08:00:00.000Z",
    schemaVersion: 1,
    likes: 1,
    likedByViewer: true,
    ...extra,
  });
  const wall = {
    status: "ready" as const,
    pages: [
      [
        entry("amp", "Alice", {
          netlistable: true,
          aiGenerated: true,
          attention: {
            status: "needs-attention",
            issues: [
              { kind: "global-vdd", detail: "" },
              { kind: "global-vdd", detail: "" },
            ],
          },
        } as Partial<GalleryFeedEntry>),
        entry("osc", "Bob"),
      ],
    ],
    pinned: [],
    firstCursor: null,
    nextCursor: null,
    total: 2,
    authors: [
      { author: "Alice", ownerUserId: "Alice", count: 1 },
      { author: "Bob", ownerUserId: "Bob", count: 1 },
    ],
    filterCounts: {
      attention: 1,
      netlistable: 1,
      liked: 2,
      withoutNetlist: 1,
      ai: 1,
      human: 1,
      subcomponents: 1,
      topLevel: 1,
      attentionKinds: { "global-vdd": 1 },
    },
  };

  it("takes a like back off the Liked wall with its total, contributor and counts", () => {
    const next = withGalleryLike(
      {
        ...wall,
        pages: [
          [
            { ...wall.pages[0]![0]!, parentEntryId: "parent-1" },
            wall.pages[0]![1]!,
          ],
        ],
      },
      "amp",
      { likes: 0, likedByViewer: false },
      true,
    );
    expect(next.pages.flat().map(({ id }) => id)).toEqual(["osc"]);
    expect(next.total).toBe(1);
    expect(next.authors).toEqual([
      { author: "Bob", ownerUserId: "Bob", count: 1 },
    ]);
    expect(next.filterCounts).toEqual({
      attention: 0,
      netlistable: 0,
      liked: 1,
      withoutNetlist: 1,
      ai: 0,
      human: 1,
      subcomponents: 0,
      topLevel: 1,
      attentionKinds: { "global-vdd": 0 },
    });
  });

  it("keeps the entry elsewhere and applies the server's count", () => {
    const next = withGalleryLike(
      wall,
      "amp",
      { likes: 0, likedByViewer: false },
      false,
    );
    expect(
      next.pages
        .flat()
        .map(({ id, likes, likedByViewer }) => [id, likes, likedByViewer]),
    ).toEqual([
      ["amp", 0, false],
      ["osc", 1, true],
    ]);
    expect(next.total).toBe(2);
    expect(next.authors).toBe(wall.authors);
    expect(next.filterCounts).toMatchObject({ attention: 1, liked: 1 });
    expect(withGalleryLike(wall, "gone", { likes: 3 }, true)).toBe(wall);

    const tieredWall = {
      ...wall,
      pages: [
        wall.pages[0]?.map((item) =>
          item.id === "amp" ? { ...item, verified: true } : item,
        ) ?? [],
      ],
      filterCounts: {
        ...wall.filterCounts,
        verified: 1,
        netlistTier: 1,
        allTiers: 2,
        totalVerified: 5,
      },
    };
    const afterUnlike = withGalleryLike(
      tieredWall,
      "amp",
      { likes: 0, likedByViewer: false },
      true,
    );
    expect(afterUnlike.filterCounts).toMatchObject({
      verified: 0,
      netlistTier: 0,
      allTiers: 1,
      totalVerified: 5,
    });

    const soleVerified = tieredWall.pages[0]?.find((item) => item.id === "amp");
    expect(soleVerified).toBeDefined();
    if (soleVerified) {
      const afterUnpublish = withoutManagedGalleryEntry(
        {
          ...tieredWall,
          filterCounts: { ...tieredWall.filterCounts, totalVerified: 1 },
        },
        soleVerified,
      );
      expect(afterUnpublish.filterCounts).toMatchObject({
        verified: 0,
        netlistTier: 0,
        allTiers: 1,
        totalVerified: 0,
      });
    }
  });
});
