import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
  GalleryTagSidebar,
  stickySidebarMaxHeight,
} from "./gallery-tag-sidebar";

it("keeps every original tag and a removed tag from a saved filter reachable", () => {
  const markup = renderToStaticMarkup(
    createElement(GalleryTagSidebar, {
      tags: [
        { tag: "amplifier", count: 6 },
        { tag: "buffer", count: 3 },
        { tag: "adc", count: 2 },
        { tag: "new custom tag", count: 1 },
      ],
      groupCounts: { Amplifiers: 5, Buffers: 23 },
      selected: ["legacy tag", "bandgap"],
      onChange: () => {},
      search: "",
      onSearchChange: () => {},
      filterRows: null,
    }),
  );
  for (const tag of [
    "amplifier",
    "buffer",
    "adc",
    "new-custom-tag",
    "legacy-tag",
    "bandgap",
  ])
    expect(
      markup.split(`data-testid="gallery-tag-option-${tag}"`),
    ).toHaveLength(2);
  expect(markup).toContain("Amplifiers");
  expect(markup).toContain("Buffers");
  expect(markup).toContain(
    'Buffers</span><span class="gallery-sidebar-count" aria-hidden="true">23</span>',
  );
  expect(markup).toContain(
    'Amplifiers</span><span class="gallery-sidebar-count" aria-hidden="true">5</span>',
  );
  expect(markup).toContain(
    'role="checkbox" aria-label="Bias &amp; references" aria-checked="mixed"',
  );
  expect(markup).toContain(
    'role="checkbox" aria-label="Amplifiers" aria-checked="false"',
  );
  expect(markup).toContain(
    'aria-label="Collapse Bias &amp; references" aria-expanded="true"',
  );
  expect(markup).toContain("Conversion");
  expect(markup).toContain("Custom &amp; legacy");
  expect(markup).toContain("General Amplifier");
  expect(markup).toContain("ADC");
  expect(markup).not.toContain("Browse");
  expect(markup).not.toContain("Tagged circuits");
  expect(markup).toContain('data-testid="gallery-search"');
  expect(markup).not.toContain('data-testid="gallery-tag-search"');
});

it("leaves an origin out of the Tags list and says what is chosen only under the search (#2758)", () => {
  const markup = renderToStaticMarkup(
    createElement(GalleryTagSidebar, {
      tags: [
        { tag: "ota", count: 4 },
        { tag: "virtuoso-exported", count: 2 },
      ],
      selected: ["virtuoso-exported", "ota"],
      onChange: () => {},
      search: "",
      onSearchChange: () => {},
      chosenFilters: createElement("div", { "data-testid": "chosen" }),
      filterRows: null,
    }),
  );
  expect(markup).not.toContain("gallery-tag-option-virtuoso-exported");
  const search = markup.indexOf('data-testid="gallery-search"');
  const chosen = markup.indexOf('data-testid="chosen"');
  expect(search).toBeGreaterThan(-1);
  expect(chosen).toBeGreaterThan(search);
  expect(chosen).toBeLessThan(markup.indexOf("Search &amp; filters"));
  expect(markup).not.toContain("Clear");
  expect(markup).not.toContain(" selected");
});

it("holds the last tag counts while new ones load; only the first load shows none (#2160)", () => {
  const render = (tags: { tag: string; count: number }[]) =>
    renderToStaticMarkup(
      createElement(GalleryTagSidebar, {
        tags,
        groupCounts: tags.length ? { Amplifiers: 5 } : {},
        countsLoading: true,
        selected: [],
        onChange: () => {},
        search: "bandgap",
        onSearchChange: () => {},
        filterRows: null,
      }),
    );
  const held = render([{ tag: "amplifier", count: 5 }]);
  expect(held).toContain('class="gallery-tag-groups" aria-busy="true"');
  expect(held).toContain(
    'Amplifiers</span><span class="gallery-sidebar-count" aria-hidden="true">5</span>',
  );
  expect(render([])).toContain(
    'Amplifiers</span><span class="gallery-sidebar-count" aria-hidden="true">…</span>',
  );
});

it("fits the sticky sidebar height to the visible viewport before and after page scroll (#2654)", () => {
  // At scrollTop = 0, tabs and search sit above the track (trackTop = 168).
  expect(
    stickySidebarMaxHeight({
      shellTop: 0,
      shellClientHeight: 1057,
      stickyTopOffset: 48,
      trackTop: 168.4,
      trackBottom: 4200,
    }),
  ).toBe(888);
  // Once scrolled past tabs and search, the sidebar sticks at stickyTopOffset.
  expect(
    stickySidebarMaxHeight({
      shellTop: 0,
      shellClientHeight: 1057,
      stickyTopOffset: 48,
      trackTop: -200,
      trackBottom: 3800,
    }),
  ).toBe(1009);
  // Near the footnote or on a short wall, the track bottom caps the height.
  expect(
    stickySidebarMaxHeight({
      shellTop: 0,
      shellClientHeight: 900,
      stickyTopOffset: 48,
      trackTop: 168,
      trackBottom: 840,
    }),
  ).toBe(672);
  // Extreme compression keeps a usable minimum scroll height.
  expect(
    stickySidebarMaxHeight({
      shellTop: 0,
      shellClientHeight: 220,
      stickyTopOffset: 48,
      trackTop: 168,
      trackBottom: 200,
    }),
  ).toBe(120);
});
