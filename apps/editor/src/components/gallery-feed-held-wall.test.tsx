// @vitest-environment jsdom
import { typeGallerySearch } from "./gallery-search.test-support";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { GalleryFeedEntry } from "../gallery-client";
import {
  GALLERY_READER_HEADER,
  galleryReaderScope,
} from "../gallery-reader-scope";
import { GalleryFeed } from "./gallery-feed";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

const entry = (id: string, name: string): GalleryFeedEntry => ({
  id,
  name,
  author: "Maker",
  ownerUserId: "maker",
  description: "",
  createdAt: "2026-10-09T08:00:00.000Z",
  previewRevision: "a".repeat(64),
  schemaVersion: 1,
  tags: ["amplifier"],
  netlistable: true,
  likes: 0,
  likedByViewer: false,
});

/** A first page as the Worker sends it. */
const page = (entries: GalleryFeedEntry[], search?: string) => ({
  entries,
  nextCursor: null,
  total: entries.length,
  filterCounts: {
    attention: 0,
    netlistable: entries.length,
    withoutNetlist: 0,
    ai: 0,
    human: entries.length,
    liked: 0,
    withoutReference: entries.length,
    componentRanges: {},
  },
  authors: [{ author: "Maker", ownerUserId: "maker", count: entries.length }],
  sources: {},
  ...(search === undefined ? {} : { search }),
});

/** The Worker names the reader a page of the wall was read for. */
function signedOut(response: Response) {
  response.headers.set(GALLERY_READER_HEADER, galleryReaderScope(null));
  return response;
}

/** Renders the wall; `list` answers its reads of circuits. */
async function openWall(
  list: (url: URL) => Response | Promise<Response>,
  path = "/",
) {
  window.history.replaceState(null, "", path);
  // jsdom lays nothing out; the sidebar and the wall only watch sizes.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = new URL(String(input), "https://canvas.test");
      if (url.pathname === "/api/auth/me") return Response.json({ user: null });
      if (url.pathname === "/api/gallery/tags")
        return Response.json({ tags: [], groups: [] });
      if (url.pathname === "/api/gallery/sources")
        return Response.json({ sources: [] });
      if (url.pathname === "/api/gallery") {
        // Nothing is pinned above the wall (#2758).
        if (url.searchParams.has("pinned"))
          return signedOut(Response.json({ entries: [], nextCursor: null }));
        return signedOut(await list(url));
      }
      if (/^\/api\/gallery\/[ab]1$/u.test(url.pathname)) return list(url);
      return Response.json({ error: "not-found" }, { status: 404 });
    }),
  );
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(GalleryFeed, {})));
  await act(async () => vi.dynamicImportSettled());
  const find = (testId: string) =>
    host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  return {
    find,
    tile: (id: string) => find(`gallery-tile-${id}`),
    wall: () => host.querySelector("section.gallery-wall"),
    close: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

it("keeps the wall and offers Retry when the network is gone as the filters change (#3172)", async () => {
  let online = true;
  const { find, tile, close } = await openWall((url) => {
    if (!online) throw new TypeError("Failed to fetch");
    return Response.json(
      page([
        url.searchParams.get("ai") === "0"
          ? entry("h1", "Hand made")
          : entry("m1", "Current mirror"),
      ]),
    );
  });
  await vi.waitFor(() => expect(tile("m1")).not.toBeNull());

  online = false;
  await act(async () => find("gallery-filter-human")!.click());
  await vi.waitFor(() =>
    expect(find("gallery-unavailable")?.textContent).toContain(
      "Could not reach the server.",
    ),
  );
  expect(tile("m1")).not.toBeNull();

  online = true;
  await act(async () =>
    find("gallery-unavailable")!.querySelector("button")!.click(),
  );
  await vi.waitFor(() => expect(tile("h1")).not.toBeNull());
  expect(tile("m1")).toBeNull();
  expect(find("gallery-unavailable")).toBeNull();
  await close();
});

it("shows the circuit a second link in the same tab names (#3175)", async () => {
  let slow: Promise<void> | undefined;
  const visit = (id: string) =>
    openWall(async ({ pathname }) => {
      if (pathname === "/api/gallery")
        return Response.json(page([entry("m1", "Current mirror")]));
      const linked = pathname.split("/").at(-1)!;
      if (linked === "a1") await slow;
      return Response.json({
        status: "public",
        entry: entry(linked, "Linked"),
      });
    }, `/?entry=${id}`);
  const first = await visit("a1");
  await vi.waitFor(() => expect(first.tile("a1")).not.toBeNull());
  // The browser leaves the page, and the tab opens the next link.
  window.dispatchEvent(new PageTransitionEvent("pagehide"));
  await first.close();

  let answer = () => {};
  slow = new Promise((resolve) => (answer = resolve));
  const second = await visit("b1");
  await vi.waitFor(() => expect(second.tile("b1")).not.toBeNull());
  await act(async () => {
    answer();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(second.tile("b1")).not.toBeNull();
  expect(second.tile("a1")).toBeNull();
  await second.close();
});

it("keeps the wall on screen while a search no loaded circuit matches is answered (#2160)", async () => {
  let answer: ((response: Response) => void) | null = null;
  const { find, tile, wall, close } = await openWall((url) =>
    url.searchParams.get("q") === "bandgap"
      ? new Promise<Response>((resolve) => (answer = resolve))
      : Response.json(
          page([entry("m1", "Current mirror"), entry("f1", "Folded cascode")]),
        ),
  );
  await vi.waitFor(() => expect(tile("m1")).not.toBeNull());

  // Words no loaded circuit matches: the wall stays, dimmed, while they are
  // typed and while the server answers them.
  const search = find("gallery-search") as HTMLInputElement;
  await typeGallerySearch(search, "bandgap", () => {
    expect(answer).toBeNull();
    expect(tile("m1")).not.toBeNull();
    expect(wall()?.getAttribute("aria-busy")).toBe("true");
  });
  await vi.waitFor(() => expect(answer).not.toBeNull(), { timeout: 2000 });
  expect(find("gallery-loading")).toBeNull();
  expect(tile("m1")).not.toBeNull();
  expect(tile("f1")).not.toBeNull();
  expect(wall()?.getAttribute("aria-busy")).toBe("true");

  // The answer replaces it.
  await act(async () =>
    answer!(Response.json(page([entry("b1", "Bandgap")], "bandgap"))),
  );
  await vi.waitFor(() => expect(tile("b1")).not.toBeNull());
  expect(tile("m1")).toBeNull();
  expect(wall()?.getAttribute("aria-busy")).toBe("false");
  await close();
});
