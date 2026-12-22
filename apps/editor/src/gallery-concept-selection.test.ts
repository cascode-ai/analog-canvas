import { ANY_CUSTOM_TAG } from "./gallery-tag-label";
import { expect, it } from "vitest";
import {
  toggleGalleryFunction,
  type GalleryConceptSelection,
} from "./gallery-concept-selection";
import { matchesGalleryConcepts } from "./review-concepts";
import { galleryConceptTree } from "./gallery-concept-tree";
import { readGalleryConceptIds } from "./gallery-filters";

const NONE: GalleryConceptSelection = {
  functions: [],
  implementations: [],
  attributes: [],
  tags: [],
};

it("matches any concept of a kind, every kind and custom tags together (#2751)", () => {
  const dac = { function: "dac", implementations: ["current-steering"] };
  const select = (patch: Partial<GalleryConceptSelection>) => ({
    ...NONE,
    ...patch,
  });
  expect(matchesGalleryConcepts(dac, [], select({}))).toBe(true);
  expect(
    matchesGalleryConcepts(dac, [], select({ functions: ["adc", "dac"] })),
  ).toBe(true);
  expect(
    matchesGalleryConcepts(
      dac,
      [],
      select({ functions: ["dac"], implementations: ["r-2r"] }),
    ),
  ).toBe(false);
  expect(
    matchesGalleryConcepts(
      dac,
      [],
      select({
        functions: ["dac"],
        implementations: ["r-2r", "current-steering"],
      }),
    ),
  ).toBe(true);
  expect(
    matchesGalleryConcepts(dac, ["Lab 3"], select({ tags: ["lab 3"] })),
  ).toBe(true);
  // Any custom tag, by the caller's rule for one (#3176).
  const custom = select({ tags: [ANY_CUSTOM_TAG] });
  const isCustom = (tag: string) => tag === "lab 3";
  for (const [tags, kept] of [
    [["Lab 3"], true],
    [["dac"], false],
  ] as const)
    expect(matchesGalleryConcepts(dac, tags, custom, undefined, isCustom)).toBe(
      kept,
    );
  expect(
    matchesGalleryConcepts(dac, [], select({ attributes: ["single-ended"] })),
  ).toBe(false);
  // A kind's own counts leave that kind out.
  expect(
    matchesGalleryConcepts(
      dac,
      [],
      select({ functions: ["adc"] }),
      "functions",
    ),
  ).toBe(true);
  expect(
    matchesGalleryConcepts(undefined, [], select({ functions: ["dac"] })),
  ).toBe(false);
});

it("lets go only the implementations no chosen function still offers", () => {
  const tree = galleryConceptTree();
  const chosen = {
    ...NONE,
    functions: ["dac", "charge-pump"],
    implementations: ["r-2r", "current-steering"],
  };
  // Current steering also serves a charge pump, so it stays.
  expect(toggleGalleryFunction(chosen, "dac", tree)).toEqual({
    functions: ["charge-pump"],
    implementations: ["current-steering"],
  });
  expect(
    toggleGalleryFunction({ ...chosen, functions: ["dac"] }, "dac", tree),
  ).toEqual({ functions: [], implementations: [] });
  expect(toggleGalleryFunction(NONE, "adc", tree)).toEqual({
    functions: ["adc"],
  });
});

it("reads concept ids as a link spells them, once each, at most 64", () => {
  expect(
    readGalleryConceptIds([" DAC ", "dac", "r-2r", "-x", "a b", 7]),
  ).toEqual(["dac", "r-2r"]);
  expect(
    readGalleryConceptIds(Array.from({ length: 80 }, (_, i) => `c${i}`)),
  ).toHaveLength(64);
});

it("chooses a tag that names a concept as that concept, once", () => {
  const tree = galleryConceptTree();
  expect(
    tree.tagsAsConcepts({
      ...NONE,
      functions: ["ldo"],
      tags: ["LDO", "buffer", "Lab 3", "r-2r"],
    }),
  ).toEqual({
    functions: ["ldo", "buffer"],
    implementations: ["r-2r"],
    tags: ["Lab 3"],
  });
  expect(tree.tagsAsConcepts({ ...NONE, tags: ["Lab 3"] })).toBeNull();
});
