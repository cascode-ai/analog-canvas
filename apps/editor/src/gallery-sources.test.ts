import { describe, expect, it } from "vitest";

import { galleryCardTitle } from "./gallery-sources";

describe("a wall card's title and byline (#2758)", () => {
  it("moves a dataset circuit's number from its title to its byline", () => {
    expect(
      galleryCardTitle({
        id: "i2n-746",
        name: "Image2Net #746 · Folded cascode",
        author: "Image2Net (redrawn)",
      }),
    ).toEqual({ title: "Folded cascode", byline: "Image2Net #746 (redrawn)" });
  });

  it("keeps a name that is only the number, and every community title", () => {
    expect(
      galleryCardTitle({
        id: "ag-1070",
        name: "AnalogGenie #1070",
        author: "AnalogGenie (redrawn)",
      }),
    ).toEqual({ title: "AnalogGenie #1070", byline: "AnalogGenie (redrawn)" });
    expect(
      galleryCardTitle({
        id: "k3x9",
        name: "Image2Net #746 · Folded cascode",
        author: "Ada",
      }),
    ).toEqual({ title: "Image2Net #746 · Folded cascode", byline: "Ada" });
  });
});
