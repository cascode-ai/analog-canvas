import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

import {
  galleryFeedQueryKey,
  loadGalleryEntry,
  loadGalleryTagSummary,
  loadGalleryWall,
} from "./gallery-client";
import {
  earlyGalleryFetch,
  galleryEarlyFetchScript,
  GALLERY_EARLY_FILTERS_KEY,
  galleryEarlyUrls,
} from "./gallery-early-fetch";
import {
  GALLERY_ORDER_KEY,
  GALLERY_SEED_KEY,
  type GalleryOrder,
} from "./gallery-order";
import { REVIEW_STORES } from "./review-queue";
import {
  GALLERY_FILTERS_KEY,
  isPageReload,
  resolveGalleryFilters,
} from "./gallery-filters";

/** Navigation Timing that says how the page was loaded. */
const loadedBy = (type: string) => ({
  getEntriesByType: (kind: string) => (kind === "navigation" ? [{ type }] : []),
});

/** The query the landing preload builds for an unfiltered wall. */
const UNFILTERED = {
  tier: "auto" as const,
  author: null,
  ownerUserId: null,
  tags: [],
  netlistable: false,
  liked: false,
  attention: false,
  attentionKind: null,
  parts: [],
};

describe("the landing page's early Gallery requests (#1592)", () => {
  it("are the URLs the unfiltered wall's loaders ask for, in each order (#1615)", async () => {
    for (const order of [
      "random",
      "newest",
      "oldest",
      "parts",
      "fewest",
      "likes",
    ] as GalleryOrder[]) {
      const asked: string[] = [];
      const fetchLike = vi.fn(async (input: RequestInfo | URL) => {
        asked.push(String(input));
        return new Response("{}", { status: 401 });
      }) as unknown as typeof fetch;
      const query = { ...UNFILTERED, order, seed: "abc123" };
      await loadGalleryWall(fetchLike, query);
      await loadGalleryTagSummary(fetchLike, query);
      expect(asked, order).toEqual(galleryEarlyUrls(order, "abc123"));
    }
  });

  /** The inline script on `pathname`, with `stored` as the remembered filters. */
  const run = (
    pathname: string,
    search = "",
    stored: string | null = null,
    order: string | null = null,
    hostname = "analog-canvas.tokenzhang.com",
    timing = loadedBy("navigate"),
    seed: string | null = null,
  ) => {
    const window: Record<string, unknown> = {};
    const fetch = vi.fn(() => Promise.resolve(new Response("{}")));
    runInNewContext(galleryEarlyFetchScript(REVIEW_STORES), {
      window,
      location: { pathname, search, hostname },
      // The filters live for the tab, the order for the browser.
      sessionStorage: {
        getItem: (key: string) =>
          key === GALLERY_FILTERS_KEY
            ? stored
            : key === GALLERY_SEED_KEY
              ? seed
              : null,
        setItem: () => {},
      },
      localStorage: {
        getItem: (key: string) => (key === GALLERY_ORDER_KEY ? order : null),
      },
      fetch,
      performance: timing,
      URLSearchParams,
    });
    return { window, fetch };
  };

  it("starts reading the linked Review drawing while the page code loads", async () => {
    const { fetch, window } = run(
      "/review/",
      "?scope=community&id=example-entry",
    );
    const url = "/api/gallery/example-entry?summary=1";
    expect(fetch).toHaveBeenCalledExactlyOnceWith(url, {
      credentials: "same-origin",
    });
    const take = earlyGalleryFetch(
      window.__icmGalleryEarly as Record<string, Promise<Response>>,
      fetch as typeof globalThis.fetch,
    );
    await loadGalleryEntry(take, "example-entry");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("starts the chosen Review list while the page code loads", () => {
    const { fetch } = run("/review", "?scope=community");
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/gallery/review/community/queue",
      { credentials: "same-origin", priority: "low" },
    );
  });

  it("starts all default Review lists independently", () => {
    const { fetch } = run("/review");
    expect(fetch.mock.calls).toEqual(
      REVIEW_STORES.map((store) => [
        `/api/gallery/review/${store}/queue`,
        { credentials: "same-origin", priority: "low" },
      ]),
    );
  });

  it("does not start Gallery data on an ordinary loopback landing page", () => {
    for (const hostname of ["localhost", "127.0.0.1", "[::1]"])
      expect(run("/", "", null, null, hostname).fetch).not.toHaveBeenCalled();
  });

  it("start on the landing route only, shuffled unless the reader kept an order (#1615)", () => {
    const landing = run("/");
    const seed = landing.window.__icmGallerySeed as string;
    expect(seed).toMatch(/^[a-z0-9]{1,16}$/u);
    const urls = galleryEarlyUrls("random", seed);
    expect(landing.fetch.mock.calls).toEqual(
      urls.map((url) => [url, { credentials: "same-origin" }]),
    );
    expect(Object.keys(landing.window.__icmGalleryEarly as object)).toEqual(
      urls,
    );
    for (const order of ["newest", "oldest", "parts", "fewest", "likes"]) {
      const kept = run("/", "", null, order);
      expect(kept.window.__icmGallerySeed).toBeUndefined();
      expect(
        (kept.fetch.mock.calls as unknown as [string][]).map(([url]) => url),
      ).toEqual(galleryEarlyUrls(order as GalleryOrder, ""));
    }
    // Anything else kept reads as the default shuffle.
    expect(run("/", "", null, "sideways").window.__icmGallerySeed).toBeTypeOf(
      "string",
    );
    for (const path of ["/editor", "/g/abc", "/analytics"])
      expect(run(path).fetch).not.toHaveBeenCalled();
    // The tab's kept shuffle: coming back asks for the same wall.
    expect(
      run("/", "", null, null, undefined, undefined, "kept42").window
        .__icmGallerySeed,
    ).toBe("kept42");
  });

  it("start only for a wall that opens unfiltered, so none is wasted", () => {
    expect(GALLERY_EARLY_FILTERS_KEY).toBe(GALLERY_FILTERS_KEY);
    const saved = (narrowing: object) =>
      JSON.stringify({ ...resolveGalleryFilters("", null), ...narrowing });
    const cases: [search: string, stored: string | null, starts: boolean][] = [
      ["", null, true],
      ["", "{}", true],
      ["", "not json", true],
      // A reader who cleared every filter; a Shelf does not need wall data.
      ["", saved({}), true],
      ["", saved({ view: "shelf" }), false],
      // A netlist side is never restored, so the wall opens unfiltered.
      ["", saved({ withoutNetlist: true }), true],
      ["", saved({ ai: "human" }), false],
      ["", saved({ ai: "dataset" }), false],
      ["", saved({ tags: ["amplifier"] }), false],
      ["", saved({ netlistable: true }), true],
      ["", saved({ liked: true }), false],
      ["", saved({ attention: true }), false],
      ["", saved({ parts: ["11-20"] }), false],
      ["", saved({ author: "Ada" }), false],
      ["", saved({ ownerUserId: "user-1" }), false],
      ["", saved({ tier: "auto" }), true],
      ["", saved({ tier: "verified" }), false],
      ["", saved({ tier: "netlist" }), false],
      ["", saved({ tier: "all" }), false],
      ["?tier=netlist", null, false],
      ["?verified=1", null, false],
      ["?netlist=1", null, false],
      ["?entry=abc", saved({}), false],
    ];
    for (const [search, stored, starts] of cases) {
      const fetched = run("/", search, stored).fetch.mock.calls.length > 0;
      expect(fetched, `${search} ${stored}`).toBe(starts);
      if (!fetched) continue;
      // What it starts is what the landing preload then asks for.
      const filters = resolveGalleryFilters(search, stored);
      expect(
        galleryFeedQueryKey({ ...filters, q: "", source: null }),
        `${search} ${stored}`,
      ).toBe("tier=auto");
    }
  });

  it("start for a reloaded search, which the wall opens without (#1675)", () => {
    const cases: [
      search: string,
      navigation: string,
      starts: boolean,
      expectedSearch: string,
    ][] = [
      // A shared link's search is that search's own wall.
      ["?q=mirror", "navigate", false, "mirror"],
      ["?q=mirror", "back_forward", false, "mirror"],
      // Reloaded, the search is gone and the wall is the unfiltered one.
      ["?q=mirror", "reload", true, ""],
      // So is the netlist side.
      ["?q=mirror&netlist=1", "reload", true, ""],
      ["?netlist=1", "back_forward", false, ""],
      // Every other filter stays, so the wall is still narrowed.
      ["?q=mirror&tags=bias", "reload", false, ""],
    ];
    for (const [search, navigation, starts, expectedSearch] of cases) {
      const label = `${navigation} ${search}`;
      // The inline script and the wall read the same Navigation Timing.
      const timing = loadedBy(navigation);
      const fetched =
        run("/", search, null, null, undefined, timing).fetch.mock.calls
          .length > 0;
      expect(fetched, label).toBe(starts);
      // The landing preload resolves the same filters the wall opens with.
      const filters = resolveGalleryFilters(search, null, {
        reload: isPageReload(timing),
      });
      expect(filters.search, label).toBe(expectedSearch);
      if (fetched)
        expect(
          galleryFeedQueryKey({ ...filters, q: filters.search, source: null }),
          label,
        ).toBe("tier=auto");
    }
  });

  it("answer a loader's same request once; anything else goes out", async () => {
    const early = new Response("early");
    const fallback = vi.fn(async () => new Response("network"));
    const fetchLike = earlyGalleryFetch(
      { "/api/gallery": Promise.resolve(early) },
      fallback as unknown as typeof fetch,
    );
    expect(await fetchLike("/api/gallery")).toBe(early);
    expect(await (await fetchLike("/api/gallery")).text()).toBe("network");
    expect(await (await fetchLike("/api/gallery?tags=a")).text()).toBe(
      "network",
    );
    expect(fallback).toHaveBeenCalledTimes(2);
    // Without the inline script, every request goes out.
    const plain = earlyGalleryFetch(
      undefined,
      fallback as unknown as typeof fetch,
    );
    await plain("/api/gallery");
    expect(fallback).toHaveBeenCalledTimes(3);
  });
});
