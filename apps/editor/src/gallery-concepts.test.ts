import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import v1TagsByGroup from "../../../fixtures/gallery-taxonomy/v1-tags.json";
import {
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
