import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import v1TagsByGroup from "../../../fixtures/gallery-taxonomy/v1-tags.json";
import {
  canonicalGalleryTags,
  classifyGalleryEntry,
  expandGalleryQuery,
  GALLERY_CONCEPTS,
  GALLERY_GROUPS,
  GALLERY_TAXONOMY_VERSION,
  galleryConceptKeys,
  galleryTagGroupOf,
  galleryTaxonomyAliases,
  galleryTaxonomyView,
  type GalleryPlatformClassification,
  readGalleryPlatformClassification,
  requestedGalleryConcepts,
  resolveGalleryTag,
  suggestGalleryTags,
  writableGalleryPlatformClassification,
} from "./gallery-concepts";
import { galleryTagGroup } from "./gallery-taxonomy";
import aliasChunk from "./gallery-taxonomy-aliases.json";
import view from "./gallery-taxonomy-view.json";

/** The first-paint view's gzip ceiling: room for concepts, none for aliases. */
const VIEW_GZIP_BYTES = 3 * 1024;

const platform = (
  fields: Partial<GalleryPlatformClassification> = {},
): GalleryPlatformClassification => ({
  function: "adc",
  implementations: ["sar"],
  source: "agent",
  reviewed: false,
  by: "agent:model@1",
  at: "2026-12-20T00:00:00.000Z",
  taxonomyVersion: GALLERY_TAXONOMY_VERSION,
  receipt: "receipt-1",
  ...fields,
});

describe("the Gallery taxonomy data", () => {
  it("has an integer version and unique ids and canonical tags", () => {
    expect(Number.isSafeInteger(GALLERY_TAXONOMY_VERSION)).toBe(true);
    const ids = GALLERY_CONCEPTS.map((concept) => concept.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/u);
    const tags = GALLERY_CONCEPTS.map((concept) => concept.tag);
    expect(new Set(tags).size).toBe(tags.length);
  });

  it("resolves every name and alias to exactly one concept", () => {
    const owners = new Map<string, string[]>();
    for (const concept of GALLERY_CONCEPTS)
      for (const key of galleryConceptKeys(concept))
        owners.set(key, [...(owners.get(key) ?? []), concept.id]);
    const shared = [...owners].filter(([, ids]) => ids.length > 1);
    expect(shared).toEqual([]);
    for (const concept of GALLERY_CONCEPTS)
      for (const name of [
        concept.tag,
        concept.label,
        ...(concept.aliases ?? []),
      ])
        expect(resolveGalleryTag(name)?.id).toBe(concept.id);
  });

  it("keeps functions and attributes in one of the groups, attributes apart", () => {
    for (const concept of GALLERY_CONCEPTS) {
      expect(GALLERY_GROUPS).toContain(concept.group);
      expect(concept.group === "Design Attributes").toBe(
        concept.kind === "attribute",
      );
    }
  });

  it("names existing functions for every implementation, and implies one of them", () => {
    for (const concept of GALLERY_CONCEPTS) {
      if (concept.kind !== "implementation") {
        expect(concept.appliesTo).toBeUndefined();
        expect(concept.implies).toBeUndefined();
        continue;
      }
      expect(concept.appliesTo?.length).toBeGreaterThan(0);
      for (const id of concept.appliesTo ?? [])
        expect(GALLERY_CONCEPTS.find((each) => each.id === id)?.kind).toBe(
          "function",
        );
      if (concept.implies) expect(concept.appliesTo).toContain(concept.implies);
    }
  });

  it("loses no version 1 tag", () => {
    for (const tags of Object.values(v1TagsByGroup))
      for (const tag of tags)
        expect(resolveGalleryTag(tag), tag).not.toBeNull();
  });

  it("resolves the spellings that used to split one concept", () => {
    for (const spelling of [
      "op amp",
      "op-amp",
      "opamp",
      "OpAmp",
      "Op Amps",
      "运放",
      "operational amplifier",
    ])
      expect(resolveGalleryTag(spelling)?.id, spelling).toBe(
        "operational-amplifier",
      );
    expect(resolveGalleryTag("tia")?.id).toBe("transimpedance-amplifier");
    expect(resolveGalleryTag("b icmos")).toMatchObject({
      tag: "bicmos",
      label: "BiCMOS",
    });
    expect(resolveGalleryTag("my own tag")).toBeNull();
  });

  it("keeps the first-paint view and alias chunk generated from the same file", () => {
    expect(view).toEqual(galleryTaxonomyView());
    expect(aliasChunk).toEqual(galleryTaxonomyAliases());
  });

  it("keeps aliases out of the first-paint view, under its size ceiling", () => {
    const text = JSON.stringify(view);
    for (const concept of GALLERY_CONCEPTS)
      for (const alias of concept.aliases ?? [])
        expect(text.includes(JSON.stringify(alias)), alias).toBe(false);
    expect(gzipSync(text).length).toBeLessThanOrEqual(VIEW_GZIP_BYTES);
  });

  it("groups canonical names on first paint, and aliases with their chunk", () => {
    expect(galleryTagGroup("operational amplifier")).toBe("Amplifiers");
    expect(galleryTagGroup("op-amp")).toBe("Custom & legacy");
    const withAliases = (tag: string) => galleryTagGroup(tag, aliasChunk);
    for (const concept of GALLERY_CONCEPTS)
      for (const name of [
        concept.tag,
        concept.label,
        ...(concept.aliases ?? []),
      ])
        for (const spelling of [
          name,
          name.toUpperCase(),
          name.replaceAll(" ", "-"),
          name.replaceAll(" ", "_"),
        ])
          for (const groupOf of [withAliases, galleryTagGroupOf])
            expect(groupOf(spelling), spelling).toBe(concept.group);
    expect(galleryTagGroup("my own tag")).toBe("Custom & legacy");
    expect(galleryTagGroup("")).toBe("Custom & legacy");
  });
});

describe("an entry's effective classification", () => {
  it("takes the first function its tags name and keeps every implementation and attribute", () => {
    expect(
      classifyGalleryEntry([
        "My tag",
        "op-amp",
        "ota",
        "folded cascode",
        "current steering",
        "low-power",
      ]),
    ).toEqual({
      group: "Amplifiers",
      function: "operational-amplifier",
      // Kept even where it does not list the entry's function.
      implementations: ["folded-cascode", "current-steering"],
      attributes: ["low-power"],
      provenance: "tags",
    });
  });

  it("lets the first implying implementation supply a function only when no tag names one", () => {
    expect(classifyGalleryEntry(["switched capacitor", "sar"])).toMatchObject({
      group: "Conversion",
      function: "adc",
      implementations: ["switched-capacitor", "sar"],
      provenance: "tags",
    });
    expect(classifyGalleryEntry(["sar", "comparator"]).function).toBe(
      "comparator",
    );
    expect(classifyGalleryEntry(["switched capacitor"])).toMatchObject({
      group: null,
      function: null,
      implementations: ["switched-capacitor"],
    });
  });

  it("fills a gap from an unreviewed platform classification and never overrides tags with it", () => {
    expect(classifyGalleryEntry(["chopper"], platform())).toEqual({
      group: "Conversion",
      function: "adc",
      implementations: ["sar"],
      attributes: ["chopper"],
      provenance: "platform",
    });
    expect(
      classifyGalleryEntry(["comparator", "flash"], platform()),
    ).toMatchObject({
      function: "comparator",
      implementations: ["flash"],
      provenance: "tags",
    });
  });

  it("puts a reviewed platform classification first", () => {
    expect(
      classifyGalleryEntry(
        ["comparator", "flash", "cmos"],
        platform({ reviewed: true, source: "curator" }),
      ),
    ).toEqual({
      group: "Conversion",
      function: "adc",
      implementations: ["sar"],
      attributes: ["cmos"],
      provenance: "platform-reviewed",
    });
  });

  it("ignores platform ids the taxonomy does not hold as that kind", () => {
    expect(
      classifyGalleryEntry(["amplifier"], platform({ function: "retired" })),
    ).toMatchObject({ function: "amplifier", provenance: "tags" });
    expect(
      classifyGalleryEntry(
        [],
        platform({ implementations: ["sar", "adc", "gone"] }),
      ),
    ).toMatchObject({ function: "adc", implementations: ["sar"] });
    expect(classifyGalleryEntry([], platform({ function: "sar" }))).toEqual({
      group: null,
      function: null,
      implementations: [],
      attributes: [],
      provenance: "tags",
    });
  });
});

describe("platform classification records", () => {
  it("reads a stored or requested record and refuses a malformed one", () => {
    expect(
      readGalleryPlatformClassification(JSON.stringify(platform())),
    ).toEqual(platform());
    expect(
      readGalleryPlatformClassification({
        ...platform(),
        implementations: ["sar", "sar"],
      })?.implementations,
    ).toEqual(["sar"]);
    for (const bad of [
      null,
      "",
      "{",
      [],
      { ...platform(), function: "" },
      { ...platform(), source: "model" },
      { ...platform(), reviewed: "yes" },
      { ...platform(), taxonomyVersion: 1.5 },
      { ...platform(), implementations: Array(13).fill("sar") },
      { ...platform(), receipt: undefined },
    ])
      expect(readGalleryPlatformClassification(bad)).toBeNull();
  });

  it("writes only a public author: an Agent's model and prompt version, or the curator role", () => {
    for (const by of [
      "agent:claude-haiku-5-5@3",
      "agent:model@v2.1",
      "agent:model@2026-12-20",
    ])
      expect(
        writableGalleryPlatformClassification(platform({ by })),
      ).not.toBeNull();
    expect(
      writableGalleryPlatformClassification(
        platform({ source: "curator", reviewed: true, by: "curator" }),
      ),
    ).not.toBeNull();
    for (const fields of [
      { by: "agent:someone@example.com" },
      { by: "agent:zhang@163.com" },
      { by: "user-1234" },
      { by: "curator" },
      { source: "curator" as const, by: "someone@example.com" },
      { source: "curator" as const, by: "curator:user-1234" },
    ])
      expect(
        writableGalleryPlatformClassification(platform(fields)),
        JSON.stringify(fields),
      ).toBeNull();
  });
});

describe("tag writes and suggestions", () => {
  it("stores a concept's name as its canonical tag and anything else as typed, in any script", () => {
    expect(
      canonicalGalleryTags([
        "运放",
        "OPA",
        "自制 基准板",
        "  My   Tag! ",
        "op-amp",
        "!!!",
        7,
      ]),
    ).toEqual({
      tags: ["operational amplifier", "自制 基准板", "my tag"],
      resolutions: [
        {
          input: "运放",
          tag: "operational amplifier",
          resolution: "canonicalized",
        },
        { input: "OPA", resolution: "dropped", reason: "duplicate" },
        { input: "自制 基准板", tag: "自制 基准板", resolution: "custom" },
        { input: "  My   Tag! ", tag: "my tag", resolution: "custom" },
        { input: "op-amp", resolution: "dropped", reason: "duplicate" },
        { input: "!!!", resolution: "dropped", reason: "empty" },
      ],
    });
    const many = canonicalGalleryTags(
      Array.from({ length: 13 }, (_, index) => `tag ${index}`),
    );
    expect(many.tags).toHaveLength(12);
    expect(many.resolutions.at(-1)).toEqual({
      input: "tag 12",
      resolution: "dropped",
      reason: "limit",
    });
    expect(canonicalGalleryTags(undefined)).toEqual({
      tags: [],
      resolutions: [],
    });
  });

  it("suggests the concepts a circuit's name and description name, then the rest", () => {
    const suggested = suggestGalleryTags({
      text: "A folded cascode with a bandgap; 一个运放",
      tags: [],
      draft: "",
    });
    expect(suggested.slice(0, 3)).toEqual([
      "folded cascode",
      "bandgap",
      "operational amplifier",
    ]);
    expect(new Set(suggested).size).toBe(GALLERY_CONCEPTS.length);
  });

  it("ranks the chosen function's implementations first and leaves out what the entry names", () => {
    const suggested = suggestGalleryTags({
      text: "a bandgap",
      tags: ["opamp", "folded cascode"],
      draft: "",
    });
    expect(suggested).not.toContain("operational amplifier");
    expect(suggested).not.toContain("folded cascode");
    const serving = GALLERY_CONCEPTS.filter(
      (concept) =>
        concept.kind === "implementation" &&
        concept.appliesTo?.includes("operational-amplifier") &&
        concept.tag !== "folded cascode",
    ).map((concept) => concept.tag);
    expect(suggested.slice(0, serving.length)).toEqual(serving);
    expect(suggested[serving.length]).toBe("bandgap");
  });

  it("matches a draft through aliases, Chinese names and abbreviations included", () => {
    for (const draft of ["运放", "OPA", "op-a"])
      expect(suggestGalleryTags({ text: "", tags: [], draft })[0], draft).toBe(
        "operational amplifier",
      );
    expect(suggestGalleryTags({ text: "", tags: [], draft: "bgr" })).toEqual([
      "bandgap",
    ]);
  });
});

describe("concept requests and queries", () => {
  it("bounds a requested concept list and keeps unknown ids", () => {
    expect(
      requestedGalleryConcepts(" ADC,adc, ,not valid,retired-concept,sar"),
    ).toEqual(["adc", "retired-concept", "sar"]);
    expect(requestedGalleryConcepts(["dac", 7, "dac"])).toEqual(["dac"]);
    expect(
      requestedGalleryConcepts(
        Array.from({ length: 200 }, (_, index) => `concept-${index}`),
      ),
    ).toHaveLength(64);
    expect(requestedGalleryConcepts(undefined)).toEqual([]);
  });

  it("expands a query through names and aliases, longest first", () => {
    for (const query of [
      "op amp",
      "OP-AMP",
      "opamp",
      "运放",
      "Operational Amplifier",
    ])
      expect(expandGalleryQuery(query), query).toEqual([
        "operational-amplifier",
      ]);
    expect(expandGalleryQuery("low power folded cascode op amp")).toEqual([
      "low-power",
      "folded-cascode",
      "operational-amplifier",
    ]);
    expect(expandGalleryQuery("nothing here")).toEqual([]);
    // Ordinary words name a concept only as the whole query.
    expect(expandGalleryQuery("low power and fast op point")).toEqual([
      "low-power",
    ]);
    expect(expandGalleryQuery("AND")).toEqual(["and"]);
    expect(expandGalleryQuery("op")).toEqual(["operational-amplifier"]);
  });
});
