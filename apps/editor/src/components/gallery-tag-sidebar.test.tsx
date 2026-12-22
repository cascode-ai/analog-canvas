// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { createDefaultGalleryFilters } from "../gallery-filters";
import { ANY_CUSTOM_TAG } from "../gallery-tag-label";
import { chosenGalleryFilters } from "./gallery-sidebar-filters";
import type { GalleryConceptSelection } from "../gallery-concept-selection";
import { galleryConceptTree } from "../gallery-concept-tree";
import {
  GalleryConceptTreePlaceholder,
  type GalleryConceptCounts,
} from "./gallery-concept-tree";
import GalleryConceptTreeView from "./gallery-concept-tree-view";
import {
  GalleryTagSidebar,
  stickySidebarMaxHeight,
} from "./gallery-tag-sidebar";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NONE: GalleryConceptSelection = {
  functions: [],
  implementations: [],
  attributes: [],
  tags: [],
};
const COUNTS: GalleryConceptCounts = {
  functions: { dac: 4, adc: 2 },
  implementations: { "r-2r": 1, "current-steering": 3 },
  attributes: { "single-ended": 2 },
  attributed: 2,
  tags: [
    { tag: "dac", count: 4 },
    { tag: "op amp", count: 3 },
    { tag: "new custom tag", count: 1 },
    { tag: "virtuoso-exported", count: 2 },
  ],
};
const render = (
  selection: Partial<GalleryConceptSelection>,
  counts: GalleryConceptCounts = COUNTS,
  countsLoading = false,
) =>
  renderToStaticMarkup(
    createElement(GalleryConceptTreeView, {
      counts,
      countsLoading,
      selection: { ...NONE, ...selection },
      onChange: () => {},
      tree: galleryConceptTree(),
    }),
  );

it("chooses every custom tag as one filter, with one chip (#3176)", () => {
  const picked: Partial<GalleryConceptSelection>[] = [];
  const host = document.createElement("div");
  const root = createRoot(host);
  const show = (tags: string[]) =>
    act(() =>
      root.render(
        createElement(GalleryConceptTreeView, {
          counts: COUNTS,
          selection: { ...NONE, tags },
          onChange: (patch) => picked.push(patch),
          tree: galleryConceptTree(),
        }),
      ),
    );
  const press = (selector: string) =>
    act(() => host.querySelector<HTMLElement>(selector)!.click());
  const group = '[role="checkbox"][aria-label="Custom & legacy"]';
  show(["virtuoso-exported"]);
  press(group);
  expect(picked.pop()).toEqual({
    tags: ["virtuoso-exported", ANY_CUSTOM_TAG],
  });

  show(["virtuoso-exported", ANY_CUSTOM_TAG]);
  expect(host.querySelector(group)?.getAttribute("aria-checked")).toBe("true");
  press(group);
  expect(picked.pop()).toEqual({ tags: ["virtuoso-exported"] });
  // One of its tags narrows the group to itself.
  press('[data-testid="gallery-tag-option-new-custom-tag"]');
  expect(picked.pop()).toEqual({
    tags: ["virtuoso-exported", "new custom tag"],
  });
  act(() => root.unmount());

  expect(
    chosenGalleryFilters({
      ...createDefaultGalleryFilters(),
      tags: [ANY_CUSTOM_TAG],
    }).map(({ label, remove }) => [label, remove]),
  ).toEqual([["Custom & legacy", { tags: [] }]]);
});

it("lists groups with their functions' counts, the attributes, and only tags that name no concept as custom (#2751)", () => {
  const markup = render({ tags: ["legacy tag"] });
  expect(markup).toContain(
    'Conversion</span><span class="gallery-sidebar-count" aria-hidden="true">6</span>',
  );
  expect(markup).toContain(
    'Design Attributes</span><span class="gallery-sidebar-count" aria-hidden="true">2</span>',
  );
  expect(markup).toContain(
    'role="checkbox" aria-label="Conversion" aria-checked="false"',
  );
  expect(markup).toContain("Custom &amp; legacy");
  for (const tag of ["new-custom-tag", "legacy-tag"])
    expect(
      markup.split(`data-testid="gallery-tag-option-${tag}"`),
    ).toHaveLength(2);
  // A tag any concept names is that concept's; an origin is the Source row's.
  for (const tag of ["dac", "op-amp", "virtuoso-exported"])
    expect(markup).not.toContain(`data-testid="gallery-tag-option-${tag}"`);
  // Nothing chosen: groups stay closed, no implementation is offered.
  expect(markup).not.toContain('data-testid="gallery-concept-dac"');
  expect(markup).not.toContain("gallery-implementations-");
});

it("opens a chosen function's implementations in place, beneath it (#2751)", () => {
  const markup = render({ functions: ["dac"], implementations: ["r-2r"] });
  expect(markup).toContain(
    'role="checkbox" aria-label="Conversion" aria-checked="mixed"',
  );
  const fn = markup.indexOf('data-testid="gallery-concept-dac"');
  const list = markup.indexOf('data-testid="gallery-implementations-dac"');
  expect(fn).toBeGreaterThan(-1);
  expect(list).toBeGreaterThan(fn);
  expect(markup).toContain('role="group" aria-label="DAC implementations"');
  expect(markup).toMatch(
    /data-testid="gallery-concept-r-2r" aria-pressed="true"[^]*?R-2R[^]*?>1</u,
  );
  expect(markup).toMatch(
    /data-testid="gallery-concept-current-steering" aria-pressed="false"[^]*?>3</u,
  );
  expect(markup).toContain("gallery-sidebar-implementation");
  // Another function in the group stays closed.
  expect(markup).not.toContain('data-testid="gallery-implementations-adc"');
});

it("holds the groups' names while the tree or the first counts load", () => {
  const waiting = renderToStaticMarkup(
    createElement(GalleryConceptTreePlaceholder),
  );
  expect(waiting).toContain('class="gallery-tag-groups" aria-busy="true"');
  expect(waiting).toContain(
    'Conversion</span><span class="gallery-sidebar-count" aria-hidden="true">…</span>',
  );
  const first = render({}, { ...COUNTS, tags: [] }, true);
  expect(first).toContain(
    'Conversion</span><span class="gallery-sidebar-count" aria-hidden="true">…</span>',
  );
  // Later loads keep the last counts (#2160).
  const held = render({}, COUNTS, true);
  expect(held).toContain('class="gallery-tag-groups" aria-busy="true"');
  expect(held).toContain(
    'Conversion</span><span class="gallery-sidebar-count" aria-hidden="true">6</span>',
  );
});

it("puts what is chosen only under the search, above the filters and the tree (#2758)", () => {
  const markup = renderToStaticMarkup(
    createElement(GalleryTagSidebar, {
      tags: createElement("div", { "data-testid": "tree" }),
      search: "",
      onSearchChange: () => {},
      chosenFilters: createElement("div", { "data-testid": "chosen" }),
      filterRows: null,
    }),
  );
  const search = markup.indexOf('data-testid="gallery-search"');
  const chosen = markup.indexOf('data-testid="chosen"');
  expect(search).toBeGreaterThan(-1);
  expect(chosen).toBeGreaterThan(search);
  expect(chosen).toBeLessThan(markup.indexOf("Search &amp; filters"));
  expect(markup.indexOf('data-testid="tree"')).toBeGreaterThan(chosen);
  expect(markup).not.toContain('data-testid="gallery-tag-search"');
  expect(markup).not.toContain("Browse");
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
