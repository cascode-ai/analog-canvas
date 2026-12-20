import { afterEach, describe, expect, it, vi } from "vitest";

import {
  announceGalleryChange,
  galleryCountLabel,
  galleryQueryFromFilters,
  galleryFeedQueryKey,
  galleryPreviewUrl,
  GALLERY_ENTRY_MISSING,
  GALLERY_READER_CHANGED,
  loadGalleryEntry,
  loadGalleryFeed,
  loadGalleryTagSummary,
  loadGalleryWall,
  primeGalleryPreview,
  subscribeGalleryRefresh,
  warmGalleryPreviews,
  galleryWallEntries,
  withRefreshedPage,
  WARMED_GALLERY_PREVIEWS,
  type GalleryFeedEntry,
} from "./gallery-client";
import { resolveGalleryFilters } from "./gallery-filters";
import { OFFLINE_FAILURE, requestFailureOf } from "./request-failure";

it("loads the linked wall's complete query, including source, text and both negative filters", async () => {
  const filters = resolveGalleryFilters(
    "?source=analoggenie&q=mirror&netlist=0&ai=dataset&owner=alice&author=Old&tags=bias&parts=6-10&liked=1&attention=1&reason=unrouted",
    null,
  );
  const query = galleryQueryFromFilters(filters, {
    order: "random",
    seed: "fixed",
  });
  expect(galleryFeedQueryKey(query)).toBe(
    "source=analoggenie&q=mirror&attention=1&reason=unrouted&owner=alice&tags=bias&netlistable=0&ai=dataset&liked=1&parts=6-10",
  );
  const asked: string[] = [];
  await loadGalleryFeed(async (url) => {
    asked.push(String(url));
    return Response.json({ entries: [], nextCursor: null });
  }, query);
  expect(asked).toEqual([`/api/gallery?${galleryFeedQueryKey(query)}`]);
});

it("ranks a search by relevance unless the reader chose an order, Newest too (#2751)", () => {
  const searched = resolveGalleryFilters(
    "?q=op-amp&functions=dac&implementations=r-2r,current-steering&attributes=single-ended",
    null,
  );
  // A shuffle is the unsearched wall's; a search asks for no order at all.
  expect(
    galleryFeedQueryKey(
      galleryQueryFromFilters(searched, { order: "random", seed: "fixed" }),
    ),
  ).toBe(
    "q=op-amp&functions=dac&implementations=r-2r%2Ccurrent-steering&attributes=single-ended&tier=auto",
  );
  expect(
    galleryFeedQueryKey(galleryQueryFromFilters(searched, { order: "newest" })),
  ).toMatch(/&order=newest$/u);
  expect(
    galleryFeedQueryKey(
      galleryQueryFromFilters({ ...searched, search: "" }, { order: "newest" }),
    ),
  ).not.toContain("order=");
});

it("asks for the community's circuits alone while the datasets are hidden", () => {
  const hidden = resolveGalleryFilters("?source=community&ai=0", null);
  expect(
    galleryFeedQueryKey(galleryQueryFromFilters(hidden, { order: "newest" })),
  ).toBe("source=community&ai=0&tier=auto");
});

class FakeBroadcastChannel {
  static readonly channels = new Map<string, Set<FakeBroadcastChannel>>();

  private readonly listeners = new Set<
    (event: MessageEvent<unknown>) => void
  >();

  constructor(readonly name: string) {
    const peers = FakeBroadcastChannel.channels.get(name) ?? new Set();
    peers.add(this);
    FakeBroadcastChannel.channels.set(name, peers);
  }

  addEventListener(
    type: string,
    listener: (event: MessageEvent<unknown>) => void,
  ): void {
    if (type === "message") this.listeners.add(listener);
  }

  removeEventListener(
    type: string,
    listener: (event: MessageEvent<unknown>) => void,
  ): void {
    if (type === "message") this.listeners.delete(listener);
  }

  postMessage(data: unknown): void {
    for (const peer of FakeBroadcastChannel.channels.get(this.name) ?? []) {
      if (peer === this) continue;
      for (const listener of peer.listeners) {
        listener({ data } as MessageEvent<unknown>);
      }
    }
  }

  close(): void {
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
    this.listeners.clear();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeBroadcastChannel.channels.clear();
});

it("requests tag counts for the wall's filters, leaving out its tag choice", async () => {
  const payload = {
    tags: [{ tag: "ota", count: 2 }],
    groups: [{ group: "Amplifiers", count: 2 }],
    functions: [{ id: "op-amp", count: 2 }],
    implementations: [],
    attributes: [{ id: "single-ended", count: 1 }],
    attributed: 1,
  };
  const fetchLike = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json(payload));
  expect(await loadGalleryTagSummary(fetchLike, { netlistable: true })).toEqual(
    payload,
  );
  expect(fetchLike).toHaveBeenLastCalledWith(
    "/api/gallery/tags?netlistable=1",
    { credentials: "same-origin" },
  );
  await loadGalleryTagSummary(fetchLike, {
    netlistable: false,
    withoutNetlist: true,
    ai: "human",
  });
  expect(fetchLike).toHaveBeenLastCalledWith(
    "/api/gallery/tags?netlistable=0&ai=0",
    { credentials: "same-origin" },
  );
  await loadGalleryTagSummary(fetchLike, { netlistable: false });
  expect(fetchLike).toHaveBeenLastCalledWith("/api/gallery/tags", {
    credentials: "same-origin",
  });
  // A wall narrowed to one contributor counts only their tags. The tag and
  // concept choices go along: the server leaves each one out of its own
  // counts, and narrows the others' by it (#2751).
  await loadGalleryTagSummary(fetchLike, {
    author: "Singh",
    ownerUserId: "user-1",
    tags: ["ota"],
    functions: ["op-amp"],
    netlistable: true,
    order: "likes",
  });
  expect(fetchLike).toHaveBeenLastCalledWith(
    "/api/gallery/tags?owner=user-1&tags=ota&functions=op-amp&netlistable=1",
    { credentials: "same-origin" },
  );
  await loadGalleryTagSummary(fetchLike, { author: "Singh" });
  expect(fetchLike).toHaveBeenLastCalledWith("/api/gallery/tags?author=Singh", {
    credentials: "same-origin",
  });
});

it("asks the server to search, and counts tags for the same search", async () => {
  const fetchLike = vi
    .fn<typeof fetch>()
    .mockImplementation(async () =>
      Response.json({ entries: [], nextCursor: null, total: 3 }),
    );
  // One query builder for the wall and the Editor panel: the words go to the
  // server, trimmed, beside every other filter and the cursor.
  await loadGalleryFeed(fetchLike, {
    q: "  three stage ",
    tags: ["ota"],
    cursor: "c-1",
  });
  expect(fetchLike).toHaveBeenLastCalledWith(
    "/api/gallery?q=three+stage&tags=ota&cursor=c-1",
    { credentials: "same-origin" },
  );
  // The page carries the search the server says it applied, and only that.
  fetchLike.mockImplementationOnce(async () =>
    Response.json({ entries: [], nextCursor: null, total: 0, search: "zzz" }),
  );
  expect(await loadGalleryFeed(fetchLike, { q: "zzz" })).toMatchObject({
    search: "zzz",
  });
  expect(await loadGalleryFeed(fetchLike, { q: "zzz" })).not.toHaveProperty(
    "search",
  );
  await loadGalleryFeed(fetchLike, { q: "   " });
  expect(fetchLike).toHaveBeenLastCalledWith("/api/gallery", {
    credentials: "same-origin",
  });
  await loadGalleryTagSummary(fetchLike, { q: "stage", netlistable: true });
  expect(fetchLike).toHaveBeenLastCalledWith(
    "/api/gallery/tags?q=stage&netlistable=1",
    { credentials: "same-origin" },
  );
  // A server answer is a count of matches, not "so far".
  expect(galleryCountLabel(3, { searched: true })).toBe("3 matching circuits");
  expect(galleryCountLabel(1, { searched: true })).toBe("1 matching circuit");
});

it("asks for Needs attention with its reason, AI, Liked and sizes, and reads their counts", async () => {
  const filterCounts = {
    attention: 2,
    netlistable: 0,
    liked: 1,
    attentionKinds: { "global-vdd": 2, "suspected-disconnection": 1 },
    componentRanges: { "0-10": 1, "11-20": 1, "31-": 1 },
  };
  const fetchLike = vi
    .fn<typeof fetch>()
    .mockImplementation(async () =>
      Response.json({ entries: [], nextCursor: null, filterCounts }),
    );
  // The wall's quick filters reach the server; the browser filters nothing.
  const filters = {
    attention: true,
    attentionKind: "suspected-disconnection",
    ai: "ai" as const,
    liked: true,
    parts: ["11-20", "31-"],
  };
  expect(await loadGalleryFeed(fetchLike, filters)).toMatchObject({
    filterCounts,
  });
  expect(fetchLike).toHaveBeenLastCalledWith(
    "/api/gallery?attention=1&reason=suspected-disconnection&ai=1&liked=1&parts=11-20%2C31-",
    { credentials: "same-origin" },
  );
  // The tag counts beside the wall are narrowed the same way.
  await loadGalleryTagSummary(fetchLike, { ...filters, ai: "human" });
  expect(fetchLike).toHaveBeenLastCalledWith(
    "/api/gallery/tags?attention=1&reason=suspected-disconnection&ai=0&liked=1&parts=11-20%2C31-",
    { credentials: "same-origin" },
  );
  // A reason means nothing outside Needs attention.
  await loadGalleryFeed(fetchLike, { attentionKind: "global-vdd" });
  expect(fetchLike).toHaveBeenLastCalledWith("/api/gallery", {
    credentials: "same-origin",
  });
});

it("serializes subcomponents=1|0 and reads subcomponents/topLevel filterCounts (#2658)", async () => {
  const fetchLike = vi.fn<typeof fetch>(async () =>
    Response.json({
      entries: [],
      nextCursor: null,
      filterCounts: {
        attention: 0,
        netlistable: 5,
        liked: 0,
        subcomponents: 3,
        topLevel: 10,
      },
    }),
  );
  const page = await loadGalleryFeed(fetchLike, { subcomponents: "only" });
  expect(fetchLike).toHaveBeenLastCalledWith("/api/gallery?subcomponents=1", {
    credentials: "same-origin",
  });
  expect(page).toMatchObject({
    filterCounts: { subcomponents: 3, topLevel: 10 },
  });
  await loadGalleryTagSummary(fetchLike, { subcomponents: "hide" });
  expect(fetchLike).toHaveBeenLastCalledWith(
    "/api/gallery/tags?subcomponents=0",
    { credentials: "same-origin" },
  );
});

it("serializes tier=auto|verified|netlist|all, lets explicit netlist filters override tier=auto, and reads effectiveTier and tier filterCounts", async () => {
  const fetchLike = vi.fn<typeof fetch>(async () =>
    Response.json({
      entries: [],
      nextCursor: null,
      effectiveTier: "verified",
      filterCounts: {
        attention: 0,
        netlistable: 5,
        liked: 0,
        verified: 2,
        netlistTier: 6,
        allTiers: 9,
        totalVerified: 4,
      },
    }),
  );
  const autoFilters = resolveGalleryFilters("", null);
  const page = await loadGalleryFeed(
    fetchLike,
    galleryQueryFromFilters(autoFilters, { order: "newest" }),
  );
  expect(fetchLike).toHaveBeenLastCalledWith("/api/gallery?tier=auto", {
    credentials: "same-origin",
  });
  expect(page).toMatchObject({
    effectiveTier: "verified",
    filterCounts: {
      verified: 2,
      netlistTier: 6,
      allTiers: 9,
      totalVerified: 4,
    },
  });

  // Explicit With/Without Netlist overrides tier=auto so unverified circuits are not hidden.
  const netlistFilters = resolveGalleryFilters("?netlist=1", null);
  await loadGalleryFeed(
    fetchLike,
    galleryQueryFromFilters(netlistFilters, { order: "newest" }),
  );
  expect(fetchLike).toHaveBeenLastCalledWith("/api/gallery?netlistable=1", {
    credentials: "same-origin",
  });

  const netlistTierFilters = resolveGalleryFilters("?tier=netlist", null);
  await loadGalleryTagSummary(
    fetchLike,
    galleryQueryFromFilters(netlistTierFilters, { order: "newest" }),
  );
  expect(fetchLike).toHaveBeenLastCalledWith("/api/gallery/tags?tier=netlist", {
    credentials: "same-origin",
  });
});

describe("Gallery preview caching", () => {
  it("starts the first page's previews, by the tiles' own URLs, as soon as it answers (#1590)", () => {
    const entries = Array.from({ length: 12 }, (_, index) => ({
      id: `e${index}`,
      previewRevision: `r${index}`,
    })) as GalleryFeedEntry[];
    const loaded: string[] = [];
    warmGalleryPreviews({ entries, nextCursor: null, total: 12 }, (url) =>
      loaded.push(url),
    );
    expect(loaded).toHaveLength(WARMED_GALLERY_PREVIEWS);
    expect(loaded[0]).toBe(galleryPreviewUrl("e0", "r0"));
    // A failed first page starts nothing.
    warmGalleryPreviews(OFFLINE_FAILURE, (url) => loaded.push(url));
    expect(loaded).toHaveLength(WARMED_GALLERY_PREVIEWS);
  });

  it("uses one immutable URL per preview revision", () => {
    expect(galleryPreviewUrl("entry-1", "revision 0")).toBe(
      "/api/gallery/entry-1/preview.svg?v=revision%200&render=formula-label-v5",
    );
    expect(galleryPreviewUrl("entry-1", "revision-7")).toBe(
      "/api/gallery/entry-1/preview.svg?v=revision-7&render=formula-label-v5",
    );
    expect(galleryPreviewUrl("entry-1")).toBe(
      "/api/gallery/entry-1/preview.svg",
    );
  });

  it("warms only a revisioned preview without delaying on failure", async () => {
    const fetchLike = vi
      .fn()
      .mockResolvedValueOnce(new Response("<svg/>"))
      .mockRejectedValueOnce(new Error("offline")) as unknown as typeof fetch;

    await primeGalleryPreview("entry-1", "revision-3", fetchLike);
    await primeGalleryPreview("entry-1", "revision-4", fetchLike);
    await primeGalleryPreview("entry-1", undefined, fetchLike);

    expect(fetchLike).toHaveBeenCalledTimes(2);
    expect(fetchLike).toHaveBeenNthCalledWith(
      1,
      "/api/gallery/entry-1/preview.svg?v=revision-3&render=formula-label-v5",
      { credentials: "same-origin", cache: "reload" },
    );
  });
});

describe("Gallery refresh notifications", () => {
  it("broadcasts a successful mutation to another tab", () => {
    vi.stubGlobal(
      "BroadcastChannel",
      FakeBroadcastChannel as unknown as typeof BroadcastChannel,
    );
    const remote = new FakeBroadcastChannel("analog-canvas-gallery-change-v1");
    const messages: unknown[] = [];
    remote.addEventListener("message", (event) => messages.push(event.data));

    announceGalleryChange({
      entryId: "entry-1",
      previewRevision: "revision-5",
    });

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: "gallery-changed",
      entryId: "entry-1",
      previewRevision: "revision-5",
    });
  });

  it("accepts valid cross-tab messages and ignores malformed ones", () => {
    vi.stubGlobal(
      "BroadcastChannel",
      FakeBroadcastChannel as unknown as typeof BroadcastChannel,
    );
    const changes: unknown[] = [];
    const unsubscribe = subscribeGalleryRefresh((change) =>
      changes.push(change),
    );
    const remote = new FakeBroadcastChannel("analog-canvas-gallery-change-v1");

    remote.postMessage({ type: "gallery-changed", sourceId: "other-tab" });
    remote.postMessage({
      type: "gallery-changed",
      sourceId: "other-tab",
      entryId: "entry-2",
      previewRevision: "revision-6",
    });

    expect(changes).toEqual([
      { entryId: "entry-2", previewRevision: "revision-6" },
    ]);
    unsubscribe();
  });
});

describe("refreshing the ordinary Gallery pages", () => {
  const entry = (id: string): GalleryFeedEntry => ({
    id,
    name: id,
    author: "tz",
    description: "",
    createdAt: "2026-09-20T00:00:00.000Z",
    schemaVersion: 1,
  });
  const first = [entry("x"), entry("y")];
  const older = [entry("z"), entry("w")];
  const wall = {
    status: "ready" as const,
    pages: [first, older],
    pinned: [],
    firstCursor: "after-y",
    nextCursor: "after-w",
    total: 6,
  };

  it("keeps later pages and their cursor when refreshing the same first page", () => {
    const result = withRefreshedPage(wall, {
      ordinary: {
        entries: first.map((item) => ({ ...item })),
        nextCursor: "after-y",
        total: 8,
      },
      pinned: [{ ...entry("z"), pinnedAt: "2026-12-01" }],
    });
    expect(result.pages).toEqual([first, older]);
    expect(result.nextCursor).toBe("after-w");
    expect(galleryWallEntries(result).map(({ id }) => id)).toEqual([
      "z",
      "x",
      "y",
      "w",
    ]);
  });

  it("continues from the new first page if its ID order or cursor changes", () => {
    for (const [entries, cursor] of [
      [[first[1]!, first[0]!], "after-y"],
      [first, "new-cursor"],
      [first, null],
    ] as const) {
      const result = withRefreshedPage(wall, {
        ordinary: { entries: [...entries], nextCursor: cursor, total: 8 },
        pinned: [],
      });
      expect(result.pages).toEqual([entries]);
      expect(result.nextCursor).toBe(cursor);
    }
  });
});

describe("the wall's pinned head (#2758)", () => {
  const entry = (id: string, pinnedAt?: string): GalleryFeedEntry => ({
    id,
    name: id,
    author: "tz",
    description: "",
    createdAt: "2026-09-20T00:00:00.000Z",
    schemaVersion: 1,
    ...(pinnedAt ? { pinnedAt } : {}),
  });

  it("asks for the pinned circuits beside the unchanged ordinary first page", async () => {
    const asked: string[] = [];
    const wall = await loadGalleryWall(
      async (url) => {
        asked.push(String(url));
        return Response.json(
          String(url).includes("pinned=1")
            ? {
                entries: [entry("p2", "2026-12-02"), entry("p1", "2026-12-01")],
                nextCursor: null,
              }
            : {
                entries: [entry("a"), entry("p1", "2026-12-01"), entry("b")],
                nextCursor: "b-cursor",
              },
        );
      },
      { order: "oldest", tags: ["ota"] },
    );
    // The head asks in pin order, whatever the wall's order.
    expect(asked.sort()).toEqual([
      "/api/gallery?tags=ota&order=oldest",
      "/api/gallery?tags=ota&pinned=1",
    ]);
    expect(wall).toMatchObject({
      ordinary: {
        entries: [{ id: "a" }, { id: "p1" }, { id: "b" }],
        nextCursor: "b-cursor",
      },
      pinned: [{ id: "p2" }, { id: "p1" }],
    });
  });

  it("shows the page alone when nothing is pinned or the head cannot load", async () => {
    const page = { entries: [entry("a")], nextCursor: null };
    for (const head of [
      Response.json({ entries: [], nextCursor: null }),
      new Response("", { status: 503 }),
      // A Worker from before pinned=1 answers with its usual page.
      Response.json({ entries: [entry("b"), entry("a")], nextCursor: "b" }),
    ])
      expect(
        await loadGalleryWall(
          async (url) =>
            String(url).includes("pinned=1") ? head : Response.json(page),
          {},
        ),
      ).toMatchObject({ ordinary: page, pinned: [] });
  });

  it("composes the returned head, the link and the ordinary pages in order", () => {
    const pinned = [entry("p", "2026-12-01"), entry("q", "2026-12-02")];
    const linkedEntry = entry("x");
    const overflow = entry("r", "2026-11-30");
    const pages = [
      [overflow, entry("a")],
      [linkedEntry, pinned[0]!],
    ];
    const ids = (entries: GalleryFeedEntry[]) => entries.map(({ id }) => id);
    const wall = { pinned, linkedEntry, pages };
    expect(ids(galleryWallEntries(wall))).toEqual(["p", "q", "x", "r", "a"]);
    expect(
      ids(galleryWallEntries({ ...wall, linkedEntry: pinned[1] })),
    ).toEqual(["p", "q", "r", "a", "x"]);
  });

  it("uses the current copy of the linked card if a refresh finds it on the first ordinary page", () => {
    const link = entry("x");
    const updated = { ...link, name: "A newer title" };
    const previous = withRefreshedPage(undefined, {
      pinned: [],
      ordinary: { entries: [entry("a")], nextCursor: "next", total: 2 },
    });
    const refreshed = withRefreshedPage(
      { ...previous, linkedEntry: link },
      {
        pinned: [],
        ordinary: {
          entries: [entry("a"), updated],
          nextCursor: null,
          total: 2,
        },
      },
    );
    expect(galleryWallEntries(refreshed)).toEqual([updated, entry("a")]);
  });
});

describe("one Gallery tile", () => {
  it("asks for the tile alone", async () => {
    const fetchLike = vi.fn<typeof fetch>(async () =>
      Response.json({ status: "public", entry: { id: "entry-1" } }),
    );
    await expect(loadGalleryEntry(fetchLike, "entry-1")).resolves.toEqual({
      id: "entry-1",
    });
    expect(fetchLike).toHaveBeenCalledWith(
      "/api/gallery/entry-1?summary=1",
      expect.anything(),
    );
  });

  it("calls a link's circuit removed only when the wall does not hold it", async () => {
    const answer = (response: Response) =>
      loadGalleryEntry(async () => response, "entry-1");
    expect(await answer(new Response("", { status: 404 }))).toBe(
      GALLERY_ENTRY_MISSING,
    );
    expect(
      await answer(
        Response.json({ status: "withdrawn", entry: { id: "entry-1" } }),
      ),
    ).toBe(GALLERY_ENTRY_MISSING);
    const refused = Response.json({ error: "forbidden" }, { status: 403 });
    expect(await answer(refused.clone())).toEqual(
      await requestFailureOf(refused),
    );
  });
});

it("prioritizes a reader change on the pin stream when the ordinary list fails", async () => {
  const wall = await loadGalleryWall(
    async (url) =>
      new Response(null, {
        status: String(url).includes("pinned=1") ? 403 : 503,
      }),
    {},
  );
  expect(wall).toBe(GALLERY_READER_CHANGED);
});
