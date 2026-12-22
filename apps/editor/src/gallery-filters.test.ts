import { galleryEntryMatchesQuery } from "./gallery-search";
import { describe, expect, it } from "vitest";
import {
  createDefaultGalleryFilters,
  galleryFilterSearch,
  galleryFiltersNarrowQuery,
  parseGalleryFilterQuery,
  isPageReload,
  parseStoredGalleryFilters,
  resolveGalleryFilters,
  storedGalleryFilters,
} from "./gallery-filters";

describe("gallery filter preferences", () => {
  it("reads every narrowing choice out of a link", () => {
    const { filters, narrowed } = parseGalleryFilterQuery(
      "?view=shelf&author=alice&owner=account-alice&tags=bias,opamp&functions=dac,adc&implementations=r-2r&attributes=single-ended&q=mirror&netlist=1&liked=1&parts=11-20,31-",
    );
    expect(filters).toEqual({
      view: "shelf",
      tier: "auto",
      author: "alice",
      ownerUserId: "account-alice",
      tags: ["bias", "opamp"],
      functions: ["dac", "adc"],
      implementations: ["r-2r"],
      attributes: ["single-ended"],
      search: "mirror",
      netlistable: true,
      withoutNetlist: false,
      withoutReference: false,
      sim: false,
      ai: null,
      subcomponents: null,
      liked: true,
      attention: false,
      attentionKind: null,
      parts: ["11-20", "31-"],
      source: null,
      hideDatasets: false,
    });
    expect(narrowed).toBe(true);
  });

  it("keeps the reference datasets off the wall when asked, by link and in storage", () => {
    const linked = parseGalleryFilterQuery("?source=community");
    expect(linked.filters).toMatchObject({ source: null, hideDatasets: true });
    expect(linked.narrowed).toBe(true);
    expect(galleryFilterSearch("", linked.filters)).toBe("?source=community");
    // A dataset's own wall names the dataset, whatever else is asked.
    expect(
      galleryFilterSearch("", {
        ...linked.filters,
        source: "analoggenie",
        hideDatasets: false,
      }),
    ).toBe("?source=analoggenie");
    // The choice is remembered, and shown datasets store nothing true.
    expect(
      resolveGalleryFilters("", storedGalleryFilters(linked.filters))
        .hideDatasets,
    ).toBe(true);
    expect(storedGalleryFilters(createDefaultGalleryFilters())).toContain(
      '"hideDatasets":false',
    );
  });

  it("opens a reference dataset's wall by its link or one of its circuits (#1510)", () => {
    const linked = parseGalleryFilterQuery("?source=analoggenie");
    expect(linked.filters.source).toBe("analoggenie");
    expect(linked.narrowed).toBe(true);
    expect(galleryFilterSearch("", linked.filters)).toBe("?source=analoggenie");
    // An unknown source is the community wall.
    expect(parseGalleryFilterQuery("?source=nowhere").filters.source).toBe(
      null,
    );
    // A dataset circuit's link opens its dataset; a community one, the
    // community wall, whatever was stored.
    const stored = JSON.stringify({ source: "circuitthink" });
    expect(resolveGalleryFilters("?entry=ag-308", stored).source).toBe(
      "analoggenie",
    );
    expect(resolveGalleryFilters("?entry=pxxj67dmag", stored).source).toBe(
      null,
    );
    expect(resolveGalleryFilters("", stored).source).toBe("circuitthink");
  });

  it("carries the other side of each pair: without a netlist, AI or by hand", () => {
    const { filters, narrowed } = parseGalleryFilterQuery("?netlist=0&ai=1");
    expect(filters).toMatchObject({
      netlistable: false,
      withoutNetlist: true,
      ai: "ai",
    });
    expect(narrowed).toBe(true);
    expect(parseGalleryFilterQuery("?ai=0").filters.ai).toBe("human");
    // The third side, the datasets' circuits (#1697).
    expect(parseGalleryFilterQuery("?ai=dataset").filters.ai).toBe("dataset");
    expect(
      galleryFilterSearch("", {
        ...filters,
        withoutNetlist: false,
        ai: "dataset",
      }),
    ).toBe("?ai=dataset");
    expect(galleryFilterSearch("", filters)).toBe("?netlist=0&ai=1");
    // Circuits whose author gave no reference image (#2129), by link and in
    // storage.
    const unreferenced = parseGalleryFilterQuery("?reference=0");
    expect(unreferenced.filters.withoutReference).toBe(true);
    expect(unreferenced.narrowed).toBe(true);
    expect(galleryFilterSearch("", unreferenced.filters)).toBe("?reference=0");
    expect(
      parseStoredGalleryFilters(storedGalleryFilters(unreferenced.filters))
        ?.withoutReference,
    ).toBe(true);
    // Circuits wearing the Sim mark, the same way.
    const simulated = parseGalleryFilterQuery("?sim=1");
    expect(simulated.filters.sim).toBe(true);
    expect(simulated.narrowed).toBe(true);
    expect(galleryFilterSearch("", simulated.filters)).toBe("?sim=1");
    expect(
      parseStoredGalleryFilters(storedGalleryFilters(simulated.filters))?.sim,
    ).toBe(true);
    expect(
      galleryFilterSearch("", {
        ...filters,
        withoutNetlist: false,
        ai: "human",
      }),
    ).toBe("?ai=0");
    // Storage keeps the AI side, never a netlist side: the wall opens on
    // circuits with and without a netlist unless a link names one.
    const stored = parseStoredGalleryFilters(
      JSON.stringify({ netlistable: true, withoutNetlist: true, ai: "human" }),
    );
    expect(stored).toMatchObject({
      netlistable: false,
      withoutNetlist: false,
      ai: "human",
    });
    expect(
      JSON.parse(
        storedGalleryFilters({ ...filters, netlistable: true, ai: "human" }),
      ),
    ).not.toHaveProperty("netlistable");
  });

  it("carries one attention reason, and only under Needs attention", () => {
    expect(
      parseGalleryFilterQuery("?attention=1&reason=global-vdd").filters
        .attentionKind,
    ).toBe("global-vdd");
    // A reason without Needs attention, or one no reason could spell, is
    // dropped; the Worker ignores a well-formed reason it does not know.
    expect(
      parseGalleryFilterQuery("?reason=global-vdd").filters.attentionKind,
    ).toBeNull();
    expect(
      parseGalleryFilterQuery("?attention=1&reason=Not%20a%20reason").filters
        .attentionKind,
    ).toBeNull();
    const params = new URLSearchParams(
      galleryFilterSearch("", {
        ...createDefaultGalleryFilters(),
        attention: true,
        attentionKind: "suspected-disconnection",
      }),
    );
    expect(params.get("reason")).toBe("suspected-disconnection");
    expect(
      new URLSearchParams(
        galleryFilterSearch("?attention=1&reason=global-vdd", {
          ...createDefaultGalleryFilters(),
          attentionKind: "global-vdd",
        }),
      ).has("reason"),
    ).toBe(false);
    expect(
      parseStoredGalleryFilters(
        JSON.stringify({ attention: true, attentionKind: "global-vdd" }),
      )?.attentionKind,
    ).toBe("global-vdd");
  });

  it("treats a bare wall as no request at all", () => {
    const { filters, narrowed, namesView } = parseGalleryFilterQuery("?view=");
    expect(filters).toEqual(createDefaultGalleryFilters());
    expect(narrowed).toBe(false);
    expect(namesView).toBe(true);
  });

  it("parses, serializes, and persists quality tier and verified=1 links", () => {
    expect(createDefaultGalleryFilters().tier).toBe("auto");
    const fromVerified = parseGalleryFilterQuery("?verified=1");
    expect(fromVerified.filters.tier).toBe("verified");
    expect(fromVerified.narrowed).toBe(true);
    expect(galleryFilterSearch("?verified=1", fromVerified.filters)).toBe(
      "?tier=verified",
    );
    expect(
      galleryFilterSearch("?tier=verified", createDefaultGalleryFilters()),
    ).toBe("");

    for (const tier of ["verified", "netlist", "all"] as const) {
      const parsed = parseGalleryFilterQuery(`?tier=${tier}`);
      expect(parsed.filters.tier).toBe(tier);
      expect(parsed.narrowed).toBe(true);
      expect(galleryFilterSearch("", parsed.filters)).toBe(`?tier=${tier}`);
      expect(
        parseStoredGalleryFilters(storedGalleryFilters(parsed.filters))?.tier,
      ).toBe(tier);
    }
    expect(parseGalleryFilterQuery("?tier=unknown").filters.tier).toBe("auto");
  });

  it("writes the filters back without disturbing other parameters", () => {
    const search = galleryFilterSearch("?seed=demo&author=bob&netlist=1", {
      ...createDefaultGalleryFilters(),
      tags: ["bias"],
      liked: true,
    });
    const params = new URLSearchParams(search);
    expect(params.get("seed")).toBe("demo");
    expect(params.get("tags")).toBe("bias");
    expect(params.get("liked")).toBe("1");
    // Cleared choices leave, so the URL never outlives the state it describes.
    expect(params.has("author")).toBe(false);
    expect(params.has("owner")).toBe(false);
    expect(params.has("netlist")).toBe(false);
  });

  it("round-trips a mutable byline with its stable account identity", () => {
    const search = galleryFilterSearch("", {
      ...createDefaultGalleryFilters(),
      author: "Shared Name",
      ownerUserId: "owner-123",
    });
    expect(parseGalleryFilterQuery(search).filters).toEqual({
      ...createDefaultGalleryFilters(),
      author: "Shared Name",
      ownerUserId: "owner-123",
    });
    expect(
      parseStoredGalleryFilters(
        JSON.stringify({ author: "Shared Name", ownerUserId: "owner-123" }),
      ),
    ).toEqual({
      ...createDefaultGalleryFilters(),
      author: "Shared Name",
      ownerUserId: "owner-123",
    });
  });

  it("drops the query entirely once nothing is selected", () => {
    expect(
      galleryFilterSearch("?author=bob&tags=bias", {
        ...createDefaultGalleryFilters(),
      }),
    ).toBe("");
  });

  it("keeps a whitespace-only search out of the URL", () => {
    expect(
      galleryFilterSearch("", {
        ...createDefaultGalleryFilters(),
        search: "   ",
      }),
    ).toBe("");
  });

  it("opens a reload unsearched and on both netlist sides, keeping every other filter and view (#1675)", () => {
    const link =
      "?view=shelf&author=alice&owner=account-alice&tags=bias&q=mirror&netlist=1&ai=0&liked=1&attention=1&reason=global-vdd&parts=11-20&source=analoggenie";
    expect(resolveGalleryFilters(link, null, { reload: true })).toEqual({
      view: "shelf",
      tier: "auto",
      author: "alice",
      ownerUserId: "account-alice",
      tags: ["bias"],
      functions: [],
      implementations: [],
      attributes: [],
      search: "",
      netlistable: false,
      withoutNetlist: false,
      withoutReference: false,
      sim: false,
      ai: "human",
      subcomponents: null,
      liked: true,
      attention: true,
      attentionKind: "global-vdd",
      parts: ["11-20"],
      source: "analoggenie",
      hideDatasets: false,
    });
    // A reloaded search alone narrows nothing, so the reader's remembered
    // filters come back without it.
    const stored = JSON.stringify({ tags: ["bias"], search: "mirror" });
    expect(
      resolveGalleryFilters("?q=mirror", stored, { reload: true }),
    ).toEqual({ ...createDefaultGalleryFilters(), tags: ["bias"] });
  });

  it("bounds the search a link carries", () => {
    expect(
      // Symbols alone ask nothing (#3176).
      parseGalleryFilterQuery("?q=%25").filters.search,
    ).toBe("");
    expect(
      parseGalleryFilterQuery(`?q=${"s".repeat(400)}`).filters.search,
    ).toBe("s".repeat(200));
  });

  it("opens a fresh link's search as it was shared (#1675)", () => {
    const stored = JSON.stringify({ tags: ["bias"] });
    expect(resolveGalleryFilters("?q=mirror", stored)).toEqual({
      ...createDefaultGalleryFilters(),
      search: "mirror",
    });
    expect(
      resolveGalleryFilters("?q=mirror&liked=1", stored, { reload: false }),
    ).toEqual({
      ...createDefaultGalleryFilters(),
      search: "mirror",
      liked: true,
    });
  });

  it("never remembers the search, nor restores one an older store kept (#1675)", () => {
    const filters = {
      ...createDefaultGalleryFilters(),
      tags: ["bias"],
      search: "mirror",
    };
    const raw = storedGalleryFilters(filters);
    expect(JSON.parse(raw)).not.toHaveProperty("search");
    expect(parseStoredGalleryFilters(raw)).toEqual({
      ...filters,
      search: "",
    });
    expect(
      parseStoredGalleryFilters(JSON.stringify({ search: "mirror" }))?.search,
    ).toBe("");
    expect(resolveGalleryFilters("", JSON.stringify(filters)).search).toBe("");
  });

  it("knows a reload from its navigation entry, and anything else as none", () => {
    const timing = (type?: string) => ({
      getEntriesByType: (kind: string) =>
        kind === "navigation" && type ? [{ type }] : [],
    });
    expect(isPageReload(timing("reload"))).toBe(true);
    expect(isPageReload(timing("navigate"))).toBe(false);
    expect(isPageReload(timing("back_forward"))).toBe(false);
    expect(isPageReload(timing())).toBe(false);
    expect(isPageReload(undefined)).toBe(false);
    expect(
      isPageReload({
        getEntriesByType: () => {
          throw new Error("unsupported");
        },
      }),
    ).toBe(false);
  });

  it("restores the reader's last choice when the link asks for nothing", () => {
    const stored = JSON.stringify({
      view: "gallery",
      author: "alice",
      ownerUserId: "account-alice",
      tags: ["bias"],
      search: "mirror",
      netlistable: true,
      liked: false,
    });
    expect(resolveGalleryFilters("", stored)).toEqual({
      view: "gallery",
      tier: "auto",
      attention: false,
      attentionKind: null,
      author: "alice",
      ownerUserId: "account-alice",
      tags: ["bias"],
      functions: [],
      implementations: [],
      attributes: [],
      search: "",
      netlistable: false,
      withoutNetlist: false,
      withoutReference: false,
      sim: false,
      ai: null,
      subcomponents: null,
      liked: false,
      parts: [],
      source: null,
      hideDatasets: false,
    });
  });

  it("carries part-count sizes through a link and storage", () => {
    const filters = {
      ...createDefaultGalleryFilters(),
      parts: ["0-10", "21-30"],
    };
    const search = galleryFilterSearch("", filters);
    expect(new URLSearchParams(search).get("parts")).toBe("0-10,21-30");
    expect(parseGalleryFilterQuery(search)).toMatchObject({
      filters,
      narrowed: true,
    });
    expect(
      parseStoredGalleryFilters(JSON.stringify({ parts: ["31-", 7, "x"] })),
    ).toEqual({ ...createDefaultGalleryFilters(), parts: ["31-"] });
  });

  it("lets a narrowing link replace the stored preference outright", () => {
    const stored = JSON.stringify({ author: "alice", netlistable: true });
    expect(resolveGalleryFilters("?tags=opamp", stored)).toEqual({
      ...createDefaultGalleryFilters(),
      tags: ["opamp"],
    });
  });

  it("restores the narrowing but obeys the wall the link names", () => {
    const stored = JSON.stringify({ view: "gallery", author: "alice" });
    expect(resolveGalleryFilters("?view=shelf", stored)).toEqual({
      ...createDefaultGalleryFilters(),
      view: "shelf",
      author: "alice",
    });
  });

  it("ignores a store that is missing, damaged or the wrong shape", () => {
    expect(parseStoredGalleryFilters(null)).toBeNull();
    expect(parseStoredGalleryFilters("{")).toBeNull();
    expect(parseStoredGalleryFilters("[]")).toBeNull();
    expect(parseStoredGalleryFilters("7")).toBeNull();
  });

  it("bounds what a hand-edited store can restore", () => {
    const restored = parseStoredGalleryFilters(
      JSON.stringify({
        author: "a".repeat(400),
        tags: ["bias", "bias", "", 7, "opamp"],
        search: "s".repeat(400),
        netlistable: "yes",
      }),
    );
    expect(restored?.author).toHaveLength(200);
    // A stored search, however long, is not restored at all (#1675).
    expect(restored?.search).toBe("");
    expect(restored?.tags).toEqual(["bias", "opamp"]);
    // Only a real boolean turns a mark on.
    expect(restored?.netlistable).toBe(false);
  });

  it("separates the wall's own slice from the text search", () => {
    const search = { ...createDefaultGalleryFilters(), search: "mirror" };
    expect(galleryFiltersNarrowQuery(search)).toBe(false);
    const liked = { ...createDefaultGalleryFilters(), liked: true };
    expect(galleryFiltersNarrowQuery(liked)).toBe(true);
    const subOnly = {
      ...createDefaultGalleryFilters(),
      subcomponents: "only" as const,
    };
    expect(galleryFiltersNarrowQuery(subOnly)).toBe(true);
  });

  it("carries subcomponents=1 and subcomponents=0 through links and storage (#2658)", () => {
    const only = parseGalleryFilterQuery("?subcomponents=1");
    expect(only.filters.subcomponents).toBe("only");
    expect(only.narrowed).toBe(true);
    expect(galleryFilterSearch("", only.filters)).toBe("?subcomponents=1");
    expect(
      parseStoredGalleryFilters(storedGalleryFilters(only.filters))
        ?.subcomponents,
    ).toBe("only");

    const hidden = parseGalleryFilterQuery("?subcomponents=0");
    expect(hidden.filters.subcomponents).toBe("hide");
    expect(hidden.narrowed).toBe(true);
    expect(galleryFilterSearch("", hidden.filters)).toBe("?subcomponents=0");
    expect(
      parseStoredGalleryFilters(storedGalleryFilters(hidden.filters))
        ?.subcomponents,
    ).toBe("hide");

    expect(
      parseGalleryFilterQuery("?subcomponents=yes").filters.subcomponents,
    ).toBeNull();
  });
});

it("round-trips attention independently of tags and retires category links", () => {
  const filters = {
    ...createDefaultGalleryFilters(),
    attention: true,
    tags: ["cascode"],
  };
  expect(
    parseGalleryFilterQuery(galleryFilterSearch("", filters)).filters,
  ).toEqual(filters);
  expect(parseStoredGalleryFilters(JSON.stringify(filters))).toEqual(filters);
  expect(galleryFiltersNarrowQuery(filters)).toBe(true);
  expect(galleryFilterSearch("?category=amplifiers", filters)).not.toContain(
    "category",
  );
  expect(parseGalleryFilterQuery("?category=amplifiers").narrowed).toBe(false);
});

it("uses the same 200 characters for shared links and live Gallery matches", () => {
  const entry = { name: "OTA", author: "A" };
  for (const length of [199, 200, 201]) {
    const raw = "ota".padEnd(length - 1) + "z";
    const search = parseGalleryFilterQuery(
      "?" + new URLSearchParams({ q: raw }),
    ).filters.search;
    expect(galleryEntryMatchesQuery(entry, raw)).toBe(length === 201);
    expect(galleryEntryMatchesQuery(entry, search)).toBe(length === 201);
  }
});
