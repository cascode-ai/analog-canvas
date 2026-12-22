// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import UserComponentsLibrary from "./user-components-library";
import { clearComponentCatalogPages } from "./use-component-catalog";
import type { ComponentLibrarySummaryPage } from "./component-library-contract";
import { builtInSymbols } from "@icm/symbols";
import { componentLibraryHarness } from "../../../../../worker/component-library.test-support";

function page(
  names: string[],
  nextCursor: string | null = null,
  catalogRevision = 1,
): ComponentLibrarySummaryPage {
  return {
    entries: names.map((name, index) => ({
      id: name.startsWith("large")
        ? `large-entry-${index}`
        : `component-${name}`,
      name,
      revision: 1,
      authorId: "alice",
      author: "Alice",
      status: "shared",
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
      capability: "symbol-only",
      pinCount: 0,
      parameterCount: 0,
    })),
    nextCursor,
    catalogRevision,
  };
}
let root: Root;
let container: HTMLDivElement;
let summaries: (url: URL) => Promise<Response>;
let detail: () => Promise<Response>;
let reads: URL[];
const props = {
  onClose: () => {},
  onCreate: () => {},
  onEdit: () => {},
  onInsert: () => {},
};
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "showPopover", {
    configurable: true,
    value() {},
  });
  Object.defineProperty(HTMLElement.prototype, "hidePopover", {
    configurable: true,
    value() {},
  });
  vi.useFakeTimers();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Layout/preview intersection remains a browser obligation.
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/auth/me") return Response.json({ user: null });
      if (url.pathname === "/api/components") {
        reads.push(url);
        return summaries(url);
      }
      return detail();
    }),
  );
  clearComponentCatalogPages();
  reads = [];
  summaries = async () => Response.json(page(["old"]));
  detail = async () => Response.json({ error: "changed" }, { status: 409 });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete (HTMLElement.prototype as Partial<HTMLElement>).showPopover;
  delete (HTMLElement.prototype as Partial<HTMLElement>).hidePopover;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function render(open = true, query = "") {
  await act(async () =>
    root.render(
      <UserComponentsLibrary
        {...props}
        fold={{ open, query, toolsSlot: null, focusSearch() {} }}
        refresh={0}
      />,
    ),
  );
  await tick();
}
async function tick() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
}
function rows() {
  return container.querySelectorAll(".component-row");
}
function button(name: string) {
  const found = [...container.querySelectorAll("button")].find(
    (element) =>
      (element.getAttribute("aria-label") ?? element.textContent?.trim()) ===
      name,
  );
  expect(found, name).toBeDefined();
  return found!;
}
async function click(name: string) {
  await act(async () => button(name).click());
  await tick();
}

describe("User Components catalog wiring", () => {
  it.each(["reopening", "selection conflict"])(
    "resumes a buffered generation after %s without replacing visible cards early",
    async (trigger) => {
      await render();
      let fail = true;
      summaries = async (url) => {
        if (url.searchParams.has("cursor")) {
          if (fail) return Response.json({ error: "offline" }, { status: 503 });
          return Response.json(page(["last"], null, 2));
        }
        return Response.json(page(["new"], "tail", 2));
      };
      if (trigger === "reopening") {
        await render(false);
        await render();
      } else {
        await click("Actions for old");
        await click("Details");
      }
      expect(rows()).toHaveLength(1);
      expect(button("Place old")).toBeDefined();
      expect(container.querySelector('[aria-label="Place new"]')).toBeNull();
      expect(container.textContent).toContain("Couldn’t refresh components.");
      fail = false;
      await click("Try Again");
      expect(rows()).toHaveLength(2);
      expect(button("Place new")).toBeDefined();
      expect(button("Place last")).toBeDefined();
      expect(reads.map((url) => url.searchParams.get("cursor"))).toEqual([
        null,
        null,
        "tail",
        "tail",
      ]);
      expect(container.textContent).not.toContain("Try Again");
    },
  );
  it("resumes the retained page even when it exceeds the session cache byte limit", async () => {
    const large = page(
      Array.from({ length: 60 }, (_, i) => `large ${i} ${"x".repeat(18_000)}`),
      "tail",
    );
    let fail = true;
    summaries = async (url) => {
      if (!url.searchParams.has("cursor")) return Response.json(large);
      return fail
        ? Response.json({ error: "offline" }, { status: 503 })
        : Response.json(page(["last"]));
    };
    await render();
    expect(rows()).toHaveLength(60);
    fail = false;
    await click("Try Again");
    expect(rows()).toHaveLength(61);
    expect(reads.map((url) => url.searchParams.get("cursor"))).toEqual([
      null,
      "tail",
      "tail",
    ]);
  });
  it("retains cached cards on failed reopening and distinguishes a new failed query", async () => {
    await render();
    expect(rows(), container.textContent ?? "").toHaveLength(1);
    await render(false);
    vi.setSystemTime(Date.now() + 120_000);
    summaries = async () => {
      throw new Error("offline");
    };
    await render();
    expect(rows()).toHaveLength(1);
    expect(container.textContent).toContain("Couldn’t refresh components.");
    await render(true, "unmatched");
    expect(rows()).toHaveLength(0);
    expect(container.textContent).toContain(
      "Couldn’t load community components.",
    );
    await render(true, "");
    expect(rows()).toHaveLength(1);
    expect(container.textContent).toContain("Couldn’t refresh components.");
  });
});

describe("My library against the component library service", () => {
  it("finds a person's own components while their fold is closed, and closes it after the search", async () => {
    const library = componentLibraryHarness();
    const symbol = structuredClone(
      builtInSymbols.find((item) => item.id === "resistor")!,
    );
    await library(
      "PUT",
      "/private-bias",
      {
        definition: { symbol: { ...symbol, name: "Bias" } },
        revision: 0,
        visibility: "private",
      },
      "alice",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/auth/me")
          return Response.json({
            user: { id: "alice", displayName: "alice", isAdmin: false },
          });
        return library(
          init?.method ?? "GET",
          url.pathname.slice("/api/components".length) + url.search,
          undefined,
          "alice",
        );
      }),
    );
    const mine = () =>
      container.querySelector<HTMLDetailsElement>(
        '[data-testid="community-mine"]',
      )!;
    const search = async (query: string) => {
      await render(true, query);
      await tick();
      await tick();
    };
    await search("");
    expect(mine().open).toBe(false);
    await search("bias");
    expect(mine().open).toBe(true);
    expect(mine().querySelectorAll(".component-row")).toHaveLength(1);
    await search("nothing");
    expect(mine().open).toBe(false);
    await search("");
    expect(mine().open).toBe(false);
  });

  it("lists a private record only in My components and publishes it after confirmation", async () => {
    const library = componentLibraryHarness();
    const definition = (name: string, width: number) => {
      const symbol = structuredClone(
        builtInSymbols.find((item) => item.id === "resistor")!,
      );
      symbol.viewBox.width += width;
      return { symbol: { ...symbol, name } };
    };
    await library(
      "PUT",
      "/private-mine",
      { definition: definition("Mine", 0), revision: 0, visibility: "private" },
      "alice",
    );
    await library(
      "PUT",
      "/public-theirs",
      { definition: definition("Theirs", 1), revision: 0 },
      "bob",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/auth/me")
          return Response.json({
            user: { id: "alice", displayName: "alice", isAdmin: false },
          });
        return library(
          init?.method ?? "GET",
          url.pathname.slice("/api/components".length) + url.search,
          init?.body ? JSON.parse(String(init.body)) : undefined,
          "alice",
        );
      }),
    );
    await render();
    await tick();
    const mine = container.querySelector<HTMLDetailsElement>(
      '[data-testid="community-mine"]',
    )!;
    // Community rows: those outside the My components fold.
    const community = () =>
      [...container.querySelectorAll(".component-row-name")]
        .filter((name) => !mine.contains(name))
        .map((name) => name.textContent);
    expect(community()).toEqual(["Theirs"]);
    await act(async () => {
      mine.open = true;
      mine.dispatchEvent(new Event("toggle"));
    });
    await tick();
    await tick();
    const mineRows = () =>
      [...mine.querySelectorAll(".component-row")].map((row) =>
        row.textContent?.replace(/\s+/g, " "),
      );
    expect(mineRows()).toEqual([expect.stringContaining("Private")]);
    expect(mineRows()[0]).toContain("Mine");
    await click("Actions for Mine");
    await click("Publish Mine to Community");
    await click("Publish to Community");
    await tick();
    expect(container.textContent).toContain("Published to Community.");
    expect(
      (await (await library("GET", "/private-mine")).json()).entry,
    ).toMatchObject({ status: "shared", revision: 2 });
    await tick();
    expect(community().sort()).toEqual(["Mine", "Theirs"]);
    // Taken back, it leaves Community and shows where it went.
    await act(async () => {
      mine.open = false;
      mine.dispatchEvent(new Event("toggle"));
    });
    await click("Actions for Mine");
    await click("Make private");
    await tick();
    await tick();
    expect(container.textContent).toContain("Moved to My components.");
    expect(community()).toEqual(["Theirs"]);
    expect(mine.open).toBe(true);
    expect(mineRows()).toEqual([expect.stringContaining("Private")]);
  });

  it("shows a failed restore's reason without an error prefix", async () => {
    const library = componentLibraryHarness();
    const symbol = structuredClone(
      builtInSymbols.find((item) => item.id === "resistor")!,
    );
    await library(
      "PUT",
      "/public-mine",
      { definition: { symbol: { ...symbol, name: "Mine" } }, revision: 0 },
      "alice",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/auth/me")
          return Response.json({
            user: { id: "alice", displayName: "alice", isAdmin: false },
          });
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (body?.action === "restore")
          return Response.json({ error: "Restore refused" }, { status: 409 });
        return library(
          init?.method ?? "GET",
          url.pathname.slice("/api/components".length) + url.search,
          body,
          "alice",
        );
      }),
    );
    await render();
    await tick();
    await click("Actions for Mine");
    await click("Delete Mine from library");
    await click("Really delete");
    expect(container.textContent).toContain("Removed from library.");
    await click("Restore");
    expect(
      container.querySelector(".component-library-feedback span")?.textContent,
    ).toBe("Restore refused");
  });
});
