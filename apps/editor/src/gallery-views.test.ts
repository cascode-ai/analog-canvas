import { afterEach, expect, it, vi } from "vitest";
import { recordGalleryView } from "./gallery-views";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

it("sends one view per circuit a UTC day from this browser", () => {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-20T23:59:00Z"));
  const sent: [string, RequestInit | undefined][] = [];
  const fetchLike = ((url: string, init?: RequestInit) => {
    sent.push([url, init]);
    return Promise.resolve(new Response(null));
  }) as typeof fetch;
  recordGalleryView("a", fetchLike);
  recordGalleryView("a", fetchLike);
  recordGalleryView("b", fetchLike);
  expect(sent.map(([url]) => url)).toEqual([
    "/api/gallery/a/view",
    "/api/gallery/b/view",
  ]);
  expect(sent[0]?.[1]).toMatchObject({ method: "POST", keepalive: true });
  vi.setSystemTime(Date.parse("2026-12-21T00:01:00Z"));
  recordGalleryView("a", fetchLike);
  vi.stubGlobal("localStorage", undefined);
  recordGalleryView("a", fetchLike);
  expect(sent).toHaveLength(3);
});

it("still counts when the browser keeps no storage, and never throws", () => {
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw Error("denied");
    },
    setItem: () => {
      throw Error("denied");
    },
  });
  let calls = 0;
  const failing = (() => {
    calls++;
    return Promise.reject(Error("offline"));
  }) as typeof fetch;
  expect(() => recordGalleryView("offline", failing)).not.toThrow();
  recordGalleryView("offline", failing);
  expect(calls).toBe(1);
});
