import { expect, it } from "vitest";
import {
  galleryHiddenReadingsInput,
  galleryHiddenReadingsOf,
  sameGalleryHiddenReadings,
  storedGalleryHiddenReadings,
  withoutHiddenReadings,
} from "./gallery-hidden-readings";

const author = {
  cardSummaryReady: true as const,
  card: {
    source: "author" as const,
    metrics: ["Sample rate 10 MHz", "Resolution 2 nd-order"],
    conditions: ["SKY130"],
  },
  cardReadings: [
    { label: "Sample rate", value: "10 MHz" },
    { label: "Resolution", value: "2 nd-order", conditions: ["2nd-order"] },
  ],
};

it("takes all or distinct names, and refuses anything else", () => {
  expect(galleryHiddenReadingsInput("all")).toBe("all");
  expect(galleryHiddenReadingsInput([" Resolution ", "resolution"])).toEqual([
    "Resolution",
  ]);
  expect(galleryHiddenReadingsInput([])).toEqual([]);
  for (const refused of ["some", true, [1], [""], ["x".repeat(81)], null])
    expect(galleryHiddenReadingsInput(refused)).toBeNull();
  expect(
    galleryHiddenReadingsInput(
      Array(13)
        .fill(0)
        .map((_, i) => `r${i}`),
    ),
  ).toBeNull();
});

it("stores nothing for none and reads back what it stored", () => {
  expect(storedGalleryHiddenReadings([])).toBeNull();
  expect(galleryHiddenReadingsOf(storedGalleryHiddenReadings("all"))).toBe(
    "all",
  );
  expect(
    galleryHiddenReadingsOf(storedGalleryHiddenReadings(["Resolution"])),
  ).toEqual(["Resolution"]);
  expect(galleryHiddenReadingsOf("not json")).toBeUndefined();
  expect(sameGalleryHiddenReadings(["A", "b"], ["B", "a"])).toBe(true);
  expect(sameGalleryHiddenReadings(undefined, [])).toBe(true);
  expect(sameGalleryHiddenReadings("all", ["A"])).toBe(false);
});

it("leaves a hidden reading and its own conditions off the card", () => {
  expect(withoutHiddenReadings(author, ["resolution"])).toEqual({
    cardSummaryReady: true,
    card: {
      source: "author",
      metrics: ["Sample rate 10 MHz"],
      conditions: ["SKY130"],
    },
    cardReadings: [{ label: "Sample rate", value: "10 MHz" }],
  });
  expect(withoutHiddenReadings(author, ["Offset"])).toBe(author);
  expect(withoutHiddenReadings(author, undefined)).toBe(author);
});

it("takes the card away when every reading is hidden, keeping a stated feature", () => {
  expect(withoutHiddenReadings(author, "all")).toEqual({
    cardSummaryReady: true,
  });
  expect(withoutHiddenReadings(author, ["Sample rate", "Resolution"])).toEqual({
    cardSummaryReady: true,
  });
  const featured = {
    ...author,
    card: { ...author.card, feature: "Ring-oscillator quantizer" },
  };
  expect(
    withoutHiddenReadings(featured, ["Sample rate", "Resolution"]).card,
  ).toEqual({
    source: "author",
    metrics: [],
    conditions: [],
    feature: "Ring-oscillator quantizer",
  });
});

it("matches an older card without readings by the start of its line", () => {
  const legacy = { card: { ...author.card } };
  expect(withoutHiddenReadings(legacy, ["Resolution"]).card?.metrics).toEqual([
    "Sample rate 10 MHz",
  ]);
});
