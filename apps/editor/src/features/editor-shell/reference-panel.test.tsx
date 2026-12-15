// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import {
  withSavedDetails,
  type GalleryEntryContext,
} from "./gallery-example-commands";
import type { ReferenceWindowProps } from "./reference-panel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("keeps a metadata save's command identity after a lost reply and a page reload", async () => {
  vi.stubGlobal("confirm", (message: string) => message.includes("CC0 1.0"));
  const entry: GalleryEntryContext = {
    id: "regional-metadata-test",
    name: "Original",
    description: "",
    projectId: "p1",
    ownerUserId: "u1",
    author: "Author",
    tags: [],
    hasReference: false,
  };
  const keys: (string | null)[] = [];
  const fetchLike: typeof fetch = async (_input, init) => {
    keys.push(new Headers(init?.headers).get("idempotency-key"));
    if (keys.length === 1) throw new TypeError("reply lost");
    if (keys.length === 2)
      return Response.json({ error: "action-superseded" }, { status: 409 });
    return Response.json({ id: entry.id, name: "Renamed", description: "" });
  };
  const editAndSave = async () => {
    const { panel } = await show({
      openings: 1,
      entry,
      session: { id: "u1", isAdmin: false, role: "user", isOwner: false },
      fetchLike,
    });
    await act(async () => {
      const input = panel().querySelector<HTMLInputElement>(".reference-name")!;
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, "Renamed");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      panel()
        .querySelector<HTMLButtonElement>('[data-testid="reference-save"]')!
        .click(),
    );
    await unmount?.();
    unmount = null;
  };
  await editAndSave();
  await editAndSave();
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  await editAndSave();
  expect(keys[2]).toBe(keys[0]);
  await editAndSave();
  expect(keys[3]).not.toBe(keys[0]);
});

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  vi.unstubAllGlobals();
  await unmount?.();
  unmount = null;
  document.body.replaceChildren();
});

/** The editor page around the window: its canvas, and Properties open. */
function editorPage() {
  const canvas = document.createElement("div");
  canvas.dataset.testid = "schematic-canvas";
  canvas.getBoundingClientRect = () => new DOMRect(0, 60, 1440, 800);
  const properties = document.createElement("aside");
  properties.dataset.canvasOverlay = "true";
  properties.getBoundingClientRect = () => new DOMRect(1080, 60, 360, 800);
  document.body.append(canvas, properties);
}

/** A fresh page: the window's remembered place and folding start over. */
async function show(props: Partial<ReferenceWindowProps> = {}) {
  vi.resetModules();
  const { ReferenceWindow } = await import("./reference-panel");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (next: Partial<ReferenceWindowProps>) =>
    act(async () =>
      root.render(
        createElement(ReferenceWindow, {
          open: true,
          onClose: () => {},
          entry: null,
          session: null,
          draft: { name: "RC filter", description: "" },
          image: null,
          onImage: () => {},
          takesPaste: () => false,
          onSaved: () => {},
          fetchLike: vi.fn(),
          ...props,
          ...next,
        }),
      ),
    );
  await render({});
  unmount = () => act(async () => root.unmount());
  const panel = () => host.querySelector<HTMLElement>(".reference-panel")!;
  return { panel, render };
}

it("starts as its title bar without a picture, clear of Properties (#2158)", async () => {
  editorPage();
  const { panel, render } = await show();
  expect(panel().classList).toContain("folded");
  expect(panel().querySelector(".reference-name")).toBeNull();
  // Fit View measures it only open.
  expect(panel().dataset.floatingWindow).toBeUndefined();
  // Left of the Properties dock, not over it.
  const left = Number.parseFloat(panel().style.left);
  const width = Number.parseFloat(panel().style.width);
  expect(left + width).toBeLessThanOrEqual(1080 - 12);

  // Asked for by name, it shows the details.
  await render({ openings: 1 });
  expect(panel().classList).not.toContain("folded");
  expect(panel().querySelector(".reference-name")).not.toBeNull();
  expect(panel().dataset.floatingWindow).toBe("project-info");
});

it("opens with a review's details, as with a picture", async () => {
  editorPage();
  const { panel } = await show({
    reviewFeedback: {
      projectId: "project-1",
      structureRevision: 0,
      cellId: "filter-1",
      cellName: "RC filter",
      cellRevision: 0,
      hierarchyPath: [],
      sourceVersion: "filter-source",
      objects: [],
    },
  });
  expect(panel().classList).not.toContain("folded");
  expect(panel().textContent).toContain("Review feedback");
});

it("keeps the person's own folding", async () => {
  editorPage();
  const { panel, render } = await show({ openings: 1 });
  const fold = () =>
    act(async () =>
      panel().querySelector<HTMLButtonElement>('[aria-label="Fold"]')!.click(),
    );
  await fold();
  expect(panel().classList).toContain("folded");
  // A review arriving later does not unfold what the person folded.
  await render({
    openings: 1,
    reviewFeedback: {
      projectId: "project-1",
      structureRevision: 0,
      cellId: "filter-1",
      cellName: "RC filter",
      cellRevision: 0,
      hierarchyPath: [],
      sourceVersion: "filter-source",
      objects: [],
    },
  });
  expect(panel().classList).toContain("folded");
});

it("is a sheet along the bottom at phone widths, its details editable (#2151)", async () => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: media === "(max-width: 640px)",
    media,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  try {
    editorPage();
    const { panel } = await show({ openings: 1 });
    expect(panel().classList).toContain("sheet");
    expect(panel().classList).not.toContain("folded");
    // Laid out by the sheet's own rules, not a floating box.
    expect(panel().getAttribute("style")).toBeNull();
    expect(panel().querySelector(".reference-resize")).toBeNull();
    expect(panel().dataset.floatingWindow).toBeUndefined();
    expect(panel().querySelector(".reference-name")).not.toBeNull();
    expect(panel().querySelector(".reference-description")).not.toBeNull();
    expect(panel().textContent).toContain("Reference picture");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("moves a window off docks that open beside it", async () => {
  const { clearOfDocks } = await import("./reference-panel");
  const box = { left: 1048, top: 400, width: 380, height: 420 };
  expect(clearOfDocks(box, { left: 0, right: 1440 })).toEqual({
    ...box,
    left: 1440 - 12 - 380,
  });
  expect(clearOfDocks(box, { left: 0, right: 1080 })).toEqual({
    ...box,
    left: 1080 - 12 - 380,
  });
  // Already clear: left where the person put it.
  const placed = { ...box, left: 200 };
  expect(clearOfDocks(placed, { left: 0, right: 1080 })).toBe(placed);
  // A narrow canvas narrows it, down to its smallest.
  expect(clearOfDocks(box, { left: 0, right: 300 }).width).toBe(300 - 24);
  expect(clearOfDocks(box, { left: 0, right: 200 }).width).toBe(240);
});

it("asks for a community entry's picture only when the entry says it has one (#2163)", async () => {
  const asked = async (hasReference?: boolean) => {
    const urls: string[] = [];
    vi.stubGlobal("confirm", (message: string) => message.includes("CC0 1.0"));
    const entry: GalleryEntryContext = {
      id: "a1b2c3d4e5",
      name: "Bandgap",
      projectId: "p1",
      ownerUserId: "u1",
      author: "Carol",
      description: "",
      tags: [],
      ...(hasReference === undefined ? {} : { hasReference }),
    };
    await show({
      entry,
      fetchLike: (async (input: string) => {
        urls.push(String(input));
        return Response.json({ error: "not-found" }, { status: 404 });
      }) as typeof fetch,
    });
    await act(async () => {});
    await unmount?.();
    unmount = null;
    return urls;
  };
  expect(await asked(false)).toEqual([]);
  expect(await asked(true)).toEqual(["/api/gallery/a1b2c3d4e5/reference"]);
  // A context kept from before the entry said so still asks.
  expect(await asked()).toEqual(["/api/gallery/a1b2c3d4e5/reference"]);
});

it("keeps an author's saved picture for a tab restored later", async () => {
  // The upload is the server's; it answers as one that took the image.
  vi.doMock("../../reference-image", async (importOriginal) => {
    const real = await importOriginal<typeof import("../../reference-image")>();
    return {
      ...real,
      uploadReferenceImage: vi.fn(async () => real.REFERENCE_SAVED),
    };
  });
  try {
    vi.stubGlobal("confirm", (message: string) => message.includes("CC0 1.0"));
    const entry: GalleryEntryContext = {
      id: "a1b2c3d4e5",
      name: "Bandgap",
      projectId: "p1",
      ownerUserId: "u1",
      author: "Carol",
      description: "",
      tags: [],
      hasReference: false,
    };
    const saved: Parameters<ReferenceWindowProps["onSaved"]>[0][] = [];
    const urls: string[] = [];
    const fetchLike = (async (input: string) => {
      urls.push(String(input));
      return Response.json({ error: "not-found" }, { status: 404 });
    }) as typeof fetch;
    const file = new File(["png"], "figure.png", { type: "image/png" });
    const { panel } = await show({
      openings: 1,
      entry,
      session: { id: "u1", isAdmin: false, role: "user", isOwner: false },
      image: { file, url: "blob:figure" },
      onSaved: (fields) => saved.push(fields),
      fetchLike,
    });
    await act(async () =>
      panel()
        .querySelector<HTMLButtonElement>('[data-testid="reference-save"]')!
        .click(),
    );
    expect(saved).toEqual([
      { name: "Bandgap", description: "", referenceSaved: true },
    ]);
    // The entry the editor keeps (and a refresh restores) now has a picture,
    // so the window asks for it.
    const kept = withSavedDetails(entry, saved[0]!, saved[0]!.referenceSaved);
    expect(kept.hasReference).toBe(true);
    await unmount?.();
    unmount = null;
    urls.length = 0;
    await show({ entry: kept, fetchLike });
    await act(async () => {});
    expect(urls).toEqual(["/api/gallery/a1b2c3d4e5/reference"]);
    // Text alone leaves what the entry said.
    expect(
      withSavedDetails(entry, { name: "B", description: "" }, false)
        .hasReference,
    ).toBe(false);
  } finally {
    vi.doUnmock("../../reference-image");
  }
});

it("shows dataset license and bidirectional parent/subcomponent links in Project Info (#2658)", async () => {
  editorPage();
  const missingFigure = (async () =>
    Response.json({ error: "not-found" }, { status: 404 })) as typeof fetch;
  const childEntry: GalleryEntryContext = {
    id: "ag-1070-cp",
    name: "AnalogGenie #1070 · Charge Pump",
    projectId: "p-child",
    ownerUserId: null,
    author: "AnalogGenie (redrawn)",
    description: "",
    tags: ["charge pump"],
    hasReference: false,
    parentEntryId: "ag-1070",
    parentEntry: { id: "ag-1070", name: "AnalogGenie #1070" },
  };
  const { panel } = await show({
    openings: 1,
    entry: childEntry,
    fetchLike: missingFigure,
  });
  expect(panel().textContent).toContain("MIT");
  const parentLink = panel().querySelector<HTMLAnchorElement>(
    '[data-testid="reference-parent-link"]',
  );
  expect(parentLink?.getAttribute("href")).toBe("/g/ag-1070");
  expect(parentLink?.textContent).toBe("AnalogGenie #1070");
  await unmount?.();
  unmount = null;

  const parentEntry: GalleryEntryContext = {
    id: "ag-1070",
    name: "AnalogGenie #1070",
    projectId: "p-parent",
    ownerUserId: null,
    author: "AnalogGenie (redrawn)",
    description: "",
    tags: ["pll"],
    hasReference: false,
    subcomponents: [
      { id: "ag-1070-cp", name: "AnalogGenie #1070 · Charge Pump" },
    ],
  };
  const { panel: parentPanel } = await show({
    openings: 1,
    entry: parentEntry,
    fetchLike: missingFigure,
  });
  const subLink = parentPanel().querySelector<HTMLAnchorElement>(
    '[data-testid="reference-subcomponents"] a',
  );
  expect(subLink?.getAttribute("href")).toBe("/g/ag-1070-cp");
  expect(subLink?.textContent).toBe("AnalogGenie #1070 · Charge Pump");
});

it("offers an independent Branch and distinguishes source revisions from current links", async () => {
  editorPage();
  const { panel } = await show({
    openings: 1,
    entry: {
      id: "example",
      name: "OTA",
      author: "Owner",
      projectId: "local",
      description: "",
      ownerUserId: "owner",
      tags: [],
      hasReference: false,
      revisionId: "current",
      sources: [
        {
          kind: "branch",
          entryId: "origin",
          revisionId: "previous",
          contributor: "Original designer",
        },
        { kind: "cell", unavailable: true },
      ],
      derivatives: [{ kind: "cell", entryId: "child", revisionId: "current" }],
    },
  });
  expect(
    panel().querySelector('a[href="/editor?branch=example&revision=current"]')
      ?.textContent,
  ).toContain("Branch");
  expect(panel().querySelector('a[href="/g/origin"]')?.textContent).toContain(
    "Original designer",
  );
  expect(panel().textContent).toContain("previous");
  expect(panel().textContent).toContain("Source unavailable");
  expect(panel().querySelector('a[href="/g/child"]')).toBeTruthy();
});
