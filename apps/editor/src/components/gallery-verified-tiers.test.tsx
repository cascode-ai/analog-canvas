// @vitest-environment jsdom
import { typeGallerySearch } from "./gallery-search.test-support";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { GalleryFeedEntry } from "../gallery-client";
import { nextGalleryFlagOrder } from "../gallery-flag-command";
import { ACCOUNT_CHANGED_EVENT } from "./account";
import { AccountGalleryPresentation } from "./account-gallery-presentation";
import { GalleryFeed } from "./gallery-feed";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  if (typeof window.localStorage?.clear === "function") {
    window.localStorage.clear();
  }
});

const makeEntry = (
  id: string,
  name: string,
  extra: Partial<GalleryFeedEntry> = {},
): GalleryFeedEntry => ({
  id,
  name,
  author: "Maker",
  ownerUserId: "maker",
  description: "",
  createdAt: "2026-10-09T08:00:00.000Z",
  previewRevision: "a".repeat(64),
  schemaVersion: 1,
  tags: ["amplifier"],
  likes: 0,
  likedByViewer: false,
  ...extra,
});

function stubResizeObserver() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
}

describe("Gallery 3-tier quality pyramid & human verification (#2914)", () => {
  it("hides tier chrome when totalVerified is 0 and tier is auto", async () => {
    window.history.replaceState(null, "", "/");
    stubResizeObserver();
    const draft = makeEntry("d1", "Draft OTA", { netlistable: false });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "https://canvas.test");
        if (url.pathname === "/api/auth/me")
          return Response.json({ user: null });
        if (url.pathname === "/api/gallery/tags")
          return Response.json({ tags: [], groups: [] });
        if (url.pathname === "/api/gallery/sources")
          return Response.json({ sources: [] });
        if (url.pathname === "/api/gallery") {
          if (url.searchParams.has("pinned"))
            return Response.json({ entries: [], nextCursor: null });
          return Response.json({
            entries: [draft],
            nextCursor: null,
            total: 1,
            effectiveTier: "all",
            filterCounts: {
              attention: 0,
              netlistable: 0,
              withoutNetlist: 1,
              liked: 0,
              verified: 0,
              netlistTier: 0,
              allTiers: 1,
              totalVerified: 0,
            },
            authors: [{ author: "Maker", ownerUserId: "maker", count: 1 }],
            sources: {},
          });
        }
        return Response.json({ error: "not-found" }, { status: 404 });
      }),
    );

    const host = window.document.createElement("div");
    window.document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(GalleryFeed, {}));
      window.dispatchEvent(new Event(ACCOUNT_CHANGED_EVENT));
    });
    await act(async () => vi.dynamicImportSettled());
    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-tile-d1"]'),
      ).not.toBeNull(),
    );
    expect(host.querySelector('[data-testid="gallery-tier-bar"]')).toBeNull();
    expect(
      host.querySelector('[data-testid="gallery-tier-expand"]'),
    ).toBeNull();
    await act(async () => root.unmount());
    host.remove();
  });

  it("opens on Verified when totalVerified > 0, progressively expands through + Netlist-ready and All circuits, and expands empty filtered searches", async () => {
    window.history.replaceState(null, "", "/");
    stubResizeObserver();
    const verifiedEntry = makeEntry("v1", "Verified Bandgap", {
      verified: true,
      netlistable: true,
    });
    const netlistEntry = makeEntry("n1", "Netlist Folded Cascode", {
      netlistable: true,
      tags: ["cascode"],
    });
    const draftEntry = makeEntry("d1", "Block Diagram PLL", {
      netlistable: false,
      tags: ["pll"],
    });
    const allEntries = [verifiedEntry, netlistEntry, draftEntry];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "https://canvas.test");
        if (url.pathname === "/api/auth/me")
          return Response.json({ user: null });
        if (url.pathname === "/api/gallery/tags")
          return Response.json({
            tags: [
              { tag: "amplifier", count: 1 },
              { tag: "cascode", count: 1 },
              { tag: "pll", count: 1 },
            ],
            groups: [],
          });
        if (url.pathname === "/api/gallery/sources")
          return Response.json({ sources: [] });
        if (url.pathname === "/api/gallery") {
          if (url.searchParams.has("pinned"))
            return Response.json({ entries: [], nextCursor: null });
          const rawTier = url.searchParams.get("tier") ?? "all";
          const effectiveTier = rawTier === "auto" ? "verified" : rawTier;
          const rawSearch = url.searchParams.get("q");
          const searchFilter = (rawSearch ?? "").toLowerCase();
          const matchingOther = searchFilter
            ? allEntries.filter((item) =>
                item.name.toLowerCase().includes(searchFilter),
              )
            : allEntries;
          const entries =
            effectiveTier === "verified"
              ? matchingOther.filter((item) => item.verified)
              : effectiveTier === "netlist"
                ? matchingOther.filter(
                    (item) => item.verified || item.netlistable,
                  )
                : matchingOther;
          return Response.json({
            entries,
            nextCursor: null,
            total: entries.length,
            effectiveTier,
            ...(rawSearch ? { search: rawSearch } : {}),
            filterCounts: {
              attention: 0,
              netlistable: matchingOther.filter((item) => item.netlistable)
                .length,
              withoutNetlist: matchingOther.filter((item) => !item.netlistable)
                .length,
              liked: 0,
              verified: matchingOther.filter((item) => item.verified).length,
              netlistTier: matchingOther.filter(
                (item) => item.verified || item.netlistable,
              ).length,
              allTiers: matchingOther.length,
              totalVerified: 1,
            },
            authors: [
              {
                author: "Maker",
                ownerUserId: "maker",
                count: entries.length,
              },
            ],
            sources: {},
          });
        }
        return Response.json({ error: "not-found" }, { status: 404 });
      }),
    );

    const host = window.document.createElement("div");
    window.document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(GalleryFeed, {}));
      window.dispatchEvent(new Event(ACCOUNT_CHANGED_EVENT));
    });
    await act(async () => vi.dynamicImportSettled());

    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-tile-v1"]'),
      ).not.toBeNull(),
    );
    expect(host.querySelector('[data-testid="gallery-tile-n1"]')).toBeNull();
    expect(host.querySelector('[data-testid="gallery-tile-d1"]')).toBeNull();

    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-tier-bar"]'),
      ).not.toBeNull(),
    );
    expect(
      host
        .querySelector('[data-testid="gallery-tier-verified"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      host.querySelector('[data-testid="gallery-verified-badge"]'),
    ).not.toBeNull();

    // Progressive footer expand from Tier 1 -> Tier 2
    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-tier-expand-next"]'),
      ).not.toBeNull(),
    );
    const expandNext = host.querySelector<HTMLButtonElement>(
      '[data-testid="gallery-tier-expand-next"]',
    );
    expect(expandNext?.textContent).toContain("Show +1 netlist-ready circuit");
    await act(async () => expandNext?.click());

    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-tile-n1"]'),
      ).not.toBeNull(),
    );
    expect(window.location.search).toContain("tier=netlist");
    expect(
      host
        .querySelector('[data-testid="gallery-tier-netlist"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    // Progressive footer expand from Tier 2 -> Tier 3
    const expandDrafts = host.querySelector<HTMLButtonElement>(
      '[data-testid="gallery-tier-expand-next"]',
    );
    expect(expandDrafts?.textContent).toContain("Show +1 draft or diagram");
    await act(async () => expandDrafts?.click());

    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-tile-d1"]'),
      ).not.toBeNull(),
    );
    expect(window.location.search).toContain("tier=all");
    expect(
      host.querySelector('[data-testid="gallery-tier-expand"]'),
    ).toBeNull();

    // Switch back to Verified and search for "Cascode" (0 verified, 1 netlist-ready)
    const verifiedBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="gallery-tier-verified"]',
    );
    await act(async () => verifiedBtn?.click());
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="gallery-tile-n1"]')).toBeNull(),
    );

    const searchInput = host.querySelector<HTMLInputElement>(
      '[data-testid="gallery-search"]',
    );
    if (!searchInput) throw new Error("Missing Gallery search field");
    await typeGallerySearch(searchInput, "Cascode");

    await vi.waitFor(
      () =>
        expect(
          host.querySelector('[data-testid="gallery-empty-expand-tier"]'),
        ).not.toBeNull(),
      { timeout: 2000 },
    );
    const emptyExpandBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="gallery-empty-expand-netlist"]',
    );
    expect(emptyExpandBtn?.textContent).toContain(
      "Show 1 netlist-ready circuit",
    );
    await act(async () => emptyExpandBtn?.click());

    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-tile-n1"]'),
      ).not.toBeNull(),
    );

    await act(async () => root.unmount());
    host.remove();
  });

  it("lets administrators Verify/Unverify community and dataset tiles from the tile menu and AccountGalleryPresentation", async () => {
    window.history.replaceState(null, "", "/?tier=all");
    stubResizeObserver();
    let datasetVerified = false;
    const patches: Array<{ url: string; body: unknown }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(String(input), "https://canvas.test");
        if (url.pathname === "/api/auth/me")
          return Response.json({
            user: {
              id: "admin-1",
              displayName: "Owner",
              email: "owner@example.com",
              provider: "github",
              isAdmin: true,
              isOwner: true,
            },
          });
        if (url.pathname === "/api/gallery/tags")
          return Response.json({ tags: [], groups: [] });
        if (url.pathname === "/api/gallery/sources")
          return Response.json({ sources: [] });
        if (url.pathname === "/api/gallery/presentation")
          return Response.json({
            entries: datasetVerified
              ? [
                  {
                    id: "ag-101",
                    name: "AnalogGenie #101",
                    author: "AnalogGenie",
                    verified: true,
                  },
                ]
              : [],
            homePinnedIds: [],
          });
        if (
          url.pathname === "/api/gallery/ag-101/presentation" &&
          init?.method === "PATCH"
        ) {
          const body = JSON.parse(String(init.body)) as { verified: boolean };
          patches.push({ url: url.pathname, body });
          datasetVerified = body.verified;
          return Response.json({
            id: "ag-101",
            status: "public",
            presentation: { verified: datasetVerified },
          });
        }
        if (url.pathname === "/api/gallery") {
          if (url.searchParams.has("pinned"))
            return Response.json({ entries: [], nextCursor: null });
          return Response.json({
            entries: [
              makeEntry("ag-101", "AnalogGenie #101", {
                author: "AnalogGenie",
                ownerUserId: null,
                netlistable: true,
                ...(datasetVerified ? { verified: true } : {}),
              }),
            ],
            nextCursor: null,
            total: 1,
            effectiveTier: "all",
            filterCounts: {
              attention: 0,
              netlistable: 1,
              withoutNetlist: 0,
              liked: 0,
              verified: datasetVerified ? 1 : 0,
              netlistTier: 1,
              allTiers: 1,
              totalVerified: datasetVerified ? 1 : 0,
            },
            authors: [],
            sources: { analoggenie: 1 },
          });
        }
        return Response.json({ error: "not-found" }, { status: 404 });
      }),
    );

    const host = window.document.createElement("div");
    window.document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(GalleryFeed, {}));
      window.dispatchEvent(new Event(ACCOUNT_CHANGED_EVENT));
    });
    await act(async () => vi.dynamicImportSettled());

    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-reader-menu-ag-101"]'),
      ).not.toBeNull(),
    );
    const buttons = () =>
      Array.from(
        host.querySelectorAll<HTMLButtonElement>(
          '[data-testid="gallery-reader-menu-ag-101"] button',
        ),
      );
    const verifyBtn = buttons().find(
      (btn) => btn.textContent?.trim() === "Verify",
    );
    expect(verifyBtn).toBeDefined();
    await act(async () => verifyBtn?.click());

    await vi.waitFor(() =>
      expect(patches).toEqual([
        {
          url: "/api/gallery/ag-101/presentation",
          body: { verified: true },
        },
      ]),
    );
    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-verified-badge"]'),
      ).not.toBeNull(),
    );

    await act(async () => root.unmount());

    // Also render AccountGalleryPresentation and verify Verify switch reflects verified=true
    const accountRoot = createRoot(host);
    await act(async () =>
      accountRoot.render(createElement(AccountGalleryPresentation, {})),
    );
    await vi.waitFor(() =>
      expect(
        host.querySelector('[aria-label="Verify AnalogGenie #101"]'),
      ).not.toBeNull(),
    );
    const switchEl = host.querySelector(
      '[aria-label="Verify AnalogGenie #101"]',
    );
    expect(switchEl?.getAttribute("aria-checked")).toBe("true");
    await act(async () => accountRoot.unmount());
    host.remove();
  });

  it("keeps the 3-tier bar mounted during an in-flight search and falls back to All circuits when the sole verified circuit is withdrawn on tier=auto", async () => {
    window.history.replaceState(null, "", "/");
    stubResizeObserver();
    let v1Public = true;
    let pendingSearch: ((response: Response) => void) | null = null;
    const verifiedEntry = makeEntry("v1", "Verified Bandgap", {
      verified: true,
      netlistable: true,
    });
    const draftEntry = makeEntry("d1", "Draft Oscillator", {
      netlistable: false,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(String(input), "https://canvas.test");
        if (url.pathname === "/api/auth/me")
          return Response.json({
            user: {
              id: "admin-1",
              displayName: "Owner",
              email: "owner@example.com",
              provider: "github",
              isAdmin: true,
              isOwner: true,
            },
          });
        if (url.pathname === "/api/gallery/tags")
          return Response.json({ tags: [], groups: [] });
        if (url.pathname === "/api/gallery/sources")
          return Response.json({ sources: [] });
        if (
          url.pathname === "/api/gallery/v1/recycle" &&
          init?.method === "POST"
        ) {
          v1Public = false;
          return Response.json({ id: "v1", status: "recycled" });
        }
        if (url.pathname === "/api/gallery") {
          if (url.searchParams.has("pinned"))
            return Response.json({ entries: [], nextCursor: null });
          const rawSearch = url.searchParams.get("q");
          if (rawSearch === "oscillator" && !pendingSearch) {
            return new Promise<Response>((resolve) => {
              pendingSearch = resolve;
            });
          }
          const publicEntries = v1Public
            ? [verifiedEntry, draftEntry]
            : [draftEntry];
          const totalVerified = v1Public ? 1 : 0;
          const rawTier = url.searchParams.get("tier") ?? "all";
          const effectiveTier =
            rawTier === "auto"
              ? totalVerified > 0
                ? "verified"
                : "all"
              : rawTier;
          const matching = rawSearch
            ? publicEntries.filter((item) =>
                item.name.toLowerCase().includes(rawSearch.toLowerCase()),
              )
            : publicEntries;
          const entries =
            effectiveTier === "verified"
              ? matching.filter((item) => item.verified)
              : matching;
          return Response.json({
            entries,
            nextCursor: null,
            total: entries.length,
            effectiveTier,
            ...(rawSearch ? { search: rawSearch } : {}),
            filterCounts: {
              attention: 0,
              netlistable: matching.filter((item) => item.netlistable).length,
              withoutNetlist: matching.filter((item) => !item.netlistable)
                .length,
              liked: 0,
              verified: matching.filter((item) => item.verified).length,
              netlistTier: matching.filter(
                (item) => item.verified || item.netlistable,
              ).length,
              allTiers: matching.length,
              totalVerified,
            },
            authors: [],
            sources: {},
          });
        }
        return Response.json({ error: "not-found" }, { status: 404 });
      }),
    );

    const host = window.document.createElement("div");
    window.document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(GalleryFeed, {}));
      window.dispatchEvent(new Event(ACCOUNT_CHANGED_EVENT));
    });
    await act(async () => vi.dynamicImportSettled());

    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-tier-bar"]'),
      ).not.toBeNull(),
    );

    // Type a search that holds in flight: gallery-tier-bar MUST stay mounted!
    const searchInput = host.querySelector<HTMLInputElement>(
      '[data-testid="gallery-search"]',
    );
    if (!searchInput) throw new Error("Missing Gallery search field");
    await typeGallerySearch(searchInput, "oscillator", () => {
      expect(pendingSearch).toBeNull();
      expect(
        host.querySelector('[data-testid="gallery-tier-bar"]'),
      ).not.toBeNull();
    });

    await vi.waitFor(() => expect(pendingSearch).not.toBeNull(), {
      timeout: 2000,
    });
    // While the search request is in flight (state.status === "loading"), tier bar stays mounted!
    expect(
      host.querySelector('[data-testid="gallery-tier-bar"]'),
    ).not.toBeNull();

    await act(async () => {
      pendingSearch?.(
        Response.json({
          entries: [],
          nextCursor: null,
          total: 0,
          effectiveTier: "verified",
          search: "oscillator",
          filterCounts: {
            attention: 0,
            netlistable: 0,
            withoutNetlist: 1,
            liked: 0,
            verified: 0,
            netlistTier: 0,
            allTiers: 1,
            totalVerified: 1,
          },
          authors: [],
          sources: {},
        }),
      );
    });
    await act(async () => vi.dynamicImportSettled());
    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-empty-expand-tier"]'),
      ).not.toBeNull(),
    );

    // Clear search back to default tier=auto wall
    await typeGallerySearch(searchInput, "");
    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-tile-v1"]'),
      ).not.toBeNull(),
    );

    // Withdraw the sole verified circuit on tier=auto -> reloads fallback All circuits (d1)
    const withdrawBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>(
        '[data-testid="gallery-owner-menu-v1"] button',
      ),
    ).find(
      (btn) =>
        btn.textContent?.includes("Recycle") ||
        btn.textContent?.includes("Withdraw"),
    );
    // Click Withdraw/Move to recycle bin, then confirm inline if required
    expect(withdrawBtn).toBeDefined();
    await act(async () => withdrawBtn?.click());
    const confirmBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>("button"),
    ).find((btn) => btn.textContent?.trim() === "Move to recycle bin");
    if (confirmBtn && confirmBtn !== withdrawBtn) {
      await act(async () => confirmBtn.click());
    }
    await act(async () => vi.dynamicImportSettled());

    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="gallery-tile-d1"]'),
      ).not.toBeNull(),
    );
    expect(host.querySelector('[data-testid="gallery-tier-bar"]')).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it("preserves synchronous click-time command precedence even when async flag imports resolve out of order", () => {
    const firstClick = 1_700_000_000_001;
    const secondClick = 1_700_000_000_002;
    // Simulate the second click's dynamic import resolving before the first click's.
    const secondOrder = nextGalleryFlagOrder(secondClick);
    const firstOrder = nextGalleryFlagOrder(firstClick);
    expect(secondOrder).toBeGreaterThan(firstOrder);
  });
});
