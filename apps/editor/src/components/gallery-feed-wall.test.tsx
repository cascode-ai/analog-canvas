// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { GalleryFeedEntry } from "../gallery-client";
import { GalleryWallTile } from "./gallery-feed-tile";
import { useGalleryWall } from "./gallery-feed-wall";
import { OPEN_SIGN_IN_EVENT, takeSignInRequest } from "./sign-in-request";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => vi.unstubAllGlobals());

const idleWall = {
  active: false,
  preload: undefined,
  feedQuery: {},
  searchQuery: "",
  serverSearch: "",
  likedOnly: false,
  reportLikeFailure: () => undefined,
  reportPinReadFailure: () => undefined,
};

it("opens the page's sign-in choices when a signed-out reader likes a circuit (#2157)", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({ error: "unauthorized" }, { status: 401 }),
    ),
  );
  let toggleLike: ((id: string) => Promise<unknown>) | null = null;
  function Probe() {
    ({ toggleLike } = useGalleryWall(idleWall));
    return null;
  }
  const root = createRoot(window.document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  const opened = new Promise<void>((resolve) =>
    window.addEventListener(OPEN_SIGN_IN_EVENT, () => resolve(), {
      once: true,
    }),
  );
  const before = window.location.href;
  await act(async () => toggleLike!("a1b2c3"));
  await opened;
  expect(takeSignInRequest()).toBe(true);
  // The page stays where it was: no provider is chosen for the reader.
  expect(window.location.href).toBe(before);
  await act(async () => root.unmount());
});

it("shows a like on the circuit reached through the Circuit Tree, and takes it back once", async () => {
  const circuit = (id: string, name: string): GalleryFeedEntry => ({
    id,
    name,
    author: "Kai",
    ownerUserId: "kai",
    description: "",
    createdAt: "2026-12-01T00:00:00.000Z",
    previewRevision: "a".repeat(64),
    schemaVersion: 1,
    likes: 2,
    likedByViewer: false,
  });
  const parent = circuit("g-parent", "Bandgap");
  const reuse = circuit("g-reuse", "Bandgap with trim");
  const work = ({ id, name, author }: GalleryFeedEntry) => ({
    id,
    name,
    author,
    revisionId: null,
    fixers: [],
  });
  const reads: string[] = [];
  // One thumb per account, as the Worker keeps it.
  let liked = false;
  const likes = () => ({ likes: liked ? 3 : 2, likedByViewer: liked });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const { pathname } = new URL(String(input), window.location.origin);
      reads.push(pathname);
      if (pathname === "/api/gallery/g-parent/tree")
        return Response.json({
          current: work(parent),
          upstream: [],
          downstream: [
            {
              ...work(reuse),
              kinds: ["branch"],
              revisions: [
                { id: "b".repeat(64), kind: "branch", author: "Kai" },
              ],
            },
          ],
          unavailable: false,
        });
      if (pathname === "/api/gallery/g-reuse")
        return Response.json({
          entry: { ...reuse, ...likes() },
          status: "public",
        });
      if (pathname === "/api/gallery/g-reuse/like") {
        liked = !liked;
        return Response.json(likes());
      }
      return Response.json({ error: "not-found" }, { status: 404 });
    }),
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduced-motion"),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
  Element.prototype.scrollIntoView = () => undefined;

  function Wall() {
    const { toggleLike } = useGalleryWall(idleWall);
    return createElement(GalleryWallTile, {
      entry: parent,
      linkedId: null,
      duplicates: new Map(),
      datasetWall: null,
      isOwner: false,
      viewerId: "reader",
      ownerBusy: null,
      selectedTags: [],
      selectAuthor: () => undefined,
      toggleLike,
      toggleTag: () => undefined,
      chooseConcept: () => undefined,
    });
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(Wall)));
  const until = <T,>(find: () => T | null | undefined) =>
    vi.waitFor(async () => {
      await act(async () => {});
      const found = find();
      expect(found).toBeTruthy();
      return found!;
    });
  await act(async () =>
    host.querySelector<HTMLElement>(".gallery-tile")!.click(),
  );
  const next = await until(() => host.querySelector<HTMLElement>(".tree-next"));
  await act(async () => next.click());
  const heart = await until(() =>
    host.querySelector<HTMLElement>(
      ".gallery-reading [data-testid='gallery-like-g-reuse']",
    ),
  );
  expect(heart.textContent).toBe("2");
  const entryReads = () =>
    reads.filter((path) => path === "/api/gallery/g-reuse").length;
  expect(entryReads()).toBe(1);

  await act(async () => heart.click());
  await until(() => heart.getAttribute("aria-pressed") === "true");
  expect(heart.textContent).toBe("3");
  await act(async () => heart.click());
  await until(() => heart.getAttribute("aria-pressed") === "false");
  expect(heart.textContent).toBe("2");
  expect(entryReads()).toBe(1);
  await act(async () => root.unmount());
  host.remove();
});
