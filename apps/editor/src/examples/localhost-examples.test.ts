import { describe, expect, it } from "vitest";

import { localhostExamplesEnabled } from "../gallery-client";
import {
  createLibraryExampleProject,
  libraryExampleOpens,
} from "./library-examples";

describe("bundled example host boundary", () => {
  it("uses Gallery only for an explicitly enabled local replica", () => {
    expect(localhostExamplesEnabled("localhost", true)).toBe(false);
    expect(localhostExamplesEnabled("localhost", false)).toBe(true);
  });
  it.each(["localhost", "127.0.0.1", "[::1]"])("allows %s", (hostname) => {
    expect(localhostExamplesEnabled(hostname)).toBe(true);
  });

  it.each(["analog-canvas.tokenzhang.com", "example.localhost", ""])(
    "does not offer bundled examples on %s",
    (hostname) => {
      expect(localhostExamplesEnabled(hostname)).toBe(false);
    },
  );

  it("opens a simulation example by its address on a hosted site", () => {
    const opens = (id: string) =>
      libraryExampleOpens(createLibraryExampleProject(id)!, false);
    expect(opens("five-transistor-ota-sky130")).toBe(true);
    expect(opens("two-stage-op-amp")).toBe(false);
  });
});
