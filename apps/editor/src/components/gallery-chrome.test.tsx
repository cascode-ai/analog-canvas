// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { GalleryChrome } from "./gallery-chrome";

function analyticsLink(visitStats: { pv: number; uv: number } | null) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <GalleryChrome visitStats={visitStats} />,
  );
  return host.querySelector<HTMLAnchorElement>(".gallery-analytics-link")!;
}

describe("GalleryChrome visitor counts", () => {
  it("shows the counts, or Analytics while they are unknown", () => {
    const link = analyticsLink({ uv: 44_565, pv: 277_526 });
    expect(link.textContent).toBe("44,565 visitors · 277,526 views");
    expect(link.title).toBe(link.textContent);
    expect(analyticsLink(null).textContent).toBe("Analytics");
  });
});

describe("GalleryChrome product navigation", () => {
  it("links to Boards instead of the film from the Analog Canvas menu", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(<GalleryChrome visitStats={null} />);
    const menuLinks = [
      ...host.querySelectorAll<HTMLAnchorElement>(".product-menu a"),
    ];
    expect(
      menuLinks.some(
        (anchor) =>
          anchor.textContent === "Boards" &&
          anchor.getAttribute("href") === "/boards",
      ),
    ).toBe(true);
    expect(
      menuLinks.some((anchor) => anchor.getAttribute("href") === "/film"),
    ).toBe(false);
  });
});
