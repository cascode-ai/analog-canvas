import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  createDefaultGalleryFilters,
  type GalleryFilterState,
} from "../gallery-filters";
import {
  chosenGalleryFilters,
  GalleryChosenFilterChips,
  GalleryChosenFilters,
  GalleryFilterRows,
} from "./gallery-sidebar-filters";
import { galleryConceptTree } from "../gallery-concept-tree";

const filtersWith = (
  patch: Partial<GalleryFilterState>,
): GalleryFilterState => ({ ...createDefaultGalleryFilters(), ...patch });

/** The chip or button a test id names, pressed as a reader would. */
function press(node: ReactNode, testId: string): boolean {
  if (Array.isArray(node))
    return node.some((child: ReactNode) => press(child, testId));
  if (
    !isValidElement<{
      children?: ReactNode;
      testId?: string;
      onPress?: () => void;
      onClick?: () => void;
    }>(node)
  )
    return false;
  const props = node.props as Record<string, unknown> & typeof node.props;
  if (props.testId === testId || props["data-testid"] === testId) {
    (props.onPress ?? props.onClick)!();
    return true;
  }
  return press(props.children, testId);
}

describe("the chosen filters (#2758)", () => {
  it("name each choice once, in the sidebar's order, and remove it alone", () => {
    const chosen = chosenGalleryFilters(
      filtersWith({
        ai: "human",
        tags: ["ota", "virtuoso-exported"],
        subcomponents: "hide",
        withoutNetlist: true,
        parts: ["0-10", "31-"],
        liked: true,
        attention: true,
        attentionKind: "global-vdd",
        sim: true,
        withoutReference: true,
        search: "bandgap",
      }),
    );
    expect(chosen.map(({ label }) => label)).toEqual([
      "Human",
      "From Virtuoso",
      "Top level",
      "≤ 10 components",
      "31+ components",
      "Simulation passed",
      "Without netlist",
      "Without reference",
      "Liked",
      "Needs attention",
      "Reason: Global VDD",
      "OTA",
    ]);
    const removing = (key: string) =>
      chosen.find((filter) => filter.key === key)?.remove;
    expect(removing("tag-ota")).toEqual({ tags: ["virtuoso-exported"] });
    expect(removing("parts-0-10")).toEqual({ parts: ["31-"] });
    expect(removing("attention")).toEqual({
      attention: false,
      attentionKind: null,
    });
    expect(removing("reason")).toEqual({ attentionKind: null });
  });

  it("name concepts by the tree, and letting a function go lets its own implementations go (#2751)", () => {
    const filters = filtersWith({
      functions: ["dac", "charge-pump"],
      implementations: ["r-2r", "current-steering"],
      attributes: ["single-ended"],
      tags: ["lab 3"],
    });
    const chosen = chosenGalleryFilters(filters, galleryConceptTree());
    expect(chosen.map(({ key, label }) => [key, label])).toEqual([
      ["functions-dac", "DAC"],
      ["functions-charge-pump", "Charge Pump"],
      ["implementations-r-2r", "R-2R"],
      ["implementations-current-steering", "Current Steering"],
      ["attributes-single-ended", "Single Ended"],
      ["tag-lab 3", "Lab 3"],
    ]);
    // Current steering also serves the charge pump, so it stays.
    expect(chosen[0]!.remove).toEqual({
      functions: ["charge-pump"],
      implementations: ["current-steering"],
    });
    // Before the tree loads, an id reads as words.
    expect(chosenGalleryFilters(filters)[0]!.label).toBe("DAC");
  });

  it("leave the search, the author and the wall out", () => {
    expect(
      chosenGalleryFilters(
        filtersWith({ search: "ota", author: "Ada", source: "image2net" }),
      ),
    ).toEqual([]);
  });

  it("show under the search only once one is chosen; Clear all keeps the search", () => {
    expect(
      renderToStaticMarkup(
        createElement(GalleryChosenFilters, {
          filters: filtersWith({ search: "ota" }),
          updateFilters: () => {},
        }),
      ),
    ).toBe("");
    const filters = filtersWith({
      ai: "ai",
      netlistable: true,
      tags: ["ota"],
      search: "ota",
      author: "Ada",
    });
    const patches: Partial<GalleryFilterState>[] = [];
    const shown = GalleryChosenFilterChips({
      filters,
      updateFilters: (patch) => patches.push(patch),
      tree: null,
    });
    expect(renderToStaticMarkup(shown)).toContain(
      'aria-label="Remove With netlist"',
    );
    expect(press(shown, "gallery-chosen-netlist")).toBe(true);
    expect(press(shown, "gallery-filters-clear")).toBe(true);
    expect(patches[0]).toEqual({ netlistable: false });
    const cleared = { ...filters, ...patches[1] };
    expect(chosenGalleryFilters(cleared)).toEqual([]);
    expect(cleared).toMatchObject({ search: "ota", author: "Ada" });
  });
});

describe("GalleryFilterRows", () => {
  const props = (
    overrides: Partial<Parameters<typeof GalleryFilterRows>[0]> = {},
  ): Parameters<typeof GalleryFilterRows>[0] => ({
    filters: createDefaultGalleryFilters(),
    showDatasets: true,
    showSubcomponents: true,
    origins: [{ tag: "virtuoso-exported", mark: "Virtuoso" }],
    showSim: true,
    showWithoutReference: true,
    signedIn: true,
    attentionKindCounts: {},
    updateFilters: () => {},
    ...overrides,
  });
  const render = (overrides: Parameters<typeof props>[0] = {}) =>
    renderToStaticMarkup(createElement(GalleryFilterRows, props(overrides)));
  const rowsOf = (markup: string) =>
    [...markup.matchAll(/<span id="[^"]*">([^<]*)<\/span>/gu)].map(
      ([, label]) => label,
    );

  it("offers every filter as one row of chips, without counts or icons", () => {
    const markup = render();
    expect(rowsOf(markup)).toEqual([
      "Source",
      "Level",
      "Size",
      "With",
      "Without",
      "You",
    ]);
    expect(
      [...markup.matchAll(/data-testid="gallery-filter-([a-z0-9-]+)"/gu)].map(
        ([, key]) => key,
      ),
    ).toEqual([
      "ai",
      "human",
      "datasets",
      "origin-virtuoso-exported",
      "hide-subcomponents",
      "subcomponents",
      "parts-0-10",
      "parts-11-20",
      "parts-21-30",
      "parts-31-",
      "netlistable",
      "sim",
      "without-netlist",
      "without-reference",
      "liked",
      "attention",
    ]);
    expect(markup).toContain(">Virtuoso</span></button>");
    expect(markup).not.toContain("<svg");
    expect(markup).not.toContain("gallery-sidebar-count");
    // Datasets and subcomponents show only while the wall holds them.
    expect(render({ showDatasets: false })).not.toContain(
      "gallery-filter-datasets",
    );
    expect(render({ showSubcomponents: false })).not.toContain(">Level<");
  });

  it("offers what an account or a permission allows, and a reason only under Needs attention", () => {
    expect(render({ showSim: false })).not.toContain("gallery-filter-sim");
    expect(render({ showWithoutReference: false })).not.toContain(
      "gallery-filter-without-reference",
    );
    // Signed out there is no You row, unless a link chose one of its filters.
    expect(rowsOf(render({ signedIn: false }))).not.toContain("You");
    expect(
      render({ signedIn: false, filters: filtersWith({ liked: true }) }),
    ).toContain("gallery-filter-liked");
    expect(render()).not.toContain("gallery-filter-attention-reason");
    const reasons = render({
      filters: filtersWith({ attention: true }),
      attentionKindCounts: { "global-vdd": 2, "suspected-disconnection": 1 },
    });
    expect(
      [...reasons.matchAll(/<option[^>]*>([^<]*)<\/option>/gu)].map(
        ([, label]) => label,
      ),
    ).toEqual(["Every reason", "Global VDD (2)", "Wiring break (1)"]);
  });

  it("forgets the reason with Needs attention", () => {
    const patches: unknown[] = [];
    const shown = GalleryFilterRows(
      props({
        filters: filtersWith({ attention: true, attentionKind: "global-vdd" }),
        updateFilters: (patch) => patches.push(patch),
      }),
    );
    expect(press(shown, "gallery-filter-attention")).toBe(true);
    expect(patches).toEqual([{ attention: false, attentionKind: null }]);
  });

  it("moves a pair's choice to the side pressed", () => {
    const pressed = (testId: string) => {
      const patches: unknown[] = [];
      const shown = GalleryFilterRows(
        props({
          filters: filtersWith({
            ai: "ai",
            netlistable: true,
            subcomponents: "only",
            parts: ["0-10"],
            tags: ["ota"],
          }),
          updateFilters: (patch) => patches.push(patch),
        }),
      );
      expect(press(shown, testId)).toBe(true);
      return patches;
    };
    expect(pressed("gallery-filter-without-netlist")).toEqual([
      { withoutNetlist: true, netlistable: false },
    ]);
    expect(pressed("gallery-filter-netlistable")).toEqual([
      { netlistable: false, withoutNetlist: false },
    ]);
    expect(pressed("gallery-filter-human")).toEqual([{ ai: "human" }]);
    expect(pressed("gallery-filter-datasets")).toEqual([{ ai: "dataset" }]);
    expect(pressed("gallery-filter-ai")).toEqual([{ ai: null }]);
    expect(pressed("gallery-filter-hide-subcomponents")).toEqual([
      { subcomponents: "hide" },
    ]);
    expect(pressed("gallery-filter-subcomponents")).toEqual([
      { subcomponents: null },
    ]);
    expect(pressed("gallery-filter-parts-11-20")).toEqual([
      { parts: ["0-10", "11-20"] },
    ]);
    // An origin is chosen as a tag and keeps the other tags.
    expect(pressed("gallery-filter-origin-virtuoso-exported")).toEqual([
      { tags: ["ota", "virtuoso-exported"] },
    ]);
  });
});
