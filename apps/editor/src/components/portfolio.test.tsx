import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { GalleryFeedEntry } from "../gallery-client";
import PortfolioPage, { type Portfolio } from "./portfolio";
import { portfolioViewFromHash } from "./portfolio-route";

function profile(): Portfolio {
  const entry: GalleryFeedEntry & { canPin: boolean } = {
    id: "circuit-1",
    name: "Differential amplifier",
    author: "Magic Li",
    description: "A compact input stage.",
    createdAt: "2026-12-20T00:00:00.000Z",
    schemaVersion: 1,
    tags: ["Amplifier"],
    netlistable: true,
    likes: 4,
    views: 12,
    canPin: true,
  };
  return {
    displayName: "Magic Li",
    username: "magicli",
    bio: "Analog design notes",
    pins: [entry.id],
    mine: true,
    entries: [entry],
    counts: { circuits: 1, fixes: 0, reviews: 0, reuses: 0 },
  };
}

describe("portfolio navigation", () => {
  it("opens Overview by default and keeps legacy contribution links in one view", () => {
    expect(portfolioViewFromHash("")).toEqual({
      view: "overview",
      kind: "all",
    });
    expect(portfolioViewFromHash("#fixes")).toEqual({
      view: "contributions",
      kind: "fixes",
    });
    expect(portfolioViewFromHash("#reviews")).toEqual({
      view: "contributions",
      kind: "reviews",
    });
  });
});

describe("PortfolioPage contributions", () => {
  it("renders a single Circuit contribution type", () => {
    const markup = renderToStaticMarkup(
      createElement(PortfolioPage, {
        profile: profile(),
        visitStats: null,
        page: 0,
        go: () => undefined,
        view: "contributions",
        kind: "all",
        show: () => undefined,
        reload: () => undefined,
        embedded: true,
      }),
    );
    expect(markup).toContain("Contributions");
    expect(markup).toContain(">Circuit<");
    expect(markup).not.toContain("Fixes");
    expect(markup).not.toContain("Reviews");
    expect(markup).not.toContain("Reuses");
    expect(markup).toContain("Recent Circuit additions");
  });
});
