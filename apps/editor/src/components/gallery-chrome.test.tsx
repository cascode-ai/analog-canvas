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
  it("keeps the full counts as the link's name and tooltip beside the short counts", () => {
    const link = analyticsLink({ uv: 44_565, pv: 277_526 });
    const full = "44,565 visitors · 277,526 views";
    expect(link.getAttribute("aria-label")).toBe(full);
    expect(link.title).toBe(full);
    expect(link.querySelector(".analytics-words")!.textContent).toBe(full);
    expect(link.querySelector(".analytics-counts")!.textContent).toBe(
      "44.6K278K",
    );
    expect(link.querySelector(".analytics-mark")).not.toBeNull();
  });

  it("names the link Analytics while the counts are unknown", () => {
    const link = analyticsLink(null);
    expect(link.hasAttribute("aria-label")).toBe(false);
    expect(link.title).toBe("Open visitor analytics");
    expect(link.textContent).toBe("Analytics");
    expect(link.querySelector(".analytics-counts")).toBeNull();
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
