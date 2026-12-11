// @vitest-environment jsdom
// Pages that know their reader is signed out ask nothing that needs an
// account and say so at once (#2163). Review needs none to read (#2871).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ReviewPage } from "./review-page";
import { ShelfWall } from "./shelf-wall";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let container: HTMLDivElement;
let requests: string[];

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  requests = [];
  // The Worker's answers to a signed-out reader: who is signed in (no one),
  // and 401 for anything that needs an account.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      requests.push(String(input));
      if (String(input) === "/api/auth/me")
        return Response.json({ user: null });
      if (String(input) === "/api/auth/providers")
        return Response.json({ github: true, google: true, email: true });
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let round = 0; round < 6; round += 1) await act(async () => {});
};

it("/review reads its lists and a drawing's feedback, and offers nothing to write", async () => {
  window.history.replaceState(null, "", "/review?scope=community&refs=0");
  const card = {
    id: "c-1",
    name: "Current mirror",
    author: "A",
    previewRevision: "v1",
    components: 2,
    reviews: 0,
    issues: 0,
    comments: 1,
    passes: 0,
    tags: [],
    likes: 0,
    likedByViewer: false,
    mine: null,
  };
  const comment = {
    id: "r-1",
    entryId: "c-1",
    revision: "v1",
    current: true,
    kind: "comment",
    number: 1,
    public: true,
    reviewer: "B",
    mine: false,
    flags: [],
    note: "Why is M1 this wide?",
    anchor: null,
    at: "2026-12-11T00:00:00Z",
    resolved: false,
  };
  const asked: string[] = [];
  act(() =>
    root.render(
      createElement(ReviewPage, {
        fetchLike: (async (input: string) => {
          const url = String(input);
          asked.push(url);
          if (url === "/api/auth/me") return Response.json({ user: null });
          if (url === "/api/gallery/review/community/queue")
            return Response.json({ entries: [card] });
          if (url.endsWith("/queue")) return Response.json({ entries: [] });
          if (url === "/api/gallery/c-1/reviews")
            return Response.json({
              revision: "v1",
              items: [comment],
              fixes: [],
            });
          return Response.json({ error: "not-found" }, { status: 404 });
        }) as typeof fetch,
      }),
    ),
  );
  await settle();
  expect(asked).toContain("/api/gallery/review/community/queue");
  expect(
    container.querySelector('[data-testid="review-feedback"]')?.textContent,
  ).toContain("Why is M1 this wide?");
  expect(
    container.querySelector('[data-testid="review-signed-out"]'),
  ).not.toBeNull();
  expect(container.querySelector('[data-testid="review-compose"]')).toBeNull();
  expect(container.querySelector('[data-testid="review-pass"]')).toBeNull();
});

it("My shelf asks for no Projects", async () => {
  act(() => root.render(createElement(ShelfWall)));
  await settle();
  expect(
    container.querySelector('[data-testid="shelf-signed-out"]'),
  ).not.toBeNull();
  expect(requests.filter((url) => url.startsWith("/api/projects"))).toEqual([]);
});
