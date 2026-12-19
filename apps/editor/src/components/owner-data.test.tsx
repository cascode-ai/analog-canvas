// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OwnerDataContent, type OwnerDataAuthor } from "./owner-data";

const author = (transistors: number): OwnerDataAuthor => ({
  author: "Maker",
  key: "maker-id",
  circuits: 3,
  components: 30,
  transistors,
  transistorsPending: 0,
  ai: 0,
  withNetlist: 3,
  likes: 0,
  opens: 0,
  latest: "2026-11-05T10:00:00.000Z",
});

let root: Root;
let container: HTMLDivElement;
let recounts: unknown[];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  recounts = [];
  const batches = [
    { counted: 2, remaining: 3, store: "community", next: "b" },
    { counted: 1, remaining: 2, store: "amsnet", next: "" },
    { counted: 2, remaining: 0, store: null, next: null },
  ];
  let reads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/gallery/owner-data/recount") {
        recounts.push(JSON.parse(String(init?.body)));
        return Response.json(batches.shift());
      }
      if (url.startsWith("/api/gallery/stats"))
        return new Response(null, { status: 404 });
      reads += 1;
      return Response.json({ authors: [author(reads === 1 ? 5 : 12)] });
    }),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => {});

describe("the Owner's Data tab", () => {
  it("recounts every circuit, the datasets' too, and shows the new totals", async () => {
    act(() => root.render(<OwnerDataContent />));
    await settle();
    const totals = () =>
      container.querySelector('[data-testid="owner-data-totals"]')!.textContent;
    expect(totals()).toContain("5 transistors");
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="owner-data-recount"]',
    )!;
    act(() => button.click());
    await settle();
    await settle();
    // Each batch resumes where the last one stopped, the datasets after the
    // community.
    expect(recounts).toEqual([
      { store: "community", after: "" },
      { store: "community", after: "b" },
      { store: "amsnet", after: "" },
    ]);
    expect(
      container.querySelector('[data-testid="owner-data-recount-status"]')!
        .textContent,
    ).toBe("5 circuits recounted");
    expect(totals()).toContain("12 transistors");
    expect(button.disabled).toBe(false);
  });

  it("applies only AI-seat creator credit proposals and refreshes netlist badges for admins", async () => {
    const creditUrls: string[] = [];
    const applied: unknown[] = [];
    const badgeBodies: unknown[] = [];
    const credentialsSeen: unknown[] = [];
    const creditPages = [
      {
        rows: [
          { id: "a1", revision: 3, evidence: "seat" },
          { id: "h1", revision: 4, evidence: "human" },
          { id: "i1", revision: 5, evidence: "inherited" },
          { id: "u1", revision: 6, evidence: "unresolved" },
        ],
        next: "u1",
      },
      {
        rows: [
          { id: "a2", revision: 7, evidence: "seat" },
          { id: "r1", revision: 8, evidence: "recorded" },
        ],
        next: null,
      },
    ];
    const badgeBatches = [
      { scanned: 200, changed: 3, unreadable: 1, remaining: 40 },
      { scanned: 40, changed: 1, unreadable: 0, remaining: 0 },
    ];
    let ownerReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith("/api/gallery/maintenance/creator-credit")) {
          credentialsSeen.push(init?.credentials);
          if (init?.method === "POST") {
            const payload = JSON.parse(String(init.body));
            applied.push(payload);
            return payload.id === "a2"
              ? Response.json({ error: "credit-conflict" }, { status: 409 })
              : Response.json({
                  id: payload.id,
                  revision: payload.revision + 1,
                });
          }
          creditUrls.push(url);
          return Response.json(creditPages.shift());
        }
        if (url === "/api/gallery/maintenance/netlist-badges") {
          credentialsSeen.push(init?.credentials);
          badgeBodies.push(JSON.parse(String(init?.body)));
          return Response.json(badgeBatches.shift());
        }
        if (url.startsWith("/api/gallery/stats"))
          return new Response(null, { status: 404 });
        ownerReads += 1;
        return Response.json({ authors: [author(5)] });
      }),
    );

    // Non-admin Owner sees AI-seat credit but not admin-only netlist-badges.
    act(() => root.render(<OwnerDataContent isAdmin={false} />));
    await settle();
    expect(
      container.querySelector('[data-testid="owner-data-ai-credit"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="owner-data-netlist-badges"]'),
    ).toBeNull();

    // Admin Owner sees both controls.
    act(() => root.render(<OwnerDataContent isAdmin />));
    await settle();

    const creditBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="owner-data-ai-credit"]',
    )!;
    // Same-tick double-click is ignored by the synchronous in-flight guard.
    act(() => {
      creditBtn.click();
      creditBtn.click();
    });
    await settle();
    await settle();
    await settle();

    expect(creditUrls).toEqual([
      "/api/gallery/maintenance/creator-credit",
      "/api/gallery/maintenance/creator-credit?after=u1",
    ]);
    expect(applied).toEqual([
      { id: "a1", revision: 3, action: "apply" },
      { id: "a2", revision: 7, action: "apply" },
    ]);
    expect(
      container.querySelector('[data-testid="owner-data-ai-credit-status"]')!
        .textContent,
    ).toBe("1 AI-seat credit applied · 1 conflict");

    const badgeBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="owner-data-netlist-badges"]',
    )!;
    act(() => badgeBtn.click());
    await settle();
    await settle();
    await settle();

    expect(badgeBodies).toEqual([{ limit: 200 }, { limit: 200 }]);
    expect(credentialsSeen.every((value) => value === "same-origin")).toBe(
      true,
    );
    expect(ownerReads).toBeGreaterThanOrEqual(3);
    expect(
      container.querySelector(
        '[data-testid="owner-data-netlist-badges-status"]',
      )!.textContent,
    ).toBe("240 netlist badges checked · 4 updated · 1 unreadable");
  });

  it("stops cleanly on repeated creator-credit cursors or malformed netlist-badges payloads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/gallery/maintenance/creator-credit")) {
          return Response.json({
            rows: [{ id: "a1", revision: 1, evidence: "seat" }],
            next: "a1",
          });
        }
        if (url === "/api/gallery/maintenance/netlist-badges") {
          return Response.json({ scanned: "bad" });
        }
        if (url.startsWith("/api/gallery/stats"))
          return new Response(null, { status: 404 });
        return Response.json({ authors: [author(5)] });
      }),
    );

    act(() => root.render(<OwnerDataContent isAdmin />));
    await settle();

    const creditBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="owner-data-ai-credit"]',
    )!;
    act(() => creditBtn.click());
    await settle();
    await settle();
    expect(
      container.querySelector('[data-testid="owner-data-ai-credit-status"]')!
        .textContent,
    ).toBe("AI-seat credit stopped — try again");
    expect(creditBtn.disabled).toBe(false);

    const badgeBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="owner-data-netlist-badges"]',
    )!;
    act(() => badgeBtn.click());
    await settle();
    await settle();
    expect(
      container.querySelector(
        '[data-testid="owner-data-netlist-badges-status"]',
      )!.textContent,
    ).toBe("Netlist badge refresh stopped — try again");
    expect(badgeBtn.disabled).toBe(false);
  });
});
