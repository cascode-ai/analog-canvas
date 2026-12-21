import { describe, expect, it } from "vitest";
import { matchesGalleryConcepts } from "./review-concepts";
import {
  authorFromSearch,
  entryIdOf,
  feedbackCounts,
  flagsFor,
  hasReference,
  matchesMine,
  matchesReviewSearch,
  mineFromSearch,
  referencesOnlyFromSearch,
  reviewAuthors,
  scopeFromSearch,
  conceptsFromSearch,
  tagsFromSearch,
  type ReviewCard,
  type ShownReview,
} from "./review-queue";

const card = (id: string): ReviewCard => ({
  id,
  scope: "community",
  name: id,
  author: "a",
  previewRevision: "v",
  components: 3,
  reviews: 0,
  issues: 0,
  comments: 0,
  passes: 0,
  tags: [],
  likes: 0,
  likedByViewer: false,
  mine: null,
});

describe("review queue", () => {
  it("starts Community with every drawing and the datasets on their figures", () => {
    expect(referencesOnlyFromSearch("?scope=community")).toBe(false);
    expect(referencesOnlyFromSearch("?scope=community&refs=1")).toBe(true);
    expect(referencesOnlyFromSearch("?scope=analoggenie")).toBe(true);
    expect(referencesOnlyFromSearch("?scope=random&refs=0")).toBe(false);
    expect(referencesOnlyFromSearch("")).toBe(true);
    expect(authorFromSearch("?scope=community&author=Magic%20Li")).toBe(
      "Magic Li",
    );
    expect(authorFromSearch("?scope=community")).toBeNull();
  });

  it("finds one's own drawings others flagged or passed, or without a reference (#2129)", () => {
    const flagged = { ...card("a"), own: true, outcome: "flagged" as const };
    const passed = {
      ...card("b"),
      own: true,
      outcome: "passed" as const,
      reference: { revision: "r" },
    };
    const waiting = { ...card("c"), own: true };
    const others = { ...card("d"), outcome: "flagged" as const };
    const cards = [flagged, passed, waiting, others];
    const ids = (filter: Parameters<typeof matchesMine>[1]) =>
      cards.filter((each) => matchesMine(each, filter)).map((each) => each.id);
    expect(ids("all")).toEqual(["a", "b", "c"]);
    expect(ids("flagged")).toEqual(["a"]);
    expect(ids("passed")).toEqual(["b"]);
    expect(ids("no-reference")).toEqual(["a", "c"]);
    expect(mineFromSearch("?scope=community&mine=no-reference")).toBe(
      "no-reference",
    );
    expect(mineFromSearch("?mine=bogus")).toBeNull();
  });

  it("searches by name, author, id or link and lists authors by their drawings", () => {
    const mirror = {
      ...card("rmhkjz7h8z"),
      name: "Cascode mirror",
      author: "Lu Jie",
    };
    expect(matchesReviewSearch(mirror, "  MIRROR ")).toBe(true);
    expect(matchesReviewSearch(mirror, "lu jie")).toBe(true);
    expect(matchesReviewSearch(mirror, "rmhk")).toBe(true);
    expect(
      matchesReviewSearch(
        mirror,
        "https://analog-canvas.tokenzhang.com/g/rmhkjz7h8z",
      ),
    ).toBe(true);
    expect(matchesReviewSearch(mirror, "bandgap")).toBe(false);
    expect(matchesReviewSearch(mirror, "")).toBe(true);
    expect(
      reviewAuthors([
        { ...card("a"), author: "Rgeph" },
        { ...card("b"), author: "Magic Li" },
        { ...card("c"), author: "Rgeph" },
        { ...card("d"), author: "Lu Jie" },
        // A dataset's byline has its own row among the stores.
        { ...card("e"), scope: "analoggenie", author: "AnalogGenie (redrawn)" },
      ]),
    ).toEqual([
      { author: "Rgeph", count: 2 },
      { author: "Lu Jie", count: 1 },
      { author: "Magic Li", count: 1 },
    ]);
  });

  it("finds the drawing a pasted link or id names", () => {
    expect(entryIdOf("https://analog-canvas.tokenzhang.com/g/ct-016")).toBe(
      "ct-016",
    );
    expect(entryIdOf("/review?scope=amsnet&id=amsnet-12&refs=0")).toBe(
      "amsnet-12",
    );
    expect(entryIdOf("  rmhkjz7h8z ")).toBe("rmhkjz7h8z");
    expect(entryIdOf("not a link")).toBeNull();
  });

  it("tells a drawing with a reference from one without", () => {
    expect(
      [card("e"), { ...card("f"), reference: { revision: "r" } }]
        .filter(hasReference)
        .map((each) => each.id),
    ).toEqual(["f"]);
  });

  it("offers too simple and duplicate for community drawings only", () => {
    expect(flagsFor("analoggenie").map((flag) => flag.key)).not.toContain(
      "duplicate",
    );
    expect(flagsFor("community")).toHaveLength(10);
    expect(scopeFromSearch("?scope=community")).toBe("community");
    expect(scopeFromSearch("?scope=analoggenie")).toBe("analoggenie");
    expect(scopeFromSearch("?scope=amsnet")).toBe("amsnet");
    expect(scopeFromSearch("?scope=analogretriever")).toBe("analogretriever");
    expect(scopeFromSearch("?scope=image2net")).toBe("image2net");
    expect(scopeFromSearch("?scope=nope")).toBe("all");
    expect(scopeFromSearch("")).toBe("all");
  });

  it("narrows the list by the address's tags and concepts, as the Gallery does", () => {
    expect(tagsFromSearch("?scope=community&tags=Amplifier,%20LDO,")).toEqual([
      "amplifier",
      "ldo",
    ]);
    expect(tagsFromSearch("?scope=community")).toEqual([]);
    expect(
      conceptsFromSearch("?functions=dac,DAC&implementations=current-steering"),
    ).toEqual({
      functions: ["dac"],
      implementations: ["current-steering"],
      attributes: [],
    });
    const dac = {
      ...card("a"),
      tags: ["Custom Bench", "dac"],
      classification: {
        function: "dac",
        implementations: ["current-steering"],
      },
    };
    const chosen = (
      choice: Partial<Parameters<typeof matchesGalleryConcepts>[2]>,
    ) =>
      matchesGalleryConcepts(dac.classification, dac.tags, {
        functions: [],
        implementations: [],
        attributes: [],
        tags: [],
        ...choice,
      });
    expect(chosen({})).toBe(true);
    // Any of a kind; every kind together; custom tags exactly, in any case.
    expect(chosen({ functions: ["adc", "dac"] })).toBe(true);
    expect(
      chosen({
        functions: ["dac"],
        implementations: ["r-2r", "current-steering"],
      }),
    ).toBe(true);
    expect(chosen({ functions: ["dac"], implementations: ["r-2r"] })).toBe(
      false,
    );
    expect(chosen({ tags: ["custom bench"] })).toBe(true);
    expect(chosen({ functions: ["dac"], tags: ["serdes"] })).toBe(false);
  });

  it("counts a version's public open issues, comments and passes as a card does", () => {
    const item = (
      kind: ShownReview["kind"],
      more: Partial<ShownReview> = {},
    ): ShownReview => ({
      id: `${kind}-${Math.random()}`,
      entryId: "a",
      revision: "v2",
      current: true,
      kind,
      number: null,
      public: true,
      reviewer: "r",
      mine: false,
      flags: [],
      note: "",
      anchor: null,
      at: "2026-12-11T00:00:00.000Z",
      resolved: false,
      ...more,
    });
    expect(
      feedbackCounts(
        [
          item("issue"),
          item("issue", { resolved: true }),
          item("issue", { public: false }),
          item("issue", { revision: "v1" }),
          item("comment"),
          item("comment"),
          item("pass"),
          item("pass", { public: false }),
        ],
        "v2",
      ),
    ).toEqual({ issues: 1, comments: 2, passes: 1 });
  });
});
