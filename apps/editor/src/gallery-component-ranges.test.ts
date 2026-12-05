import { describe, expect, it } from "vitest";

import {
  currentGalleryComponentRanges,
  GALLERY_COMPONENT_RANGES,
} from "./gallery-component-ranges";

describe("the Gallery's sizes", () => {
  it("are four, labelled as the sidebar shows them", () => {
    expect(GALLERY_COMPONENT_RANGES.map(({ label }) => label)).toEqual([
      "≤ 10",
      "11–20",
      "21–30",
      "31+",
    ]);
  });

  it("read a size an older link named as the size that now holds it", () => {
    expect(currentGalleryComponentRanges(["0-10", "21-30"])).toEqual([
      "0-10",
      "21-30",
    ]);
    // 31–40 and 41+ merged into 31+: an old link keeps a pressed chip.
    expect(currentGalleryComponentRanges(["31-40", "41-", "11-20"])).toEqual([
      "31-",
      "11-20",
    ]);
    expect(currentGalleryComponentRanges(["huge", ""])).toEqual([]);
  });
});
