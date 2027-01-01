// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GalleryFeedEntry } from "../gallery-client";
import PortfolioPage, { type Portfolio } from "./portfolio";
import PortfolioRoute, { portfolioViewFromHash } from "./portfolio-route";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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
  it("counts netlists and views only over all of a profile's circuits (#3177)", () => {
    const one = profile();
    const many = { ...one, counts: { ...one.counts!, circuits: 746 } };
    const markup = renderToStaticMarkup(
      createElement(PortfolioPage, {
        profile: many,
        visitStats: null,
        page: 0,
        loadedPage: 0,
        go: () => undefined,
        view: "contributions",
        kind: "all",
        show: () => undefined,
        reload: () => undefined,
        embedded: false,
      }),
    );
    expect(markup).toContain(">746<");
    expect(markup).not.toContain(">Views<");
    // Each named month stands in its own bar's column of the chart.
    expect(markup.match(/grid-column:\d+/gu)).toEqual(
      [1, 4, 7, 10, 12].map((column) => `grid-column:${column}`),
    );
  });

  it("renders a single Circuit contribution type", () => {
    const markup = renderToStaticMarkup(
      createElement(PortfolioPage, {
        profile: profile(),
        visitStats: null,
        page: 0,
        loadedPage: 0,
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
    expect(markup).toContain(">Views<");
    expect(markup).toContain("Recent Circuit additions");
  });
});

describe("a profile longer than one page", () => {
  let host: HTMLDivElement;
  let root: Root;
  // Forty circuits, newest first; the pinned one is the oldest.
  const works = Array.from({ length: 40 }, (_, index) => ({
    id: `c-${index}`,
    name: `Circuit ${index}`,
    author: "Magic Li",
    description: "",
    createdAt: new Date(2026, 11, 20 - index, 12).toISOString(),
    schemaVersion: 1,
    classification: { group: index < 35 ? "Amplifiers" : "Oscillators" },
    canPin: true,
  }));
  let pins: string[];

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 21) });
    pins = ["c-39"];
    // The Worker lists the pins first, then the rest, thirty a page.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(input, location.origin);
        if (url.pathname !== "/api/gallery/portfolio/magicli")
          return Response.json({ cards: [] });
        const offset = Number(url.searchParams.get("offset"));
        const ordered = [
          ...works.filter(({ id }) => pins.includes(id)),
          ...works.filter(({ id }) => !pins.includes(id)),
        ];
        return Response.json({
          username: "magicli",
          displayName: "Magic Li",
          mine: true,
          insights: true,
          pins,
          entries: ordered.slice(offset, offset + 30),
          counts: { circuits: works.length, reuses: 0, fixes: 0, reviews: 0 },
        });
      }),
    );
    history.replaceState(null, "", "/@magicli");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root.render(
        createElement(PortfolioRoute, { username: "magicli", embedded: true }),
      ),
    );
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // React shows what an act queued only once it ends: one act a look.
  const until = (check: () => void) =>
    vi.waitFor(async () => {
      await act(async () => {});
      check();
    });
  const press = (label: string) =>
    act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent!.trim().startsWith(label))!
        .click(),
    );
  const names = () =>
    [...host.querySelectorAll(".portfolio-circuit-title")].map(
      (title) => title.textContent,
    );
  const groupSelect = () =>
    host.querySelector<HTMLSelectElement>(
      'select[aria-label="Filter by group"]',
    )!;
  const chooseGroup = (group: string) =>
    act(async () => {
      groupSelect().value = group;
      groupSelect().dispatchEvent(new Event("change", { bubbles: true }));
    });

  it("filters the page it is on by group, and drops a group the next page lacks", async () => {
    await until(() => expect(names()).toHaveLength(30));
    await press("Next");
    await until(() => expect(names()).toContain("Circuit 38"));
    await chooseGroup("Oscillators");
    expect(names()).toEqual([
      "Circuit 35",
      "Circuit 36",
      "Circuit 37",
      "Circuit 38",
    ]);
    pins = [];
    await press("Previous");
    await until(() => expect(names()).toContain("Circuit 0"));
    expect(groupSelect().value).toBe("all");
    expect(names()).toHaveLength(30);
  });

  it("describes the whole profile on Overview after paging, with its newest circuit's date", async () => {
    await act(async () =>
      root.render(
        createElement(PortfolioRoute, { username: "magicli", embedded: false }),
      ),
    );
    const latest = () =>
      [...host.querySelectorAll(".portfolio-snapshot-row")].find((row) =>
        row.textContent!.startsWith("Latest published"),
      )?.textContent;
    await until(() => expect(latest()).toBe("Latest publishedDec 20"));
    await press("Circuits");
    await press("Next");
    await until(() => expect(names()).toContain("Circuit 38"));
    await press("Overview");
    expect(host.textContent).not.toContain("No pinned circuits yet");
    await until(() => expect(names()).toEqual(["Circuit 39"]));
    expect(host.querySelector(".portfolio-recent-title")!.textContent).toBe(
      "Circuit 0",
    );
    expect(latest()).toBe("Latest publishedDec 20");
  });

  it.each([true, false])(
    "offers pins to the profile's owner alone (%s)",
    (mine) => {
      const markup = renderToStaticMarkup(
        createElement(PortfolioPage, {
          profile: { ...profile(), pins: [], mine },
          visitStats: null,
          page: 0,
          loadedPage: 0,
          go: () => undefined,
          view: "overview",
          show: () => undefined,
          reload: () => undefined,
          embedded: false,
        }),
      );
      expect(markup).toContain("No pinned circuits");
      expect(markup.includes("Customize pins")).toBe(mine);
      expect(markup.includes("Pin up to six circuits")).toBe(mine);
    },
  );

  it("leaves the newest date out when the loaded circuits cannot tell it", () => {
    const pinned = profile();
    const markup = (counts: number) =>
      renderToStaticMarkup(
        createElement(PortfolioPage, {
          profile: {
            ...pinned,
            counts: { circuits: counts, fixes: 0, reviews: 0, reuses: 0 },
          },
          visitStats: null,
          page: 0,
          loadedPage: 0,
          go: () => undefined,
          view: "overview",
          show: () => undefined,
          reload: () => undefined,
          embedded: false,
        }),
      );
    expect(markup(1)).toContain("Latest published");
    expect(markup(2)).not.toContain("Latest published");
  });
});
