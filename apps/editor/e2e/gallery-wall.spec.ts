// Browsing the Gallery: the wall's landing, masonry, paging and links, its
// count, contributors and tile marks; quick filters, search and tags; and the
// editor's Gallery panel. The server filters and searches: those requests are
// module contracts (gallery-client, gallery-filters, gallery-feed and
// examples-panel tests), so the mocks here answer without filtering.

import { expect, test } from "./gallery-test.js";
import { test as localTest } from "@playwright/test";
import type { Locator, Page, Route } from "@playwright/test";
import { publicMeasurement } from "../../../worker/gallery-measurement";
import { galleryTagConcepts } from "../../../worker/gallery-tag-concepts";
import { classifyGalleryEntry } from "../src/gallery-concepts";
import { serializeProject } from "@icm/project-protocol";
import {
  awaitEditorReady,
  expectStatus,
  closeProjectInfo,
  openProjectInfo,
  placeResistors,
  openEditor,
  exampleProject,
  awaitTwoFrames,
} from "./editor-fixtures.js";
import {
  ENTRY,
  galleryListUrl,
  galleryResistorProject,
  mockGallery,
  mockGalleryApi,
  mockPreviews,
  mockProviders,
  sessionUser,
  signIn,
} from "./gallery-fixtures.js";

/** A plain wall tile with nothing but its id and name. */
const tile = (id: string, extra: object = {}) => ({
  id,
  name: `Circuit ${id}`,
  author: "tz",
  description: "",
  createdAt: "2026-08-22T10:00:00.000Z",
  schemaVersion: 23,
  ...extra,
});

async function holdScript(page: Page, url: string | RegExp) {
  const release = Promise.withResolvers<void>();
  let waiting = false;
  await page.route(url, async (route) => {
    waiting = true;
    await release.promise;
    await route.continue();
  });
  return {
    downloading: () => expect.poll(() => waiting).toBe(true),
    resume: release.resolve,
  };
}

test("a profile reads one overview before its page code arrives, keeps it on focus and rechecks a changed profile", async ({
  page,
}) => {
  const script = await holdScript(page, /\/portfolio-route-[\w-]+\.js$/);
  await mockPreviews(page);
  let reads = 0;
  await page.route("**/api/gallery/portfolio/kai_1?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("overview")).toBe("1");
    expect(query.get("offset")).toBe("0");
    if (++reads > 1) return route.fulfill({ status: reads === 2 ? 503 : 404 });
    return route.fulfill({
      json: {
        username: "kai_1",
        displayName: "Kai",
        pins: [],
        entries: [ENTRY],
        counts: { circuits: 1, reuses: 2, reviews: 3, fixes: 4 },
      },
    });
  });
  try {
    await page.goto("/@kai_1", { waitUntil: "commit" });
    await script.downloading();
    await expect.poll(() => reads).toBe(1);
  } finally {
    script.resume();
  }
  // One row of sections, each with its count; Insights only when offered.
  await expect(
    page
      .getByRole("navigation", { name: "Profile sections" })
      .getByRole("button"),
  ).toHaveText(["Circuits 1", "Contributions 9"]);
  await expect(page.locator(".portfolio-work")).toContainText(ENTRY.name);
  expect(reads).toBe(1);
  // Coming back to the tab is not a profile change: nothing blanks or reloads.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator(".portfolio-work")).toContainText(ENTRY.name);
  expect(reads).toBe(1);
  // A profile changed in another tab is read again. A failed read keeps
  // what is shown; only a profile that is gone clears it.
  const changed = () =>
    page.evaluate(() =>
      window.dispatchEvent(
        new StorageEvent("storage", { key: "gallery-profile-changed" }),
      ),
    );
  await changed();
  await expect.poll(() => reads).toBe(2);
  await expect(page.locator(".portfolio-work")).toContainText(ENTRY.name);
  await changed();
  await expect(page.getByText("Profile unavailable.")).toBeVisible();
  await expect(page.locator(".portfolio-work")).toHaveCount(0);
});

test("opening Contributors reads the first page while the dialog downloads", async ({
  page,
}) => {
  await mockPreviews(page);
  await page.route(galleryListUrl, (route) =>
    route.fulfill({
      json: {
        entries: [ENTRY],
        total: 1,
        authors: [{ author: ENTRY.author, count: 1 }],
        nextCursor: null,
      },
    }),
  );
  const script = await holdScript(page, "**/contributor-directory-*.js");
  let reads = 0;
  await page.route("**/api/gallery/contributors?*", (route) => {
    reads++;
    return route.fulfill({
      json: {
        total: 0,
        rows: [],
        metrics: ["circuits"],
        groups: ["people", "datasets"],
      },
    });
  });
  await page.goto("/");
  await page.getByTestId("gallery-count-panel").press("Enter");
  try {
    expect(reads).toBe(0);
    await page
      .getByRole("button", { name: "View all contributors" })
      .press("Enter");
    await script.downloading();
    await expect.poll(() => reads).toBe(1);
  } finally {
    script.resume();
  }
  const dialog = page.getByRole("dialog", { name: "All contributors" });
  await expect(dialog).toContainText("No matches");
  // The menu counts this view; the dialog says it counts everything.
  await expect(page.locator(".gallery-contributor-heading")).toContainText(
    "In this view",
  );
  await expect(dialog).toContainText("Whole Gallery, all time");
  // A group with no one in it is no tab.
  await expect(
    dialog.getByRole("button", { name: "AI", exact: true }),
  ).toHaveCount(0);
  expect(reads).toBe(1);
});

test("the contributor directory links sorted counts to evidence and keeps the search on return", async ({
  page,
}) => {
  await page.route(galleryListUrl, (r) =>
    r.fulfill({
      json: {
        entries: [ENTRY],
        nextCursor: null,
        total: 1,
        authors: [{ author: ENTRY.author, count: 1 }],
      },
    }),
  );
  await mockPreviews(page);
  const kai = {
    rank: 1,
    username: "kai_1",
    displayName: "Kai Lin",
    circuits: 1,
    reuses: 2,
    fixes: 3,
    reviews: 4,
  };
  const limits = new Set<string | null>();
  await page.route("**/api/gallery/contributors?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    limits.add(params.get("limit"));
    const group = params.get("group");
    const rows =
      group === "datasets"
        ? [
            {
              rank: 1,
              key: "analoggenie",
              name: "AnalogGenie",
              license: "MIT",
              homepage: "https://example.org/",
              circuits: 12,
            },
          ]
        : group === "ai"
          ? [
              {
                ...kai,
                displayName: "AI seat",
                username: "seat_1",
                reuses: 0,
                fixes: 0,
                reviews: 0,
              },
            ]
          : params.get("q") === "none"
            ? []
            : [kai];
    // AI seats have only circuits, so that group shows no other column.
    const metrics =
      group === "ai"
        ? ["circuits"]
        : ["circuits", "reuses", "fixes", "reviews"];
    return route.fulfill({ json: { rows, total: rows.length, metrics } });
  });
  await page.route("**/api/gallery/portfolio/kai_1?*", (route) =>
    route.fulfill({
      json: new URL(route.request().url()).searchParams.has("records")
        ? {
            reuses: [],
            fixes: [],
            reviews: [
              {
                id: ENTRY.id,
                name: ENTRY.name,
                recordId: "r1",
                author: "Li",
                kind: "issue",
                note: "",
                at: ENTRY.createdAt,
              },
            ],
          }
        : {
            username: kai.username,
            displayName: kai.displayName,
            pins: [],
            entries: [ENTRY],
            counts: { circuits: 1, reuses: 2, fixes: 3, reviews: 4 },
          },
    }),
  );
  await page.goto("/");
  await page.getByTestId("gallery-count-panel").press("Enter");
  await page
    .getByRole("button", { name: "View all contributors" })
    .press("Enter");
  const directory = page.getByRole("dialog", {
    name: "All contributors",
    exact: true,
  });
  const search = directory.getByRole("searchbox");
  await expect(search).toBeFocused();
  // Ten rows a page, which the dialog shows without scrolling.
  expect([...limits]).toEqual(["10"]);
  await expect(
    directory.getByRole("link", { name: "Kai Lin", exact: true }),
  ).toBeVisible();
  const height = async () => (await directory.boundingBox())?.height;
  const opened = await height();
  await search.fill("none");
  await expect(directory).toContainText("No matches");
  // A search or a new rank never resizes the dialog.
  expect(await height()).toBe(opened);
  await search.fill("Kai");
  const reviews = directory
    .getByRole("group", { name: "Rank by" })
    .getByRole("button", { name: "Reviews", exact: true });
  await reviews.click();
  await expect(reviews).toHaveAttribute("aria-pressed", "true");
  await expect(directory.locator('a[href="/@kai_1#reviews"]')).toHaveCount(1);
  expect(await height()).toBe(opened);
  // One number, the ranked credit; the others are words beneath the name.
  for (const key of ["circuits", "reuses", "fixes"])
    await expect(
      directory.locator('a[href="/@kai_1#' + key + '"]'),
    ).toHaveCount(0);
  await expect(directory.locator('a[href="/@kai_1#reviews"]')).toHaveCount(1);
  await expect(directory).toContainText(
    "@kai_1 · 1 circuit · 2 reuses · 3 fixes",
  );
  await directory
    .getByRole("link", { name: "4 reviews by Kai Lin" })
    .press("Enter");
  await expect(page).toHaveURL(/\/@kai_1#reviews$/);
  await expect(page.locator(".portfolio-records")).toContainText(
    "Reported an issue in " + ENTRY.name + " by Li",
  );
  await expect(
    page.getByRole("button", { name: "Reviews 4", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.goBack();
  await expect(search).toHaveValue("Kai");
  await expect(
    directory.getByRole("link", { name: "4 reviews by Kai Lin" }),
  ).toBeFocused();
  await page.setViewportSize({ width: 375, height: 760 });
  await directory.getByRole("button", { name: "AI", exact: true }).click();
  await expect(
    directory.getByRole("link", { name: "AI seat", exact: true }),
  ).toBeVisible();
  await expect(directory).toContainText("@seat_1");
  // Seats have only circuits: nothing else to rank by.
  await expect(directory.getByRole("group", { name: "Rank by" })).toHaveCount(
    0,
  );
  await directory
    .getByRole("button", { name: "Datasets", exact: true })
    .click();
  await expect(
    directory.getByRole("link", { name: "AnalogGenie", exact: true }),
  ).toHaveAttribute("href", "/?source=analoggenie&tier=all");
  await expect(directory).toContainText("MIT");
  await expect(directory).not.toContainText("Reviews");
  const dataset = directory.getByRole("link", {
    name: "AnalogGenie",
    exact: true,
  });
  await dataset.press("Enter");
  await page.waitForURL(/source=analoggenie/);
  await page.goBack();
  await expect(dataset).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(directory).toHaveCount(0);
  await expect(page.getByTestId("gallery-count-panel")).toBeFocused();
});
test("a restored contributor directory keeps the selected row through profile rechecks", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.route(galleryListUrl, (r) =>
    r.fulfill({
      json: {
        entries: [ENTRY],
        nextCursor: null,
        total: 1,
        authors: [{ author: ENTRY.author, count: 1 }],
      },
    }),
  );
  await mockPreviews(page);
  const rows = Array.from({ length: 25 }, (_, i) => ({
    rank: i + 1,
    displayName: "Author " + i,
    username: "maker-" + i,
    circuits: 1,
    reuses: 0,
    fixes: 0,
    reviews: 0,
  }));
  await page.route("**/api/gallery/contributors?*", (r) =>
    r.fulfill({ json: { rows, total: rows.length } }),
  );
  await page.goto("/?contributors=people");
  const link = page.getByRole("link", {
    name: "1 circuit by Author 24",
    exact: true,
  });
  // Retain this document as when the link opens in another tab.
  await link.evaluate((el) =>
    el.addEventListener("click", (event) => event.preventDefault(), {
      once: true,
    }),
  );
  await link.press("Enter");
  await expect(page).toHaveURL(/record=/);
  rows.reverse().forEach((row, i) => {
    row.rank = i + 1;
  });
  const refreshed = page.waitForResponse("**/api/gallery/contributors?*");
  await page.evaluate(() =>
    window.dispatchEvent(
      new StorageEvent("storage", { key: "gallery-profile-changed" }),
    ),
  );
  await refreshed;
  await expect(link).toBeFocused();
  await expect(link).toBeInViewport();
  rows.shift();
  const removed = page.waitForResponse("**/api/gallery/contributors?*");
  await page.evaluate(() =>
    window.dispatchEvent(
      new StorageEvent("storage", { key: "gallery-profile-changed" }),
    ),
  );
  await removed;
  await expect(link).toHaveCount(0);
  await expect(page.getByLabel("Search contributors")).toBeFocused();
});
test("a pending bookmark save does not replace a later remove after refresh", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  let kept = false;
  const writes: {
    key: string;
    body: { saved: boolean; expectedVersion: string | null };
  }[] = [];
  await page.route("**/api/gallery/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/comparisons"))
      return route.fulfill({
        json: {
          comparisons: path.includes("analoggenie")
            ? [
                {
                  id: "ag-1",
                  name: "Bookmark circuit",
                  verdict: "match",
                  category: "",
                  detail: "",
                  reason: "",
                  families: ["MOS"],
                  components: 6,
                  previewRevision: "p",
                  figureRevision: "f",
                },
              ]
            : [],
        },
      });
    if (path.endsWith("/bookmarks"))
      return route.fulfill({
        json: {
          ids: kept ? ["ag-1"] : [],
          versions: kept ? { "ag-1": "1:cn" } : {},
        },
      });
    if (path === "/api/gallery/ag-1/bookmark") {
      const body = route.request().postDataJSON();
      writes.push({ key: route.request().headers()["idempotency-key"]!, body });
      if (body.saved) {
        kept = true;
        return route.fulfill({
          status: 503,
          json: { error: "response-unconfirmed" },
        });
      }
      kept = false;
      return route.fulfill({ json: { saved: false, version: "2:cn" } });
    }
    if (path.includes("preview") || path.includes("figure"))
      return route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      });
    return route.fulfill({ json: {} });
  });
  await page.goto("/datasets");
  const save = page.getByTitle("Save for reference", { exact: true });
  await save.click();
  await expect(
    page.getByRole("status").filter({ hasText: "It could not be saved." }),
  ).toBeVisible();
  await save.click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1]).toEqual(writes[0]);
  await page.reload();
  await page.getByTitle("Remove from Saved", { exact: true }).click();
  await expect.poll(() => writes.length).toBe(3);
  expect(writes[2]!.key).not.toBe(writes[0]!.key);
  expect(writes[2]!.body).toMatchObject({
    saved: false,
    expectedVersion: "1:cn",
  });
  await expect(
    page.getByTitle("Save for reference", { exact: true }),
  ).toHaveAttribute("aria-pressed", "false");
});

/** Answer each list request with what `answer` makes of its address
 * (nothing leaves it open), and every preview with a blank drawing. */
async function serveWall(
  page: Page,
  answer: (url: URL) => object | undefined,
): Promise<void> {
  await page.route(galleryListUrl, (route) => {
    const json = answer(new URL(route.request().url()));
    if (json) return route.fulfill({ json });
  });
  await mockPreviews(page);
}

/** The address of ENTRY's wall preview at this revision. */
const previewSrc = (revision: string) =>
  `/api/gallery/${ENTRY.id}/preview.svg?v=${revision}&render=formula-label-v5`;

test("Shelf defers Gallery reads until its tab is opened", async ({ page }) => {
  const reads: string[] = [];
  await signIn(page, sessionUser());
  await page.route("**/api/projects*", (route) =>
    route.fulfill({ json: { projects: [] } }),
  );
  await page.route("**/api/gallery**", (route) => {
    const url = new URL(route.request().url());
    reads.push(url.pathname);
    return route.fulfill({
      json: url.pathname.endsWith("/sources")
        ? { sources: [] }
        : url.pathname.endsWith("/tags")
          ? { tags: [], groups: [] }
          : { entries: [ENTRY], nextCursor: null, total: 1 },
    });
  });
  await page.goto("/?view=shelf");
  await expect(page.getByTestId("gallery-view-shelf")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("gallery-view-gallery")).toBeVisible();
  await awaitTwoFrames(page);
  expect(reads).toEqual([]);
  await page.getByTestId("gallery-view-gallery").click();
  await expect(page.getByTestId(`gallery-tile-${ENTRY.id}`)).toBeVisible();
  // The first page and the pinned circuits above it (#2758), once each.
  expect(reads.filter((path) => path === "/api/gallery")).toHaveLength(2);
});

test("leaving Gallery before its landing feed answers does not warm hidden previews", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await page.route("**/api/projects*", (route) =>
    route.fulfill({ json: { projects: [] } }),
  );
  await page.route("**/api/gallery/tags*", (route) =>
    route.fulfill({ json: { tags: [] } }),
  );
  // The first page and the pinned circuits above it (#2758), held.
  const held: Route[] = [];
  await page.route(galleryListUrl, (route) => {
    held.push(route);
  });
  const previews: string[] = [];
  await page.route("**/api/gallery/*/preview.svg*", (route) => {
    previews.push(route.request().url());
    return route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
    });
  });
  await page.goto("/");
  await expect.poll(() => held.length).toBe(2);
  await page.getByTestId("gallery-view-shelf").click();
  await expect(page).toHaveURL(/view=shelf/);
  const answered = Promise.all(
    held.map((route) =>
      page.waitForResponse((r) => r.url() === route.request().url()),
    ),
  );
  for (const route of held)
    await route.fulfill({
      json: { entries: [ENTRY], nextCursor: null, total: 1 },
    });
  for (const response of await answered) await response.finished();
  await awaitTwoFrames(page);
  expect(previews).toEqual([]);
});
test("an open Gallery switches to a newly published preview revision", async ({
  page,
}) => {
  let previewRevision = "revision-0";
  let listRequests = 0;
  await serveWall(page, () => {
    listRequests += 1;
    return { entries: [{ ...ENTRY, previewRevision }], nextCursor: null };
  });

  await page.goto("/");
  const image = page.getByTestId(`gallery-tile-${ENTRY.id}`).locator("img");
  await expect(image).toHaveAttribute("src", previewSrc("revision-0"));

  previewRevision = "revision-1";
  await page.evaluate(() => {
    const channel = new BroadcastChannel("analog-canvas-gallery-change-v1");
    channel.postMessage({
      type: "gallery-changed",
      sourceId: "editor-tab",
      entryId: "g-ring",
      previewRevision: "revision-1",
    });
    channel.close();
  });

  await expect(image).toHaveAttribute("src", previewSrc("revision-1"));
  expect(listRequests).toBeGreaterThanOrEqual(2);
});
test("the feed pages through the cursor as the sentinel comes into view", async ({
  page,
}) => {
  const listRequests: string[] = [];
  await page.route("**/api/gallery/sources", (route) =>
    route.fulfill({
      json: {
        sources: [{ key: "analoggenie", name: "AnalogGenie", count: 35 }],
      },
    }),
  );
  await serveWall(page, (url) => {
    // The pinned circuits above the wall (#2758) are no page of it.
    if (url.searchParams.has("pinned"))
      return { entries: [], nextCursor: null };
    listRequests.push(url.search);
    const second = url.searchParams.get("cursor") === "c1";
    const ids = second ? ["p2-a", "p2-b"] : ["p1-a", "p1-b", "p1-c"];
    return {
      entries: ids.map((id) => tile(id)),
      nextCursor: second ? null : "c1",
      ...(!second
        ? {
            total: 40,
            authors: [{ author: "tz", count: 5 }],
            sources: { analoggenie: 35 },
            filterCounts: {
              attention: 0,
              liked: 0,
              netlistable: 30,
              withoutNetlist: 10,
              ai: 0,
              human: 5,
              datasets: 35,
            },
          }
        : {}),
    };
  });

  await page.goto("/");
  await expect(page.getByTestId("gallery-tile-p1-a")).toBeVisible();
  // The short first page leaves the sentinel visible, so page two loads
  // without any user scrolling and the cursor chain ends. (StrictMode
  // double-mounts the initial effect in dev, so the plain request may
  // fire twice; the cursor page must load exactly once.)
  await expect(page.getByTestId("gallery-tile-p2-b")).toBeVisible();
  await expect(page.getByTestId("gallery-count-panel")).toContainText(
    "40 circuits",
  );
  await page.getByTestId("gallery-count-panel").click();
  await expect(
    page.getByTestId("gallery-contributor-dataset-analoggenie"),
  ).toContainText("35 circuits");
  await expect(
    page
      .getByRole("listitem")
      .filter({
        has: page.getByRole("button", {
          name: "View tz's gallery",
          exact: true,
        }),
      })
      .locator(".gallery-contributor-count"),
  ).toHaveText("5 circuits");
  const cursors = listRequests.map((query) =>
    new URLSearchParams(query).get("cursor"),
  );
  expect(cursors.filter((cursor) => cursor === "c1")).toHaveLength(1);
  expect(cursors.every((cursor) => cursor === null || cursor === "c1")).toBe(
    true,
  );
  // Every page reads the same shuffle (#1615), so none repeats or skips.
  const seeds = new Set(
    listRequests.map((query) => new URLSearchParams(query).get("seed")),
  );
  expect([...seeds]).toEqual([expect.stringMatching(/^[a-z0-9]{1,16}$/u)]);
});

test("a next page that fails says why and loads on Retry (2026-10-23)", async ({
  page,
}) => {
  await serveWall(page, (url) => {
    const second = url.searchParams.get("cursor") === "c1";
    return {
      entries: (second ? ["p2-a"] : ["p1-a"]).map((id) => tile(id)),
      nextCursor: second ? null : "c1",
    };
  });
  let refuse = true;
  await page.route(galleryListUrl, (route) =>
    refuse && new URL(route.request().url()).searchParams.get("cursor") === "c1"
      ? route.fulfill({
          status: 429,
          headers: { "retry-after": "60" },
          json: { error: "too-many-requests", retryAfterSeconds: 60 },
        })
      : route.fallback(),
  );

  await page.goto("/");
  const failed = page.getByTestId("gallery-more-failed");
  await expect(failed).toContainText(
    "Too many requests. Wait 60 seconds and try again.",
  );
  await expect(page.getByTestId("gallery-tile-p1-a")).toBeVisible();
  refuse = false;
  await failed.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByTestId("gallery-tile-p2-a")).toBeVisible();
  await expect(failed).toHaveCount(0);
});

test("Gallery and Review show all three navigation tabs at 354px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 354, height: 740 });
  await serveWall(page, () => ({
    entries: [tile("narrow")],
    nextCursor: null,
  }));
  await page.goto("/");
  const tabs = page.getByRole("tablist", { name: "Circuits" });
  for (const path of ["/", "/review"]) {
    await expect(page).toHaveURL(new RegExp(`${path}$`, "u"));
    for (const name of ["Community gallery", "Review", "My shelf"]) {
      const tab = tabs.getByRole("tab", { name, exact: true });
      await expect(tab).toBeInViewport({ ratio: 1 });
      const [strip, bounds] = await Promise.all([
        tabs.boundingBox(),
        tab.boundingBox(),
      ]);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(
        strip!.x + strip!.width + 1,
      );
    }
    if (path === "/") await tabs.getByRole("tab", { name: "Review" }).click();
  }
});

test("the feed scrolls inside its shell despite the locked app root", async ({
  page,
}) => {
  await page.setViewportSize({ width: 520, height: 420 });
  const entries = Array.from({ length: 8 }, (_, index) => tile(`s-${index}`));
  await serveWall(page, () => ({ entries, nextCursor: null }));

  await page.goto("/");
  await expect(page.getByTestId("gallery-tile-s-0")).toBeVisible();

  // Narrow viewports hide the credit group to stay one row down to phone widths.
  // The rows below keep their relative geometry and the white search panel meets
  // the open tab.
  const rows = () =>
    page.evaluate(() =>
      [
        ".gallery-chrome",
        ".gallery-view-tabs",
        ".gallery-view-tab",
        ".gallery-search-input",
        ".gallery-sidebar-slot",
      ].map((selector) => {
        const box = document.querySelector(selector)!.getBoundingClientRect();
        return selector === ".gallery-sidebar-slot"
          ? [Math.round(box.top)]
          : [Math.round(box.top), Math.round(box.height)];
      }),
    );
  await page.setViewportSize({ width: 1200, height: 420 });
  const wide = await rows();
  expect(wide[0]![1]).toBe(44);
  for (const width of [700, 621, 620, 480, 401]) {
    await page.setViewportSize({ width, height: 420 });
    const [header, ...below] = await rows();
    expect(header![0]).toBe(0);
    expect(header![1]).toBeLessThanOrEqual(100);
    for (const link of [
      "gallery-report-bug",
      "gallery-report-bug-email",
      "gallery-repository-link",
    ])
      await expect(page.getByTestId(link)).toBeInViewport({ ratio: 1 });
    if (width > 691) {
      await expect(page.getByTestId("gallery-analytics")).toBeInViewport({
        ratio: 1,
      });
      await expect(
        page.getByRole("link", { name: "TokenZhang" }),
      ).toBeInViewport({ ratio: 1 });
    } else {
      await expect(page.locator(".gallery-credit-group")).toBeHidden();
      if (width > 560) expect(header![1]).toBe(44);
    }
    const delta = header![1]! - wide[0]![1]!;
    expect(below, `at ${width}px`).toEqual(
      wide.slice(1).map(([top, ...rest]) => [top! + delta, ...rest]),
    );
  }
  await page.setViewportSize({ width: 700, height: 420 });
  await page.locator(".gallery-shell").evaluate((shell) => {
    shell.scrollTop = 240;
  });
  const sidebar = page.getByTestId("gallery-tag-sidebar");
  await expect
    .poll(async () => (await sidebar.boundingBox())!.y)
    .toBeGreaterThanOrEqual(
      (await page.locator(".gallery-chrome").boundingBox())!.height,
    );
  await sidebar.locator("button:visible").first().click({ trial: true });
  await page.setViewportSize({ width: 520, height: 420 });

  const scrolled = await page.locator(".gallery-shell").evaluate((shell) => {
    shell.scrollTop = 9999;
    return {
      overflowY: getComputedStyle(shell).overflowY,
      scrollable: shell.scrollHeight > shell.clientHeight,
      scrollTop: shell.scrollTop,
    };
  });
  expect(scrolled.overflowY).toBe("auto");
  expect(scrolled.scrollable).toBe(true);
  expect(scrolled.scrollTop).toBeGreaterThan(0);
});

function wallCardIds(page: Page) {
  return page
    .locator(".masonry-item .gallery-tile")
    .evaluateAll((tiles) =>
      tiles.map((tile) =>
        tile.getAttribute("data-testid")?.replace(/^gallery-tile-/u, ""),
      ),
    );
}

for (const width of [1280, 390]) {
  test(`a pin from another device leaves loaded pages in their ordinary positions at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 700 : 430 });
    const cursors: string[] = [];
    let pinned = false;
    let failDetail = false;
    let details = 0;
    const reading = (id: string) =>
      tile(
        id,
        pinned && id === "e" ? { pinnedAt: "2026-12-05T10:00:00Z" } : {},
      );
    await serveWall(page, (url) => {
      if (url.searchParams.has("pinned"))
        return { entries: pinned ? [reading("e")] : [], nextCursor: null };
      const cursor = url.searchParams.get("cursor");
      if (cursor) cursors.push(cursor);
      const [ids, nextCursor] =
        cursor === "after-c"
          ? [["d", "e", "f"], "after-f"]
          : cursor === "after-f"
            ? [["g", "h"], null]
            : [["a", "b", "c"], "after-c"];
      return { entries: ids.map(reading), nextCursor, total: 8 };
    });
    await page.route(
      (url) =>
        url.pathname === "/api/gallery/e" && url.searchParams.has("summary"),
      (route) => {
        details++;
        if (failDetail) {
          failDetail = false;
          return route.fulfill({ status: 503, json: { error: "unavailable" } });
        }
        return route.fulfill({
          json: { entry: reading("e"), status: "public" },
        });
      },
    );
    const order = () => wallCardIds(page);
    const activate = () =>
      page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
    await page.goto("/");
    await page.getByTestId("gallery-tile-c").scrollIntoViewIfNeeded();
    await expect.poll(order).toEqual(["a", "b", "c", "d", "e", "f"]);
    pinned = true;
    await activate();
    await expect.poll(order).toEqual(["e", "a", "b", "c", "d", "f"]);
    await page.getByTestId("gallery-sentinel").scrollIntoViewIfNeeded();
    await expect.poll(order).toEqual(["e", "a", "b", "c", "d", "f", "g", "h"]);

    pinned = false;
    await activate();
    await expect.poll(order).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
    expect(cursors).toEqual(["after-c", "after-f"]);

    // This time E already carries a pin when its own ordinary page loads.
    pinned = true;
    await page.goto("/");
    await page.getByTestId("gallery-sentinel").scrollIntoViewIfNeeded();
    await expect
      .poll(async () => (await order()).slice(0, 6))
      .toEqual(["e", "a", "b", "c", "d", "f"]);
    const pin = page
      .getByTestId("gallery-tile-e")
      .getByRole("img", { name: "Pinned" });
    await expect(pin).toBeVisible();
    pinned = false;
    const previousDetails = details;
    failDetail = true;
    await activate();
    await expect
      .poll(async () => (await order()).slice(0, 6))
      .toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(details).toBe(previousDetails + 1);
    await activate();
    await expect(pin).toHaveCount(0);
    expect(details).toBe(previousDetails + 2);
  });

  test(`a deep link follows the six returned pins, ahead of the seventh pinned ordinary card at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 740 });
    const pins = Array.from({ length: 7 }, (_, index) =>
      tile(`pin-${index + 1}`, {
        pinnedAt: `2026-12-0${7 - index}T10:00:00Z`,
      }),
    );
    const order = () => wallCardIds(page);
    await serveWall(page, (url) => ({
      entries: url.searchParams.has("pinned")
        ? pins.slice(0, 6)
        : [pins[6], tile("a"), ...pins.slice(0, 6)],
      nextCursor: null,
    }));
    let removed = false;
    for (const entry of [tile("x"), pins[3]!]) {
      await page.route(
        (url) => url.pathname === `/api/gallery/${entry.id}`,
        (route) =>
          removed && entry.id === "x"
            ? route.fulfill({ status: 404, json: { error: "not-found" } })
            : route.fulfill({ json: { entry, status: "public" } }),
      );
    }
    await page.goto("/?entry=x");
    await expect
      .poll(order)
      .toEqual([
        "pin-1",
        "pin-2",
        "pin-3",
        "pin-4",
        "pin-5",
        "pin-6",
        "x",
        "pin-7",
        "a",
      ]);
    removed = true;
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await expect.poll(order).toEqual([...pins.map(({ id }) => id), "a"]);
    await page.goto("/?entry=pin-4");
    await expect(
      page.getByTestId("gallery-tile-pin-4").locator("xpath=.."),
    ).toHaveClass(/is-linked/u);
    await expect.poll(order).toEqual([...pins.map(({ id }) => id), "a"]);
  });

  test(`a late pinned reply cannot reappear after another filter answers at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 850 });
    let releaseHumanHead: (() => void) | undefined;
    await mockPreviews(page);
    await page.route(galleryListUrl, async (route) => {
      const params = new URL(route.request().url()).searchParams;
      const filter = params.get("ai");
      const pinned = params.has("pinned");
      if (filter === "0" && pinned)
        await new Promise<void>((resolve) => {
          releaseHumanHead = resolve;
        });
      const group = filter === "0" ? "human" : filter === "1" ? "ai" : "all";
      return route.fulfill({
        json: {
          entries: pinned
            ? [tile(`${group}-head`, { pinnedAt: "2026-12-05T10:00:00Z" })]
            : [tile(`${group}-ordinary`)],
          nextCursor: null,
        },
      });
    });
    await page.goto("/");
    await expect(page.getByTestId("gallery-tile-all-head")).toBeVisible();
    if (width === 390)
      await page.getByRole("button", { name: "Search & filters" }).click();
    await page.getByRole("button", { name: "Human", exact: true }).click();
    await expect.poll(() => typeof releaseHumanHead).toBe("function");
    await expect(page.getByTestId("gallery-tile-all-head")).toHaveCount(0);
    await page.getByRole("button", { name: "AI", exact: true }).click();
    await expect(page.getByTestId("gallery-tile-ai-head")).toBeVisible();
    const lateReply = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/api/gallery" &&
        url.searchParams.get("ai") === "0" &&
        url.searchParams.has("pinned")
      );
    });
    releaseHumanHead?.();
    await lateReply;
    await awaitTwoFrames(page);
    await expect(page.getByTestId("gallery-tile-human-head")).toHaveCount(0);
    await expect(page.getByTestId("gallery-tile-ai-head")).toBeVisible();
  });
}

test("returning to an unanswered landing query starts a fresh head request", async ({
  page,
}) => {
  let allHeads = 0;
  const landing = Promise.withResolvers<void>();
  const filtered = Promise.withResolvers<void>();
  let filterStarted = false;
  await mockPreviews(page);
  await page.route(galleryListUrl, async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has("pinned"))
      return route.fulfill({
        json: { entries: [tile("ordinary")], nextCursor: null },
      });
    const initial = !params.has("ai") && allHeads++ === 0;
    if (initial) await landing.promise;
    if (params.has("ai")) {
      filterStarted = true;
      await filtered.promise;
    }
    return route.fulfill({
      json: {
        entries: [
          tile(initial ? "old-head" : "fresh-head", {
            pinnedAt: "2026-12-05T10:00:00Z",
          }),
        ],
        nextCursor: null,
      },
    });
  });
  await page.goto("/");
  await expect.poll(() => allHeads).toBe(1);
  const filter = page.getByRole("button", { name: "AI", exact: true });
  await filter.click();
  await expect.poll(() => filterStarted).toBe(true);
  await filter.click();
  await expect(page.getByTestId("gallery-tile-fresh-head")).toBeVisible();
  landing.resolve();
  filtered.resolve();
  await awaitTwoFrames(page);
  await expect(page.getByTestId("gallery-tile-old-head")).toHaveCount(0);
});

test("a View in Gallery link shows its circuit at once, centres it and rings it", async ({
  page,
}) => {
  // An updated circuit sits deep in a wall taller than the window, here on
  // page two. The wall looks it up by its id and shows it first, without
  // paging down to it: page two never answers. The tile must stay in view
  // after masonry has settled.
  await page.setViewportSize({ width: 520, height: 420 });
  const first = Array.from({ length: 10 }, (_, index) => `a-${index}`);
  let pinFirst = false;
  await serveWall(page, (url) => {
    // Page two is never delivered: finding the circuit must not need it.
    if (url.searchParams.get("cursor")) return;
    const entries = first.map((id, i) => ({
      ...tile(id),
      ...(pinFirst && i === 0 ? { pinnedAt: "2026-12-05T10:00:00.000Z" } : {}),
    }));
    return url.searchParams.has("pinned")
      ? {
          entries: entries.filter((entry) => "pinnedAt" in entry),
          nextCursor: null,
        }
      : { entries, nextCursor: "c1" };
  });
  // A link asks for the tile alone (`?summary=1`).
  for (const id of ["b-7", "a-3"])
    await page.route(
      (url) => url.pathname === `/api/gallery/${id}`,
      (route) => route.fulfill({ json: { entry: tile(id), status: "public" } }),
    );
  await page.route(
    (url) => url.pathname === "/api/gallery/gone",
    (route) => route.fulfill({ status: 404, json: { error: "not-found" } }),
  );

  await page.goto("/?entry=b-7");
  const linked = page.getByTestId("gallery-tile-b-7");
  await expect(linked).toBeInViewport();
  await expect(linked.locator("xpath=..")).toHaveClass(/is-linked/u);
  await expect(
    page.locator('[data-testid^="gallery-tile-"]').first(),
  ).toHaveAttribute("data-testid", "gallery-tile-b-7");
  pinFirst = true;
  await page.route("**/api/gallery/b-7/like/intent", (route) =>
    route.fulfill({
      json: {
        entryId: "b-7",
        commandId: route.request().headers()["idempotency-key"],
      },
    }),
  );
  await signIn(page, sessionUser({ id: "gallery-admin", isAdmin: true }));
  await page.route("**/api/gallery/b-7/like", (route) =>
    route.fulfill({ json: { likes: 3, likedByViewer: true } }),
  );
  await page.route("**/api/gallery/b-7/presentation", (route) =>
    route.fulfill({ json: { id: "b-7", status: "public" } }),
  );
  await page.goto("/?entry=b-7");
  await expect(linked).toBeInViewport();
  await expect(
    page.locator(".masonry-item .gallery-tile").first(),
  ).toHaveAttribute("data-testid", "gallery-tile-a-0");
  const like = page.getByTestId("gallery-like-b-7");
  await like.click();
  await expect(like).toContainText("3");
  const menu = page.getByTestId("gallery-owner-menu-b-7");
  await menu.locator("summary").click();
  await menu.getByRole("button", { name: "Highlight", exact: true }).click();
  // Its link ring stands inside the foil edge; the mark is on the card.
  await expect(linked).toHaveAttribute("data-highlighted", "true");
  await expect(like).toContainText("3");
  // The link has done its work; a refresh does not seek again.
  await expect(page).toHaveURL(/\/$/u);
  await page.waitForTimeout(800);
  await expect(linked).toBeInViewport();

  // A circuit the first page holds moves up too, first after the pinned
  // ones, and leaves its own place (#2758).
  await page.goto("/?entry=a-3");
  await expect(
    page.getByTestId("gallery-tile-a-3").locator("xpath=.."),
  ).toHaveClass(/is-linked/u);
  await expect
    .poll(() =>
      page
        .locator(".masonry-item .gallery-tile")
        .evaluateAll((tiles) =>
          tiles.map((tile) => tile.getAttribute("data-testid")),
        ),
    )
    .toEqual(
      [
        "a-0",
        "a-3",
        "a-1",
        "a-2",
        "a-4",
        "a-5",
        "a-6",
        "a-7",
        "a-8",
        "a-9",
      ].map((id) => `gallery-tile-${id}`),
    );

  await page.route(
    (url) => url.pathname === "/api/gallery/gone",
    (route) => route.fulfill({ status: 404, json: { error: "not-found" } }),
  );
  await page.goto("/?entry=gone");
  await expect(page.getByTestId("gallery-focus-missing")).toHaveText(
    "That circuit is not on the wall. It may have been removed.",
  );
});

test.describe("in a Chinese browser", () => {
  test.use({ locale: "zh-CN", timezoneId: "Asia/Shanghai" });

  test("a card's date reads in English, and a first tag wider than its row shows alone, cut short (#2758)", async ({
    page,
  }) => {
    const year = new Date().getFullYear();
    await serveWall(page, (url) =>
      url.searchParams.has("pinned")
        ? { entries: [], nextCursor: null }
        : {
            entries: [
              tile("recent", {
                createdAt: `${year}-11-11T04:00:00.000Z`,
                tags: ["transimpedance amplifier", "sar"],
              }),
              tile("older", { createdAt: "2025-11-11T04:00:00.000Z" }),
            ],
            nextCursor: null,
          },
    );
    await page.goto("/");
    const meta = (id: string) =>
      page.getByTestId(`gallery-tile-${id}`).locator(".gallery-tile-meta");
    await expect(meta("recent")).toContainText("Nov 11");
    await expect(meta("recent")).not.toContainText(`${year}`);
    await expect(meta("older")).toContainText("Nov 11, 2025");

    // A column narrower than the family's tag: the family shows, cut short,
    // rather than the implementation beside it.
    await page.addStyleTag({
      content:
        '[data-testid="gallery-tile-recent"] .gallery-tile-tags { max-width: 80px; }',
    });
    const shown = page
      .getByTestId("gallery-tile-recent")
      .locator(".gallery-tile-tag[data-fits]");
    await expect(shown).toHaveCount(1);
    await expect(shown).toHaveAttribute(
      "data-testid",
      "gallery-tile-tag-recent-transimpedance-amplifier",
    );
    expect(
      await shown.evaluate((chip) => [
        chip.scrollWidth > chip.clientWidth,
        getComputedStyle(chip).textOverflow,
        chip.getBoundingClientRect().right <=
          chip.parentElement!.getBoundingClientRect().right + 0.5,
      ]),
    ).toEqual([true, "ellipsis", true]);
  });
});

test("a Gallery link opened again selects its own tab and keeps a changed copy", async ({
  page,
}) => {
  // The decisions themselves (current version, untouched copy) are the
  // gallery-example-commands "a browser tab returning to a Gallery link"
  // tests; this proves the address picks the right tab.
  const id = "g-return";
  let stored = galleryResistorProject("1k", 2);
  let reads = 0;
  await signIn(page, sessionUser({ displayName: "Reader" }));
  await page.route(`**/api/gallery/${id}`, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    reads += 1;
    return route.fulfill({
      json: {
        entry: { id, name: "Return Visit", author: "tz", tags: [] },
        projectText: serializeProject(stored),
      },
    });
  });
  page.on("dialog", (dialog) => dialog.accept());
  const count = page.getByTestId("active-instance-count");

  await openEditor(page, `/g/${id}`);
  await expectStatus(page, "Opened gallery circuit: Return Visit");
  await expect(count).toHaveText("2");
  // A copy the reader has changed stays theirs when the entry changes too.
  await page.getByTestId("hit-R1").click();
  await page.keyboard.press("Delete");
  await expect(count).toHaveText("1");
  stored = galleryResistorProject("1k", 3);
  const readsBefore = reads;
  // The linked tab may be inactive when the reader visits the wall. The URL
  // must select that tab, not leave the unrelated active draft on top.
  await page
    .getByRole("button", { name: "New project tab", exact: true })
    .click();
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect(count).toHaveText("0");
  await page.goto("/");
  await openEditor(page, `/g/${id}`);
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect(page.getByRole("tab", { name: /Resistors$/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(count).toHaveText("1");
  await page.waitForLoadState("networkidle");
  expect(reads).toBe(readsBefore);
});

test("the wall count ranks contributors over every page, opens each author's wall and follows a search", async ({
  page,
}) => {
  const alice = [
    { ...ENTRY, id: "alice-2", name: "Alice OTA", author: "Alice" },
    { ...ENTRY, id: "alice-1", name: "Alice Bandgap", author: "Alice" },
  ];
  // The server counts contributors over the whole filtered wall, of which
  // only the first card has loaded; older pages answer when the test says.
  let pending: Route | undefined;
  await page.route(galleryListUrl, (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("cursor")) {
      // Search invalidates the old feed's cursor request. Wait for the new
      // query's page, not the earlier sentinel request that can race the debounce.
      if (url.searchParams.get("q") === "Bob") pending = route;
      return;
    }
    const byAlice = url.searchParams.get("author") === "Alice";
    return route.fulfill({
      json: byAlice
        ? { entries: alice, total: 2, nextCursor: null }
        : {
            entries: [alice[0]],
            total: 3,
            nextCursor: "next",
            authors: [
              { author: "Alice", count: 2 },
              { author: "Bob", count: 1 },
            ],
          },
    });
  });
  let globalRequests = 0;
  await page.route("**/api/gallery/authors", (route) => {
    globalRequests++;
    return route.fulfill({ json: { authors: [] } });
  });
  const tagQueries: string[] = [];
  await page.route(
    (url) => url.pathname === "/api/gallery/tags",
    (route) => {
      tagQueries.push(new URL(route.request().url()).search);
      return route.fulfill({ json: { tags: [] } });
    },
  );
  await mockPreviews(page);

  await page.goto("/?tags=amplifier");
  const popover = page.getByTestId("gallery-contributor-popover");
  const names = popover.locator(".gallery-contributor-author");
  await page.getByTestId("gallery-count-panel").click();
  await expect(popover).toContainText("2 authors");
  await expect(page.getByTestId("gallery-contributor-all")).toHaveCount(0);
  await expect(names).toHaveText(["Alice", "Bob"]);
  await expect(popover.locator(".gallery-contributor-count")).toHaveText([
    "2 circuits",
    "1 circuit",
  ]);
  await expect(
    page.getByTestId("gallery-contributor-row-1").locator("summary"),
  ).toHaveCount(0);
  await expect(page.getByTestId("gallery-contributor-view-1")).toHaveCount(0);

  // A name opens that author's wall and keeps the rest of the narrowing.
  await page.getByTestId("gallery-contributor-author-1").click();
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("author") === "Alice" &&
      // A link's concept tag is chosen as its concept (#2751).
      url.searchParams.get("functions") === "amplifier",
  );
  await expect(page.getByTestId("gallery-filter")).toContainText(
    "Circuits by Alice",
  );
  await expect(page.getByTestId("gallery-tile-alice-1")).toBeVisible();
  // The tags beside the wall are counted for the same contributor; the
  // server leaves the tag choice out of the tags' own counts (#2751).
  await expect
    .poll(() => tagQueries.at(-1))
    .toBe("?author=Alice&functions=amplifier&tier=auto");
  await page.getByTestId("gallery-count-panel").click();
  await expect(popover).toContainText("1 author");
  await expect(names).toHaveText(["Alice"]);
  // The way back to everyone is in the same menu, and keeps the rest.
  await page.getByTestId("gallery-contributor-all").click();
  await expect(popover).toBeHidden();
  await expect(page).toHaveURL(
    (url) =>
      !url.searchParams.has("author") &&
      url.searchParams.get("functions") === "amplifier",
  );
  await expect(page.getByTestId("gallery-filter")).toHaveCount(0);

  // A text search counts only the cards it matches, as they load.
  await page.getByTestId("gallery-count-panel").click();
  await page.getByTestId("gallery-search").fill("Bob");
  await expect(popover).toContainText("0 authors so far");
  await expect(popover.locator(".gallery-contributor-row")).toHaveCount(0);
  await expect.poll(() => Boolean(pending)).toBe(true);
  await pending!.fulfill({
    json: {
      entries: [
        { ...ENTRY, id: "bob-1", author: "Bob" },
        { ...ENTRY, id: "alice-3", author: "Alice" },
      ],
      total: 3,
      nextCursor: null,
    },
  });
  await expect(names).toHaveText(["Bob"]);
  await expect(popover.locator(".gallery-contributor-count")).toHaveText([
    "1 circuit",
  ]);
  await expect(popover).not.toContainText("so far");
  expect(globalRequests).toBe(0);
});

test("hosted Gallery never falls back to local examples when unreachable", async ({
  page,
}) => {
  await page.route(galleryListUrl, (route) =>
    route.fulfill({ status: 502, json: { error: "unavailable" } }),
  );
  await page.goto("/");
  await expect(
    page.getByTestId("gallery-bundled-two-stage-op-amp"),
  ).toHaveCount(0);
  await expect(page.getByTestId("gallery-feed")).toBeVisible();
  await expect(page.getByTestId("gallery-unavailable")).toHaveText(
    "The server could not answer (502). Try again later.",
  );
});

test("Download saves the displayed revision and reports a withdrawn package", async ({
  page,
}) => {
  const revision = "dfea0f99-ffba-4ab2-88d1-15f5ec209aad";
  await mockGallery(page, [{ ...ENTRY, revisionId: revision }]);
  await page.route("**/api/gallery/" + ENTRY.id + "?artifact=*", (route) => {
    const url = new URL(route.request().url());
    if (
      url.searchParams.get("revisionId") !== revision ||
      url.searchParams.get("artifact") !== "project"
    )
      return route.fulfill({ status: 409 });
    return route.fulfill({
      headers: { "content-disposition": "attachment" },
      body: serializeProject(galleryResistorProject()),
    });
  });
  await page.goto("/");
  await page.getByTestId("gallery-tile-" + ENTRY.id).click();
  const reading = page.getByTestId("gallery-reading-" + ENTRY.id);
  await reading.getByText("Download", { exact: true }).click();
  const downloaded = page.waitForEvent("download");
  await reading.getByText("Project (.json)").click();
  expect((await downloaded).suggestedFilename()).toBe("project.icproj.json");
  await reading.getByText("Reproduction package (.zip)").click();
  await expect(reading.getByRole("alert")).toContainText(
    "Download unavailable",
  );
});

test("a gallery tile opens into itself, then its circuit in the editor", async ({
  page,
}) => {
  await mockGallery(page, [ENTRY]);
  const views: string[] = [];
  await page.route("**/api/gallery/*/view", (route) => {
    views.push(route.request().method() + " " + route.request().url());
    return route.fulfill({ json: { recorded: true } });
  });
  await page.goto("/");
  const card = page.getByTestId(`gallery-tile-${ENTRY.id}`);
  await expect(card).toBeVisible();
  await expect(card).not.toContainText(ENTRY.description);
  expect(views).toEqual([]);
  const depth = await page.evaluate(() => history.length);
  await card.click();
  // The same card, given room: its description, and the way in.
  const reading = page.getByTestId(`gallery-reading-${ENTRY.id}`);
  await expect(reading).toContainText(ENTRY.description);
  await expect(page).toHaveURL(/\/$/u);
  // Opening the card is this browser's view of the circuit today.
  await expect
    .poll(() => views)
    .toEqual([
      `POST ${new URL(page.url()).origin}/api/gallery/${ENTRY.id}/view`,
    ]);
  await reading.getByTestId(`gallery-reading-open-${ENTRY.id}`).click();
  await expect(page).toHaveURL(/\/g\/g-ring$/);
  // The opened card's history entry went first: Back returns to the wall.
  expect(await page.evaluate(() => history.length)).toBe(depth + 1);
  // The editor arrives behind a lazy chunk. Wait for the canvas before
  // reading the status line: an expect() poll gives up sooner than a cold,
  // busy runner needs to load it, which is a failure with no defect in it.
  await awaitEditorReady(page);
  await expectStatus(page, `Opened gallery circuit: ${ENTRY.name}`);
  // Variable-length names and contributor notes are read in File →
  // Project Info.
  const galleryInformation = await openProjectInfo(page);
  await expect(galleryInformation).toContainText(ENTRY.name);
  await expect(galleryInformation).toContainText("Contributor");
  await expect(galleryInformation).toContainText(ENTRY.author);
  await expect(
    galleryInformation.getByText(ENTRY.description, { exact: true }),
  ).toBeVisible();
  await closeProjectInfo(page);

  await expect(page.getByTestId("toolbar-gallery-link")).toHaveCount(0);
  await page.getByTestId("header-gallery-link").click();
  await expect(page.getByTestId("gallery-feed")).toBeVisible();
  // Opening it again the same day is not another view.
  await page.getByTestId(`gallery-tile-${ENTRY.id}`).click();
  await expect(page.getByTestId(`gallery-reading-${ENTRY.id}`)).toBeVisible();
  expect(views).toHaveLength(1);
});

test("a tab older than the deploy opens a tile's circuit when its opened card is gone (#2758)", async ({
  page,
}) => {
  await page.route("**/gallery-reading-card-*.js", (route) => route.abort());
  await mockGallery(page, [ENTRY]);
  await page.goto("/");
  const card = page.getByTestId(`gallery-tile-${ENTRY.id}`);
  await expect(card).toBeVisible();
  const depth = await page.evaluate(() => history.length);
  // The hover's preload fails first; the click tries again, then leaves.
  await card.hover();
  await card.click();
  await expect(page).toHaveURL(/\/g\/g-ring$/u);
  await awaitEditorReady(page);
  await expectStatus(page, `Opened gallery circuit: ${ENTRY.name}`);
  // It took the card's history entry: Back returns to the wall.
  expect(await page.evaluate(() => history.length)).toBe(depth + 1);
});

/** A circuit with more to read than its wall card shows. */
/** A row's tags with the classification and tag concepts the Worker adds. */
function classified(tags: string[]) {
  const classification = classifyGalleryEntry(tags, null);
  return {
    tags,
    classification,
    tagConcepts: galleryTagConcepts(tags, classification),
  };
}

const READ = tile("r1", {
  name: "Folded Cascode",
  description: "A folded cascode with a wide-swing mirror.",
  ...classified(["op amp", "folded cascode", "wide swing", "low noise"]),
  hasReference: true,
});

test("an opened card closes with Esc, a click beside it or Back, and the wall stays (#2758)", async ({
  page,
}) => {
  await serveWall(page, () => ({
    entries: [{ ...READ, highlighted: true }, tile("r2")],
    nextCursor: null,
  }));
  await page.route("**/api/gallery/r1/reference", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"/>',
    }),
  );
  await page.goto("/");
  const card = page.getByTestId("gallery-tile-r1");
  const reading = page.getByTestId("gallery-reading-r1");
  const foil = (wrap: Locator) =>
    wrap.evaluate((element) => {
      const edge = getComputedStyle(element, "::before");
      return /^(none|normal)$/u.test(edge.content)
        ? "none"
        : edge.backgroundImage;
    });
  const foiled = /^conic-gradient\(/u;
  await expect(card).toBeVisible();
  expect(await foil(card.locator("xpath=.."))).toMatch(foiled);

  // The card leaves its place for the opened one, with every tag. A
  // highlighted card takes its foil edge along; the empty place has none.
  await card.click();
  await expect(reading).toBeVisible();
  await expect(card).toBeHidden();
  expect(await foil(card.locator("xpath=.."))).toBe("none");
  expect(await foil(reading.locator(".gallery-tile-wrap"))).toMatch(foiled);
  // Every tag by its concept's canonical name (#2751).
  for (const tag of [
    "operational-amplifier",
    "folded-cascode",
    "wide-swing",
    "low-noise",
  ])
    await expect(
      reading.getByTestId(`gallery-tile-tag-r1-${tag}`),
    ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(reading).toHaveCount(0);
  await expect(card).toBeVisible();
  await expect(card).toBeFocused();

  await card.click();
  await expect(reading).toBeVisible();
  await page.mouse.click(4, 4);
  await expect(reading).toHaveCount(0);

  await card.click();
  await expect(reading).toBeVisible();
  await page.goBack();
  await expect(reading).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/u);
  await expect(card).toBeVisible();

  // Its Reference mark turns the drawing to the figure, and back.
  await card.click();
  const reference = reading.getByTestId("gallery-has-reference-r1");
  await reference.click();
  await expect(reference).toHaveAttribute("aria-pressed", "true");
  await expect(
    reading.getByTestId("gallery-reading-reference-r1"),
  ).toBeVisible();
  await reference.click();
  await expect(reading.getByTestId("gallery-reading-reference-r1")).toHaveCount(
    0,
  );

  // A tag closes it and narrows the wall, without an entry left for Back;
  // one naming a concept the card holds chooses the concept (#2751).
  await reading.getByTestId("gallery-tile-tag-r1-low-noise").click();
  await expect(reading).toHaveCount(0);
  await expect(page).toHaveURL(/attributes=low-noise/u);
  await expect(
    page.getByTestId("gallery-chosen-attributes-low-noise"),
  ).toBeVisible();

  // A new tab still opens the editor at the circuit's address.
  const [tab] = await Promise.all([
    page.context().waitForEvent("page"),
    card.click({ modifiers: ["ControlOrMeta"] }),
  ]);
  await expect(tab).toHaveURL(/\/g\/r1$/u);
  await expect(reading).toHaveCount(0);
  await tab.close();
});

test("an opened card fits a short window, and only a long description scrolls in it (#2758)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  const notes = Array.from(
    { length: 40 },
    (_, line) => `Note ${line + 1} on the bias.`,
  ).join("\n");
  await serveWall(page, () => ({
    entries: [
      tile("tall", {
        description: notes,
        tags: ["op amp", "low noise"],
        previewWidth: 400,
        previewHeight: 900,
      }),
    ],
    nextCursor: null,
  }));
  await page.goto("/");
  await page.getByTestId("gallery-tile-tall").click();
  const reading = page.getByTestId("gallery-reading-tall");
  // The drawing gives way, so the whole card and its way in stay in sight.
  await expect(reading.locator("article")).toBeInViewport({ ratio: 1 });
  await expect(
    reading.getByTestId("gallery-tile-tag-tall-low-noise"),
  ).toBeInViewport({ ratio: 1 });
  await expect(reading.getByTestId("gallery-reading-open-tall")).toBeInViewport(
    { ratio: 1 },
  );
  // The rest of the description scrolls under the wheel, in place.
  const description = reading.locator(".gallery-reading-description");
  await description.hover();
  await page.mouse.wheel(0, 200);
  await expect
    .poll(() => description.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0);
});

/** How far a picture is zoomed, and where its left edge is drawn. */
const zoomOf = (picture: Locator) =>
  picture.evaluate((img) => {
    const { a, e } = new DOMMatrix(window.getComputedStyle(img).transform);
    return { scale: a, x: e };
  });
const scaleOf = async (picture: Locator) => (await zoomOf(picture)).scale;

test("an opened card's drawing zooms under the wheel, moves by drag and returns to fit (#2758)", async ({
  page,
}) => {
  await serveWall(page, () => ({ entries: [READ], nextCursor: null }));
  await page.route("**/api/gallery/r1/reference", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"/>',
    }),
  );
  await page.goto("/");
  await page.getByTestId("gallery-tile-r1").click();
  const reading = page.getByTestId("gallery-reading-r1");
  const drawing = reading.getByAltText(`Preview of ${READ.name}`);
  const readingEntry = () =>
    page.evaluate(
      () =>
        (history.state as { galleryReading?: string } | null)?.galleryReading ??
        null,
    );

  await drawing.hover();
  await page.mouse.wheel(0, -400);
  await expect.poll(() => scaleOf(drawing)).toBeGreaterThan(1.5);
  const zoomed = await zoomOf(drawing);

  // A drag moves it; one that ends beside the card is no click there.
  await page.mouse.down();
  await page.mouse.move(4, 4, { steps: 4 });
  await page.mouse.up();
  await expect.poll(readingEntry).toBe("r1");
  expect((await zoomOf(drawing)).x).toBeLessThan(zoomed.x);

  // A double-click returns it to fit; the keyboard zooms it too.
  await drawing.dblclick();
  await expect.poll(() => scaleOf(drawing)).toBe(1);
  await page.keyboard.press("+");
  await expect.poll(() => scaleOf(drawing)).toBeCloseTo(1.5);
  await page.keyboard.press("0");
  await expect.poll(() => scaleOf(drawing)).toBe(1);

  // The Reference figure starts at fit, and so does the drawing again.
  await drawing.hover();
  await page.mouse.wheel(0, -400);
  await expect.poll(() => scaleOf(drawing)).toBeGreaterThan(1.5);
  const reference = reading.getByTestId("gallery-has-reference-r1");
  await reference.click();
  const figure = reading.getByTestId("gallery-reading-reference-r1");
  await expect(figure).toBeVisible();
  expect(await scaleOf(figure)).toBe(1);
  await figure.hover();
  await page.mouse.wheel(0, -400);
  await expect.poll(() => scaleOf(figure)).toBeCloseTo(zoomed.scale);
  await reference.click();
  await expect(drawing).toBeVisible();
  expect(await scaleOf(drawing)).toBe(1);
  await expect(reading).toBeVisible();
});

test("a signed-out like on an opened card closes it for the sign-in choices (#2758)", async ({
  page,
}) => {
  await signIn(page, null);
  await mockProviders(page, { github: true, google: false, email: false });
  await serveWall(page, () => ({ entries: [READ], nextCursor: null }));
  await page.route("**/api/gallery/r1/like**", (route) =>
    route.fulfill({ status: 401, json: { error: "sign-in-required" } }),
  );
  await page.goto("/");
  await page.getByTestId("gallery-tile-r1").click();
  const reading = page.getByTestId("gallery-reading-r1");
  await reading.getByTestId("gallery-like-r1").click();
  await expect(reading).toHaveCount(0);
  await expect(page.getByTestId("account-signin")).toHaveAttribute("open", "");
  await expect(page.getByTestId("signin-github")).toBeVisible();
});

/** One public comment or issue, as GET …/reviews lists it. */
const feedbackItem = (over: Record<string, unknown>) => ({
  id: "f-1",
  entryId: "r1",
  revision: "v1",
  current: true,
  kind: "comment",
  number: 1,
  public: true,
  reviewer: "Reader",
  mine: false,
  flags: [],
  note: "",
  anchor: null,
  at: "2026-12-11T00:00:00Z",
  resolved: false,
  ...over,
});

/** r1's feedback, readable by anyone; posts land through the commit. */
async function serveFeedback(page: Page, items: object[]) {
  const posts: Record<string, unknown>[] = [];
  await page.route("**/api/gallery/*/reviews", (route) =>
    route.fulfill({
      json: {
        revision: "v1",
        items: route.request().url().includes("/r1/") ? items : [],
        fixes: [],
      },
    }),
  );
  await page.route("**/api/gallery/*/reviews/commit", (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    posts.push(body);
    const review = feedbackItem({
      ...body,
      id: `f-${items.length + 1}`,
      entryId: new URL(route.request().url()).pathname.split("/")[3],
      number: items.length + 1,
      mine: true,
      reviewer: "Member",
      at: "2026-12-14T00:00:00Z",
    });
    items.push(review);
    return route.fulfill({ json: { review } });
  });
  return posts;
}

test("a card's feedback is a pin on its drawing that opens the conversation, and what is posted there counts", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await serveWall(page, () => ({
    entries: [
      {
        ...READ,
        previewRevision: "v1",
        likes: 3,
        feedback: { issues: 1, comments: 1 },
      },
      tile("r2", { previewRevision: "v1" }),
    ],
    nextCursor: null,
  }));
  const posts = await serveFeedback(page, [
    feedbackItem({ note: "Which bias current?", reviewer: "Kai" }),
    feedbackItem({
      id: "f-2",
      number: 2,
      kind: "issue",
      flags: ["netlist"],
      note: "MB's gate floats.",
      anchor: { kind: "device", side: "redraw", instanceId: "MB", name: "MB" },
      replies: [
        {
          id: "f-2-1",
          entryId: "r1",
          reviewId: "f-2",
          targetId: "f-2",
          reviewer: "tz",
          mine: false,
          note: "Fixed in the next version.",
          at: "2026-12-12T00:00:00Z",
        },
      ],
    }),
  ]);
  await page.goto("/");
  const card = page.getByTestId("gallery-tile-r1");
  // A pin remains available even before the first comment.
  const pin = card
    .locator(".gallery-tile-talk-pin")
    .getByTestId("gallery-talk-r1");
  await expect(pin).toHaveText("2");
  await expect(pin).toHaveAttribute("data-issue", "true");
  const empty = page.getByTestId("gallery-talk-r2");
  await expect(empty).toHaveCSS("opacity", "0");
  await expect(pin).toHaveCSS("opacity", "1");
  const preview = card.locator(".gallery-tile-preview");
  const frame = (await preview.boundingBox())!;
  const badge = (await pin.boundingBox())!;
  expect(badge.height).toBe(20);
  expect(
    Math.abs(badge.y + badge.height / 2 - frame.y - frame.height),
  ).toBeLessThanOrEqual(1);
  expect(
    Math.abs(frame.x + frame.width - badge.x - badge.width - 12),
  ).toBeLessThanOrEqual(1);
  const other = page.getByTestId("gallery-tile-r2");
  await other.hover();
  await expect(empty).toHaveCSS("width", "20px");
  await expect(empty).toHaveCSS("opacity", "1");
  await expect(empty).toHaveText("");
  await page.mouse.move(0, 0);
  await expect(empty).toHaveCSS("opacity", "0");
  await other.focus();
  await expect(empty).toHaveCSS("opacity", "1");
  // A liked circuit's thumb is pink.
  await expect(card.getByTestId("gallery-like-r1")).toHaveCSS(
    "color",
    "rgb(224, 36, 94)",
  );

  // The pin opens the card with its conversation, the open issue first.
  await pin.click();
  const reading = page.getByTestId("gallery-reading-r1");
  const feedback = reading.getByTestId("gallery-feedback-r1");
  await expect(feedback.getByTestId("gallery-feedback-item")).toHaveText([
    /MB's gate floats\.[\s\S]*Netlist error[\s\S]*MB[\s\S]*Fixed in the next version\./u,
    /Which bias current\?/u,
  ]);
  await expect(
    feedback.getByRole("link", { name: "at MB", exact: true }),
  ).toHaveAttribute("href", "/review?scope=community&id=r1&message=f-2");
  // The opened card keeps the bubble in its byline, beside the like.
  const bubble = reading.getByTestId("gallery-talk-r1");
  await expect(bubble).toHaveAttribute("aria-pressed", "true");

  // An issue, written beside the drawing, posts through Review's commit.
  await feedback.getByRole("button", { name: "Issue", exact: true }).click();
  await feedback
    .getByRole("textbox", { name: "Describe the issue" })
    .fill("R2 should be 10k.");
  await feedback.getByRole("button", { name: "Submit issue" }).click();
  await expect(feedback.getByTestId("gallery-feedback-item")).toHaveCount(3);
  expect(posts).toMatchObject([
    { kind: "issue", revision: "v1", note: "R2 should be 10k.", anchor: null },
  ]);
  await expect(bubble).toHaveText("3");
  // Each message answers in place.
  await feedback
    .getByTestId("gallery-feedback-item")
    .filter({ hasText: "Which bias current?" })
    .getByRole("button", { name: "Reply" })
    .click();
  await expect(feedback.getByRole("textbox", { name: "Reply" })).toBeFocused();
  // Esc drops the reply, not the card.
  await page.keyboard.press("Escape");
  await expect(feedback.getByRole("textbox", { name: "Reply" })).toHaveCount(0);
  await expect(reading).toBeVisible();

  // Closed, the wall's pin counts what was posted.
  await page.keyboard.press("Escape");
  await expect(reading).toHaveCount(0);
  await expect(pin).toHaveText("3");
});

test("a card takes up Review's draft with the device picked there, and a newer version keeps the words to send again", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await page.addInitScript(() =>
    sessionStorage.setItem(
      "canvas-review-draft:u1:r1",
      JSON.stringify({
        body: {
          kind: "issue",
          revision: "v1",
          note: "MB's gate floats.",
          anchor: {
            kind: "device",
            side: "redraw",
            instanceId: "MB",
            name: "MB",
          },
        },
        wroteOn: "v1",
        anchorOn: "v1",
        pending: false,
      }),
    ),
  );
  await serveWall(page, () => ({
    entries: [{ ...READ, previewRevision: "v1" }],
    nextCursor: null,
  }));
  const posts = await serveFeedback(page, []);
  const refused: unknown[] = [];
  await page.route(
    "**/api/gallery/r1/reviews/commit",
    (route) => {
      refused.push(route.request().postDataJSON());
      return route.fulfill({
        status: 409,
        json: { error: "stale", previewRevision: "v2" },
      });
    },
    { times: 1 },
  );
  await page.goto("/");
  await page.getByTestId("gallery-tile-r1").hover();
  await page.getByTestId("gallery-talk-r1").click();
  const reading = page.getByTestId("gallery-reading-r1");
  const feedback = reading.getByTestId("gallery-feedback-r1");
  // The words and the device picked in Review, ready to send from here.
  await expect(
    feedback.getByRole("textbox", { name: "Describe the issue" }),
  ).toHaveValue("MB's gate floats.");
  await expect(feedback.locator(".gcf-place")).toHaveText("at MB×");
  await feedback.getByRole("button", { name: "Submit issue" }).click();
  await expect
    .poll(() => refused)
    .toMatchObject([{ kind: "issue", revision: "v1", anchor: { name: "MB" } }]);
  // A newer version: the words stay; the device, picked on the old
  // drawing, waits for Review's check or goes.
  await expect(feedback.getByRole("alert")).toContainText(
    "This circuit has a newer version. Send again to post on it",
  );
  const submit = feedback.getByRole("button", { name: "Submit issue" });
  await expect(submit).toBeDisabled();
  await feedback
    .getByRole("button", { name: "Remove where it points" })
    .click();
  await submit.click();
  await expect(feedback.getByTestId("gallery-feedback-item")).toHaveCount(1);
  expect(posts).toMatchObject([
    { kind: "issue", revision: "v2", note: "MB's gate floats.", anchor: null },
  ]);
});

test("an unsaid card's bubble opens an empty conversation; its author comments, and a reader signed out signs in", async ({
  page,
}) => {
  await signIn(page, sessionUser({ id: "member-1" }));
  await mockProviders(page, { github: true, google: false, email: false });
  await serveWall(page, () => ({
    entries: [{ ...READ, previewRevision: "v1", ownerUserId: "member-1" }],
    nextCursor: null,
  }));
  await serveFeedback(page, []);
  await page.goto("/");
  // Only a deliberate click on the bubble opens an empty conversation.
  await page.getByTestId("gallery-tile-r1").click();
  const reading = page.getByTestId("gallery-reading-r1");
  const feedback = reading.getByTestId("gallery-feedback-r1");
  await expect(reading).toBeVisible();
  await expect(feedback).toHaveCount(0);
  const add = reading.getByRole("button", { name: "Add feedback" });
  await expect(add).toBeInViewport();
  await add.click();
  await expect(feedback).toContainText("Nothing said about this version yet.");
  // Its author comments on it and never raises an issue.
  await expect(
    feedback.getByRole("button", { name: "Issue", exact: true }),
  ).toHaveCount(0);
  await expect(
    feedback.getByRole("textbox", { name: "Comment" }),
  ).toBeVisible();
  await reading.getByTestId("gallery-talk-r1").click();
  await expect(feedback).toHaveCount(0);

  await signIn(page, null);
  await page.reload();
  await page.getByTestId("gallery-tile-r1").hover();
  await page.getByTestId("gallery-talk-r1").click();
  await feedback.getByRole("button", { name: "Sign in to comment" }).click();
  // The invitation reaches the persistent header even while the reading
  // dialog is finishing its close transition. Attachment is the stable
  // contract here; opening the details is a separate user action.
  await expect(page.getByTestId("account-signin")).toBeAttached();
});

test("a dialog from an opened card's ⋯ closes alone, and the card goes with its circuit (#2758)", async ({
  page,
}) => {
  await signIn(page, sessionUser({ id: "member-1" }));
  let liked = true;
  const mine = { ...READ, ownerUserId: "member-1", likes: 1 };
  await serveWall(page, () => ({
    entries: liked ? [{ ...mine, likedByViewer: true }] : [],
    nextCursor: null,
  }));
  await page.route("**/api/gallery/r1/like/intent", (route) =>
    route.fulfill({ status: 404, json: {} }),
  );
  await page.route("**/api/gallery/r1/like", (route) => {
    liked = false;
    return route.fulfill({ json: { likes: 0, likedByViewer: false } });
  });
  await page.goto("/?liked=1");
  const card = page.getByTestId("gallery-tile-r1");
  const reading = page.getByTestId("gallery-reading-r1");
  // The circuit whose opened card holds the current history entry.
  const readingEntry = () =>
    page.evaluate(
      () =>
        (history.state as { galleryReading?: string } | null)?.galleryReading ??
        null,
    );

  // Esc in the author's Reference image dialog closes that dialog alone.
  await card.click();
  await reading
    .getByTestId("gallery-author-menu-r1")
    .getByLabel(`Manage ${READ.name}`)
    .click();
  await reading.getByTestId("gallery-reference-r1").click();
  const dialog = page.getByTestId("reference-image-dialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect.poll(readingEntry).toBe("r1");
  await expect(reading).toBeVisible();

  // Unliked on the Liked wall, the circuit leaves it, and its opened card
  // takes its history entry along, so Back is not spent on it.
  await reading.getByTestId("gallery-like-r1").click();
  await expect(reading).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await expect.poll(readingEntry).toBeNull();
});

test.describe("on a phone", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  test("a phone keeps empty feedback compact until the reader asks to write", async ({
    page,
  }) => {
    await signIn(page, sessionUser());
    await page.route("**/api/gallery/r1?summary=1", (route) =>
      route.fulfill({ json: { entry: { ...READ, previewRevision: "v1" } } }),
    );
    await serveFeedback(page, []);
    await page.goto("/g/r1");
    const add = page.getByRole("button", { name: "Add feedback" });
    await expect(add).toBeVisible();
    await expect(page.getByTestId("gallery-feedback-r1")).toHaveCount(0);
    await add.tap();
    await expect(page.getByRole("textbox", { name: "Comment" })).toBeVisible();
  });

  test("an empty feedback bubble opens the phone composer and accepts the first comment", async ({
    page,
  }) => {
    await signIn(page, sessionUser());
    const entry = { ...READ, previewRevision: "v1" };
    await serveWall(page, () => ({ entries: [entry], nextCursor: null }));
    await page.route("**/api/gallery/r1?summary=1", (route) =>
      route.fulfill({ json: { entry } }),
    );
    const posts = await serveFeedback(page, []);
    await page.goto("/");
    const bubble = page.getByTestId("gallery-talk-r1");
    await expect(bubble).toHaveCSS("opacity", "1");
    // The touch target extends past the smaller painted bubble.
    await bubble.scrollIntoViewIfNeeded();
    const bounds = (await bubble.boundingBox())!;
    await page.touchscreen.tap(
      bounds.x + bounds.width + 1,
      bounds.y + bounds.height / 2,
    );
    await expect(page).toHaveURL(/\/g\/r1#feedback$/u);
    const panel = page.getByTestId("gallery-feedback-r1");
    await expect(panel).toBeInViewport();
    await panel
      .getByRole("textbox", { name: "Comment" })
      .fill("Thanks for the drawing");
    await panel.locator("button[type=submit]").tap();
    await expect(panel.getByTestId("gallery-feedback-item")).toContainText(
      "Thanks for the drawing",
    );
    expect(posts).toHaveLength(1);
    await mockProviders(page, { github: true, google: false, email: false });
    await signIn(page, null);
    await page.goto("/g/r1");
    await panel.getByRole("button", { name: "Sign in to comment" }).tap();
    await expect(page.getByTestId("account-signin")).toHaveAttribute(
      "open",
      "",
    );
  });

  test("a tapped card opens the circuit's own page (#2758)", async ({
    page,
  }) => {
    await serveWall(page, () => ({ entries: [READ], nextCursor: null }));
    await page.goto("/");
    await page.getByTestId("gallery-tile-r1").tap();
    await expect(page).toHaveURL(/\/g\/r1$/u);
    await expect(page.getByTestId("gallery-reading-r1")).toHaveCount(0);
  });
});

test("retries an unlike with its original operation after an unreadable successful reply", async ({
  page,
}) => {
  await serveWall(page, () => ({
    entries: [{ ...ENTRY, likes: 1, likedByViewer: true }],
    nextCursor: null,
  }));
  let prepared = 0;
  let command: object;
  const attempts: { key: string | undefined; body: unknown }[] = [];
  await page.route("**/api/gallery/*/like/intent", async (route) => {
    prepared++;
    command = {
      entryId: ENTRY.id,
      commandId: route.request().headers()["idempotency-key"],
      target: "overseas",
      expected: "a".repeat(64),
      owner: false,
      take: false,
    };
    await route.fulfill({ json: command });
  });
  await page.route("**/api/gallery/*/like", async (route) => {
    attempts.push({
      key: route.request().headers()["idempotency-key"],
      body: route.request().postDataJSON(),
    });
    await route.fulfill(
      attempts.length === 1
        ? { json: {} }
        : attempts.length === 2
          ? {
              status: 429,
              headers: { "retry-after": "1" },
              json: { error: "too-many-requests" },
            }
          : { json: { likes: 0, likedByViewer: false } },
    );
  });
  await page.goto("/");
  const like = page.getByTestId(`gallery-like-${ENTRY.id}`);
  await like.click();
  await expect(
    page.getByRole("status").filter({
      hasText: "Retry to check the same operation.",
    }),
  ).toBeVisible();
  await expect(like).toHaveAttribute("aria-pressed", "true");
  await expect(like).toContainText("1");
  await page.reload();
  await like.click();
  await expect(
    page.getByRole("status").filter({ hasText: "Too many requests." }),
  ).toBeVisible();
  await like.click();
  await expect(like).toHaveAttribute("aria-pressed", "false");
  expect(prepared).toBe(1);
  expect(attempts).toHaveLength(3);
  expect(attempts[0]!.key).toBeTruthy();
  expect(attempts[1]).toEqual(attempts[0]);
  expect(attempts[2]).toEqual(attempts[0]);
  expect(attempts[1]!.body).toEqual({ command: command! });
});

test("the Ahuja card shows two whole tags on one line and still matches a hidden tag", async ({
  page,
}) => {
  const ahuja = tile("947zh4nn9r", {
    name: "Two-stage op amp with Ahuja (cascode) compensation",
    card: {
      source: "author",
      metrics: ["Gain 75.3 dB", "UGF 27 MHz", "PM 67°"],
      conditions: ["5 pF", "tt", "27 °C"],
      feature: "No RHP zero or nulling resistor.",
    },
    ...classified([
      "op amp",
      "two-stage",
      "ahuja compensation",
      "cascode compensation",
      "frequency compensation",
      "telescopic cascode",
      "low-voltage cascode mirror",
      "amplifier",
    ]),
  });
  await serveWall(page, () => ({
    entries: [ahuja, tile("untagged")],
    nextCursor: null,
  }));
  await page.goto("/");
  const card = page.getByTestId(`gallery-tile-${ahuja.id}`);
  const chips = card.getByRole("button").and(card.getByTitle(/^Filter by /));
  await expect(
    page.getByTestId("gallery-tile-untagged").locator(".gallery-tile-tags"),
  ).toHaveCount(0);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await expect(chips).toHaveText([
      "Operational Amplifier",
      "Ahuja Compensation",
    ]);
    await expect(card.getByText("Gain 75.3 dB")).toBeVisible();
    await expect(card.getByText("From description")).toBeVisible();
    await expect(card.getByText("5 pF · tt · 27 °C")).toBeVisible();
    await expect(
      card.getByText("No RHP zero or nulling resistor."),
    ).toBeVisible();
    await expect(card.locator(".gallery-tile-facts")).toHaveJSProperty(
      "scrollWidth",
      await card
        .locator(".gallery-tile-facts")
        .evaluate((element) => element.clientWidth),
    );
    await test.info().attach("Ahuja-" + width, {
      body: await card.screenshot(),
      contentType: "image/png",
    });
    const [first, second] = await Promise.all([
      chips.nth(0).boundingBox(),
      chips.nth(1).boundingBox(),
    ]);
    expect(first!.y).toBe(second!.y);
    const bounds = (await card.boundingBox())!;
    expect(second!.x + second!.width).toBeLessThanOrEqual(
      bounds.x + bounds.width,
    );
  }
  await page
    .getByRole("searchbox", { name: "Search circuits" })
    .fill("telescopic cascode");
  await expect(page.getByTestId("gallery-tile-untagged")).toHaveCount(0);
  // A tag naming a concept chooses the concept (#2751).
  await chips.first().click();
  await expect(page).toHaveURL(/functions=operational-amplifier/);
});

test("opens the exact saved OTA test from the inline measurement by keyboard", async ({
  page,
}) => {
  const project = exampleProject("five-transistor-ota-sky130.icproj.json");
  const folder = project.simulationFolders.find(
    (f) => f.name === "AC response (TT)",
  )!;
  const entry = tile("ota", {
    publicSimulation: true,
    revisionId: crypto.randomUUID(),
  });
  // An out-of-date wall mark must disappear when the current report is reassessed.
  await serveWall(page, () => ({
    entries: [{ ...entry, simVerified: true }],
    nextCursor: null,
  }));
  const deck = folder.input.files.find(
    (file) => file.path === folder.input.entry,
  )!;
  deck.text = deck.text.replace(
    ".control",
    [
      '* @spec measure_ac_gain_1k > 35 unit=dB label="Gain"',
      '* @spec measure_ac_ugf > 10000000 unit=Hz label="UGF"',
      ".control",
    ].join("\n"),
  );
  // Illustrative captured values exercise the production projection and actual saved OTA.
  const measurement = publicMeasurement(
    { publicSimulation: true },
    serializeProject(project),
    {
      origin: "author",
      rule: 0,
      applicability: "reassessed",
      folderId: folder.id,
      inputRevision: "fixture",
      status: "fail",
      simulator: null,
      checkedAt: "2026-12-01T00:00:00Z",
      folders: [
        {
          name: folder.name,
          status: "fail",
          specs: [
            {
              name: "measure_ac_gain_1k",
              value: 39.12345,
              unit: "dB",
              expected: "> 40",
              judgment: "failed",
              revised: { expected: "> 35", judgment: "pass" },
            },
            {
              name: "measure_ac_ugf",
              value: 12345000,
              unit: "Hz",
              expected: "> 10000000",
              judgment: "pass",
            },
          ],
        },
      ],
    },
  );
  await page.route("**/api/gallery/ota?publicCard=1", (route) =>
    route.fulfill({
      json: {
        entry,
        status: "public",
        measurement,
        projectText: serializeProject(project),
      },
    }),
  );
  await page.goto("/");
  await page.getByTestId("gallery-tile-ota").press("Enter");
  const card = page.getByTestId("gallery-reading-ota");
  const summary = card.getByRole("button", { name: /Author report/ });
  await expect(summary).toContainText("39.1 dB");
  await expect(summary).toContainText("12.3 MHz");
  await expect(card.getByTestId("gallery-sim-ota")).toHaveCount(0);
  await summary.press("Space");
  await expect(card).toContainText("39.12345 dB");
  await expect(card).toContainText("failed");
  await expect(card).toContainText("Revised");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await expect(
      card.getByRole("link", { name: "Open this test" }),
    ).toBeVisible();
    expect(
      await card
        .locator(".gallery-tile-copy")
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await test.info().attach("OTA-" + width, {
      body: await card.screenshot(),
      contentType: "image/png",
    });
  }
  await page.setViewportSize({ width: 1280, height: 850 });
  await card.getByRole("link", { name: "Open this test" }).press("Enter");
  // The cold Editor navigation and opening the selected test are separate waits.
  await awaitEditorReady(page);
  await expect(page.getByTitle("Run AC response (TT) / run.cir")).toBeVisible();
});
test.describe("simulation card copy", () => {
  test.use({ locale: "zh-CN", timezoneId: "Asia/Shanghai" });

  test("uses English and keeps label, value and unit on one line per metric", async ({
    page,
  }) => {
    const label = "W".repeat(42);
    const entry = tile("compact-metrics", {
      createdAt: "2018-11-21T20:00:00.000Z",
      card: {
        source: "measured",
        metrics: [label + " 11.9664 MHz", "Phase margin 87.4149°"],
        conditions: ["Load 5 pF/output", "VDD 3.3 V"],
      },
      cardReadings: [
        { label, value: "11.9664 MHz" },
        { label: "Phase margin", value: "87.4149°" },
      ],
    });
    await serveWall(page, () => ({ entries: [entry], nextCursor: null }));
    await page.goto("/");
    const card = page.getByTestId(`gallery-tile-${entry.id}`);
    await expect(card.getByText("Simulated", { exact: true })).toBeVisible();
    await expect(card.getByText(/Nov 22, 2018/u)).toBeVisible();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 850 });
      const items = await card
        .locator(".gallery-tile-metrics > span")
        .evaluateAll((metrics) =>
          metrics.map((metric) => {
            const row = metric.getBoundingClientRect();
            const reading = metric
              .querySelector(".gallery-tile-metric-value")!
              .getBoundingClientRect();
            return {
              line:
                row.height <=
                parseFloat(getComputedStyle(metric).lineHeight) + 1,
              valueFits: reading.right <= row.right + 1 && reading.width > 0,
            };
          }),
        );
      expect(items).toEqual([
        { line: true, valueFits: true },
        { line: true, valueFits: true },
      ]);
      // Three significant figures; the hover keeps the full reading.
      await expect(card.getByText("12.0 MHz", { exact: true })).toBeVisible();
      await expect(card.getByText("87.4°", { exact: true })).toBeVisible();
      await expect(
        card.locator(".gallery-tile-metric").first(),
      ).toHaveAttribute("title", label + " 11.9664 MHz");
    }
  });
});

test("resizing a card skips labels that no longer fit and restores their order when widened", async ({
  page,
}) => {
  const entry = tile("mirror", {
    name: "folded_cascode_current_mirror",
    tags: [
      "low-voltage cascode mirror",
      "fully differential",
      "current mirror",
    ],
  });
  await serveWall(page, () => ({ entries: [entry], nextCursor: null }));
  await page.setViewportSize({ width: 480, height: 850 });
  await page.goto("/");
  const card = page.getByTestId("gallery-tile-mirror");
  const chips = card.getByRole("button").and(card.getByTitle(/^Filter by /));
  await expect(chips).toHaveText([
    "Current Mirror",
    "Low-Voltage Cascode Mirror",
  ]);
  await page.setViewportSize({ width: 265, height: 850 });
  await expect(chips).toHaveText(["Current Mirror", "Fully Differential"]);
  await page.setViewportSize({ width: 480, height: 850 });
  await expect(chips).toHaveText([
    "Current Mirror",
    "Low-Voltage Cascode Mirror",
  ]);
});

test("a card with only oversized tags takes the same space as an untagged card", async ({
  page,
}) => {
  const plain = tile("plain", { name: "Mirror" });
  const wide = { ...plain, id: "wide", tags: ["w".repeat(32)] };
  await serveWall(page, () => ({ entries: [plain, wide], nextCursor: null }));
  await page.setViewportSize({ width: 265, height: 850 });
  await page.goto("/");
  const card = page.getByTestId("gallery-tile-wide");
  await expect(card).toBeVisible();
  await expect(
    card.getByRole("button").and(card.getByTitle(/^Filter by /)),
  ).toHaveCount(0);
  const height = (id: string) =>
    page
      .getByTestId(`gallery-tile-${id}`)
      .locator(".gallery-tile-copy")
      .evaluate((node) => node.getBoundingClientRect().height);
  expect(await height("wide")).toBe(await height("plain"));
});

test("marks the circuits that extract or an AI made, and counts thumbs on every card", async ({
  page,
}) => {
  const extractable = {
    ...ENTRY,
    netlistable: true,
    aiGenerated: true,
    likes: 2,
    likedByViewer: false,
  };
  const sketch = {
    ...ENTRY,
    id: "g-sketch",
    name: "Ideal Sketch",
    netlistable: false,
    likes: 0,
    likedByViewer: false,
  };
  await serveWall(page, () => ({
    entries: [extractable, sketch],
    nextCursor: null,
  }));
  let toggles = 0;
  await page.route("**/api/gallery/*/like/intent", (route) =>
    route.fulfill({
      json: {
        entryId: extractable.id,
        commandId: route.request().headers()["idempotency-key"],
        target: "cn",
        expected: "b".repeat(64),
        owner: false,
        take: false,
      },
    }),
  );
  await page.route("**/api/gallery/*/like", (route) => {
    toggles += 1;
    return route.fulfill({ json: { likes: 3, likedByViewer: true } });
  });

  await page.goto("/");
  // The marks are spelled out after the name: "Netlist" for the one that
  // extracts, then "AI" where its publisher says an AI made it. The other is
  // on the wall all the same — a schematic is allowed to be abbreviated.
  const marks = page
    .getByTestId(`gallery-tile-${extractable.id}`)
    .locator(".gallery-tile-mark");
  await expect(marks).toHaveText(["Netlist", "AI"]);
  await expect(
    page.getByTestId(`gallery-netlist-${extractable.id}`),
  ).toBeVisible();
  await expect(page.getByTestId(`gallery-ai-${extractable.id}`)).toBeVisible();
  await expect(
    page.getByTestId(`gallery-tile-${sketch.id}`).locator(".gallery-tile-mark"),
  ).toHaveCount(0);
  await expect(page.getByTestId(`gallery-tile-${sketch.id}`)).toBeVisible();

  const thumb = page.getByTestId(`gallery-like-${extractable.id}`);
  // The mark is drawn, not typed: an emoji is a different picture on every
  // platform and brings its own colour onto a wall of circuit drawings.
  await expect(thumb.locator("svg")).toHaveCount(1);
  await expect(thumb).not.toContainText("👍");
  await expect(thumb).toContainText("2");
  await expect(thumb).toHaveAttribute("aria-pressed", "false");

  // Pressing the thumb applies what the server returned, and does not follow
  // the card's link on the way.
  await thumb.click();
  await expect(thumb).toContainText("3");
  await expect(thumb).toHaveAttribute("aria-pressed", "true");
  expect(toggles).toBe(1);
  expect(new URL(page.url()).pathname).toBe("/");
});

// Also the browser check that a starter tile opens its example in the editor.
localTest(
  "bundled VDD rails keep their current presentation in the Gallery and editor",
  async ({ page }) => {
    await mockGallery(page, []);
    await page.goto("/");
    const starter = page.getByTestId(
      "gallery-bundled-current-mirror-loaded-differential-pair",
    );
    const tileRails = starter.locator('[data-route-presentation="power-rail"]');
    await expect(tileRails).toHaveCount(3);
    // A conductor run is one shape, so a rail's width is on the shape carrying
    // its subpath rather than on the element that carries its identity.
    const railInkWidths = (root: Locator) =>
      root.evaluate((element: SVGElement | HTMLElement) => {
        const inks = [
          ...element.querySelectorAll('[data-role="conductor-ink"]'),
        ];
        return [
          ...element.querySelectorAll('[data-route-presentation="power-rail"]'),
        ].map((rail) => {
          const subpath = `M ${Array.from((rail as SVGPolylineElement).points)
            .map((point) => `${point.x} ${point.y}`)
            .join(" L ")}`;
          return (
            inks
              .find((path) => (path.getAttribute("d") ?? "").includes(subpath))
              ?.getAttribute("stroke-width") ?? null
          );
        });
      });
    expect(await railInkWidths(starter)).toEqual(["3.24", "3.24", "3.24"]);
    await expect(
      starter.locator(
        '[data-layer="junctions"] circle[cx="380"][cy="160"], [data-layer="junctions"] circle[cx="500"][cy="160"]',
      ),
    ).toHaveCount(0);

    await starter.click();
    await expect(page).toHaveURL(
      /\/editor\?example=current-mirror-loaded-differential-pair$/,
    );
    await awaitEditorReady(page);
    const canvasRails = page.locator(
      '[data-testid="schematic-canvas"] [data-route-presentation="power-rail"]',
    );
    await expect(canvasRails).toHaveCount(3);
    expect(
      await railInkWidths(page.locator('[data-testid="schematic-canvas"]')),
    ).toEqual(["3.24", "3.24", "3.24"]);
    await expect(
      page.locator(
        '[data-testid="schematic-canvas"] [data-layer="junctions"] circle[cx="380"][cy="160"], [data-testid="schematic-canvas"] [data-layer="junctions"] circle[cx="500"][cy="160"]',
      ),
    ).toHaveCount(0);
  },
);

// Filters (#2758).

for (const width of [1280, 390]) {
  test(`the chosen filters show once, under the search, and Clear all keeps the search at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 850 });
    const community = tile("community-ldo", {
      name: "Community LDO",
      tags: ["ldo"],
    });
    const dataset = tile("ag-1", {
      name: "Dataset LDO",
      tags: ["ldo"],
      netlistable: true,
    });
    await mockPreviews(page);
    await mockGalleryApi(
      page,
      { tags: [{ tag: "ldo", count: 2 }] },
      (url, route) => {
        const entries =
          url.searchParams.get("ai") === "dataset"
            ? [dataset]
            : [community, dataset];
        return route.fulfill({
          json: {
            entries,
            nextCursor: null,
            total: entries.length,
            filterCounts: { datasets: 1, netlistable: 1 },
          },
        });
      },
    );
    await page.goto("/");
    const toggle = page.getByRole("button", { name: "Search & filters" });
    if (width === 390) await toggle.click();
    const sidebar = page.getByRole("complementary", {
      name: "Gallery filters",
    });
    const row = (name: string) =>
      sidebar.getByRole("group", { name, exact: true });
    // A row of chips per dimension, none with a count, then the Tags.
    await expect(row("Source").getByRole("button")).toHaveText([
      "AI",
      "Human",
      "Datasets",
    ]);
    await expect(row("Size").getByRole("button")).toHaveText([
      "≤ 10",
      "11–20",
      "21–30",
      "31+",
    ]);
    await expect(row("With").getByRole("button")).toHaveText(["Netlist"]);
    await expect(row("Without").getByRole("button")).toHaveText([
      "Netlist",
      "Reference",
    ]);
    await expect(sidebar.getByRole("heading", { level: 2 })).toHaveText([
      "Tags",
    ]);
    if (width === 1280)
      // At the default width each row keeps its chips on one line.
      for (const name of ["Source", "Size", "With", "Without"])
        expect(
          new Set(
            await row(name)
              .getByRole("button")
              .evaluateAll((chips) =>
                chips.map((chip) =>
                  Math.round(chip.getBoundingClientRect().top),
                ),
              ),
          ).size,
        ).toBe(1);
    const chosen = page.getByRole("group", { name: "Chosen filters" });
    await expect(chosen).toHaveCount(0);
    const search = page.getByRole("searchbox", { name: "Search circuits" });
    await search.fill("LDO");
    await page
      .getByRole("button", { name: "Expand Power", exact: true })
      .click();
    await page.getByTestId("gallery-concept-ldo").click();
    await row("Source")
      .getByRole("button", { name: "Datasets", exact: true })
      .click();
    await row("With")
      .getByRole("button", { name: "Netlist", exact: true })
      .click();
    await expect(page.getByTestId("gallery-tile-community-ldo")).toHaveCount(0);
    await expect(page.getByTestId("gallery-tile-ag-1")).toBeVisible();
    // What is chosen is said once, under the search, in the sidebar's order.
    await expect(chosen.getByRole("button")).toHaveText([
      /^Datasets/u,
      /^With netlist/u,
      /^LDO/u,
      "Clear all",
    ]);
    if (width === 390) {
      // The phone's toggle counts nothing, and the row stays in view with
      // the filters folded away.
      await expect(toggle).not.toContainText(/\d/u);
      await toggle.click();
      await expect(chosen).toBeVisible();
    }
    await chosen.getByRole("button", { name: "Remove Datasets" }).click();
    await expect(page).toHaveURL(
      (url) =>
        !url.searchParams.has("ai") &&
        url.searchParams.get("netlist") === "1" &&
        url.searchParams.get("functions") === "ldo",
    );
    await chosen.getByRole("button", { name: "Clear all" }).click();
    await expect(chosen).toHaveCount(0);
    await expect(search).toHaveValue("LDO");
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get("q") === "LDO" &&
        ["functions", "ai", "netlist"].every(
          (key) => !url.searchParams.has(key),
        ),
    );
    await expect(page.getByTestId("gallery-tile-community-ldo")).toBeVisible();
  });
}

test("filter chips wrap inside the narrowest sidebar, and a filter that empties the wall says so and how to undo it", async ({
  page,
}) => {
  await signIn(page, sessionUser({ displayName: "Reader", isAdmin: true }));
  await serveWall(page, (url) => {
    const liked = url.searchParams.has("liked");
    return {
      entries: liked ? [] : [ENTRY],
      nextCursor: null,
      total: liked ? 0 : 1,
      filterCounts: { attention: 2, netlistable: 12, liked: 0 },
    };
  });
  await page.goto("/");
  const sidebar = page.getByRole("complementary", { name: "Gallery filters" });
  const resize = page.getByRole("separator", {
    name: "Resize Gallery filters",
  });
  await resize.focus();
  await page.keyboard.press("Home");
  await expect(resize).toHaveAttribute(
    "aria-valuenow",
    (await resize.getAttribute("aria-valuemin"))!,
  );
  // At the narrowest sidebar every chip still fits inside it, even in type
  // wider than this machine's (Linux runners draw wider glyphs).
  await page.addStyleTag({
    content: "aside .gallery-chip { letter-spacing: 0.12em; }",
  });
  expect(
    await sidebar.evaluate((aside) => {
      const { left, right } = aside.getBoundingClientRect();
      return [...aside.querySelectorAll(".gallery-chip")]
        .map((chip) => chip.getBoundingClientRect())
        .filter((box) => box.left < left || box.right > right).length;
    }),
  ).toBe(0);
  // Every filter sits above the tags, the account's own included.
  const you = sidebar.getByRole("group", { name: "You", exact: true });
  await expect(you.getByRole("button")).toHaveText([
    "Liked",
    "Needs attention",
  ]);
  const bottomOfYou = (await you.boundingBox())!;
  const tags = (await sidebar
    .getByRole("heading", { name: "Tags" })
    .boundingBox())!;
  expect(bottomOfYou.y + bottomOfYou.height).toBeLessThan(tags.y);

  // An emptied wall names the choice that emptied it, not an empty Gallery.
  await page.getByTestId("gallery-filter-liked").click();
  await expect(page.getByTestId("gallery-mark-empty")).toHaveText(
    "You have not liked any circuits yet.",
  );
  await expect(page.getByTestId("gallery-empty")).toHaveCount(0);
  // Then the filter whose removal brings circuits back, and how many, one
  // click away.
  await expect(page.getByTestId("gallery-way-out")).toHaveText(
    "Remove Liked for 1 circuit.",
  );
  await page.getByTestId("gallery-way-out-liked").click();
  await expect(page.getByTestId(`gallery-tile-${ENTRY.id}`)).toBeVisible();
  await expect(page.getByTestId("gallery-way-out")).toHaveCount(0);
});

test("a linked wall names every choice under the search, and removing one keeps the rest", async ({
  page,
}) => {
  await signIn(page, sessionUser({ isAdmin: true, isOwner: true }));
  await serveWall(page, () => ({
    entries: [],
    nextCursor: null,
    filterCounts: { sim: 0 },
  }));
  await page.goto(
    // 41- is a size from before 31–40 and 41+ merged into 31+.
    "/?tags=virtuoso-exported,ota&parts=0-10,41-&attention=1&liked=1&sim=1&ai=0&subcomponents=0&netlist=0&reference=0",
  );
  const chosen = page.getByRole("group", { name: "Chosen filters" });
  await expect(chosen.getByRole("button")).toHaveText([
    /^Human/u,
    /^From Virtuoso/u,
    /^Top level/u,
    /^≤ 10 components/u,
    /^31\+ components/u,
    /^Simulation passed/u,
    /^Without netlist/u,
    /^Without reference/u,
    /^Liked/u,
    /^Needs attention/u,
    /^OTA/u,
    "Clear all",
  ]);
  await expect(page.getByTestId("gallery-filter-parts-31-")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  for (const key of ["attention", "liked", "sim"])
    await expect(page.getByTestId(`gallery-filter-${key}`)).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  await chosen.getByRole("button", { name: "Remove From Virtuoso" }).click();
  await expect(page).toHaveURL(
    (url) =>
      // A link's concept tag is chosen as its concept (#2751).
      url.searchParams.get("functions") === "ota" &&
      url.searchParams.get("parts") === "0-10,31-" &&
      ["ai", "subcomponents", "netlist", "reference"].every(
        (key) => url.searchParams.get(key) === "0",
      ) &&
      ["attention", "liked", "sim"].every(
        (key) => url.searchParams.get(key) === "1",
      ),
  );
  await chosen.getByRole("button", { name: "Clear all" }).click();
  await expect(chosen).toHaveCount(0);
  await expect(page).toHaveURL((url) =>
    [
      ...["tags", "functions", "parts", "ai", "subcomponents", "netlist"],
      ...["reference", "attention", "liked", "sim"],
    ].every((key) => !url.searchParams.has(key)),
  );
});

test("netlist filter scopes the category and tag counts from a link on, and ignores a late summary", async ({
  page,
}) => {
  const summary = (filtered: boolean) => ({
    tags: [
      { tag: "amplifier", count: filtered ? 1 : 2 },
      { tag: "ota", count: filtered ? 1 : 2 },
      ...(!filtered ? [{ tag: "comparator", count: 1 }] : []),
    ],
    groups: [
      { group: "Amplifiers", count: filtered ? 1 : 3 },
      ...(!filtered ? [{ group: "Conversion", count: 1 }] : []),
    ],
    // A group counts its functions' circuits (#2751).
    functions: [
      { id: "amplifier", count: filtered ? 1 : 2 },
      ...(!filtered
        ? [
            { id: "ota", count: 1 },
            { id: "comparator", count: 1 },
          ]
        : []),
    ],
  });
  const scopes: boolean[] = [];
  let holdFull = false;
  let receiveHeld!: (route: Route) => void;
  const heldRequest = new Promise<Route>((resolve) => {
    receiveHeld = resolve;
  });
  await page.route("**/api/gallery**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/gallery/tags") {
      const filtered = url.searchParams.get("netlistable") === "1";
      scopes.push(filtered);
      if (!filtered && holdFull) {
        receiveHeld(route);
        return;
      }
      return route.fulfill({ json: summary(filtered) });
    }
    if (url.pathname === "/api/gallery")
      return route.fulfill({ json: { entries: [], nextCursor: null } });
    return route.fallback();
  });
  // A linked filter's counts are the first and only ones asked for.
  await page.goto("/?netlist=1");
  const sidebar = page.getByTestId("gallery-tag-sidebar");
  const categoryCount = (name: string) =>
    sidebar
      .getByRole("checkbox", { name, exact: true })
      .locator(".gallery-sidebar-count");
  const amplifierCount = page
    .getByTestId("gallery-concept-amplifier")
    .locator(".gallery-sidebar-count");
  const toggle = page.getByTestId("gallery-filter-netlistable");
  await expect(categoryCount("Amplifiers")).toHaveText("1");
  expect(scopes).toEqual([true]);
  await sidebar
    .getByRole("button", { name: "Expand Amplifiers", exact: true })
    .click();
  await expect(amplifierCount).toHaveText("1");
  await expect(categoryCount("Conversion")).toHaveText("0");
  await toggle.click();
  await expect(categoryCount("Amplifiers")).toHaveText("3");
  await expect(amplifierCount).toHaveText("2");
  await expect(categoryCount("Conversion")).toHaveText("1");
  await toggle.click();
  await expect(categoryCount("Amplifiers")).toHaveText("1");
  await expect(amplifierCount).toHaveText("1");

  // A slower full response must not overwrite the filtered counts restored
  // after it was asked for.
  holdFull = true;
  await toggle.click();
  const held = await heldRequest;
  // Meanwhile the last counts stay, dimmed (#2160).
  const tagGroups = sidebar.locator(".gallery-tag-groups");
  await expect(tagGroups).toHaveAttribute("aria-busy", "true");
  await expect(categoryCount("Amplifiers")).toHaveText("1");
  await expect(amplifierCount).toHaveText("1");
  await toggle.click();
  await expect(tagGroups).toHaveAttribute("aria-busy", "false");
  await expect(categoryCount("Amplifiers")).toHaveText("1");
  const lateResponse = page.waitForResponse((response) =>
    response.url().endsWith("/api/gallery/tags?tier=auto"),
  );
  await held.fulfill({ json: summary(false) });
  await lateResponse;
  await awaitTwoFrames(page);
  await expect(categoryCount("Amplifiers")).toHaveText("1");
  await expect(amplifierCount).toHaveText("1");
});

test("a remembered narrowing loads the wall with its early requests alone", async ({
  page,
}) => {
  const lists: string[] = [];
  let firstListAsked = Number.POSITIVE_INFINITY;
  let wallCodeArrived = Number.POSITIVE_INFINITY;
  // The wall's own code arrives late, as on a slow first visit.
  // The dev server serves the module, the built editor its chunk.
  await page.route(
    "**/{src/components/gallery-feed.tsx,assets/gallery-feed-*.js}*",
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 800));
      wallCodeArrived = Date.now();
      await route.continue();
    },
  );
  await serveWall(page, (url) => {
    firstListAsked = Math.min(firstListAsked, Date.now());
    // The query without the wall's order (#1615), which every wall carries.
    const query = url.searchParams;
    query.delete("order");
    query.delete("seed");
    lists.push(`?${query.toString()}`);
    return { entries: [ENTRY], nextCursor: null, total: 1 };
  });
  await page.addInitScript(() =>
    sessionStorage.setItem(
      "icm.gallery-filters.v1",
      JSON.stringify({
        parts: ["11-20"],
        withoutNetlist: true,
        ai: "human",
        source: "analoggenie",
      }),
    ),
  );
  await page.goto("/");
  await expect(page.locator("a.gallery-tile")).toHaveCount(1);
  // The landing preload asked the remembered query, and the pinned circuits
  // above it (#2758), before the wall's code arrived, and the wall took those
  // answers instead of asking again. The netlist side is never remembered,
  // so it narrows nothing here.
  await page.waitForLoadState("networkidle");
  expect(lists.sort()).toEqual([
    "?source=analoggenie&ai=0&parts=11-20&tier=auto",
    "?source=analoggenie&ai=0&parts=11-20&tier=auto&pinned=1",
  ]);
  expect(firstListAsked).toBeLessThan(wallCodeArrived);
});

// Search.

test("an unfinished feed says it is still searching, not that nothing matches", async ({
  page,
}) => {
  await serveWall(page, (url) => {
    // Hold the tail of the feed open: the fetch never resolves, so the
    // feed stays legitimately incomplete for the whole assertion window.
    if (url.searchParams.get("cursor")) return;
    return {
      entries: [tile("s1", { name: "Ring Oscillator", author: "mei" })],
      nextCursor: "2026-08-20T00:00:00.000Z|older",
      total: 40,
    };
  });
  await page.route("**/api/gallery/tags", (route) =>
    route.fulfill({ json: { tags: [] } }),
  );
  await page.goto("/");
  await expect(page.getByTestId("gallery-tile-s1")).toBeVisible();

  await page.getByTestId("gallery-search").fill("zzz");
  await expect(page.getByTestId("gallery-search-pending")).toHaveText(
    "No matches yet — searching older circuits…",
  );
  await expect(page.getByTestId("gallery-search-empty")).toHaveCount(0);
  await expect(page.getByTestId("gallery-count-panel")).toHaveText(
    "40 circuits · 0 matches so far",
  );
});

test("a search keeps what it found when the window comes back into focus", async ({
  page,
}) => {
  await signIn(page, sessionUser({ displayName: "Reader" }));
  // Newest first, as the server orders them: a full first page, one more.
  const at = (index: number) =>
    new Date(Date.UTC(2026, 8, 20, 0, 0, 60 - index)).toISOString();
  const firstPage = Array.from({ length: 30 }, (_, index) => ({
    ...ENTRY,
    id: index === 3 ? "bandgap-new" : `clock-${index}`,
    name: index === 3 ? "Bandgap reference" : `Clock ${index}`,
    createdAt: at(index),
  }));
  const older = {
    ...ENTRY,
    id: "bandgap-old",
    name: "Bandgap core",
    createdAt: at(40),
  };
  const last = firstPage.at(-1)!;
  let firstPages = 0;
  let searchedPages = 0;
  let holdOlder = false;
  await mockPreviews(page);
  await mockGalleryApi(page, { tags: [] }, async (url, route) => {
    // The pinned circuits above the wall (#2758): none here.
    if (url.searchParams.has("pinned"))
      return route.fulfill({ json: { entries: [], nextCursor: null } });
    if (url.searchParams.has("cursor")) {
      // After the refresh, the older page answers slowly: a wall that
      // dropped it would show one match for all that time.
      if (holdOlder) await new Promise((resolve) => setTimeout(resolve, 4000));
      return route.fulfill({
        json: { entries: [older], total: 31, nextCursor: null },
      });
    }
    firstPages += 1;
    if (url.searchParams.get("q") === "bandgap") searchedPages += 1;
    // A server without search: it answers the words with the whole wall, so
    // the wall keeps narrowing what it loads.
    return route.fulfill({
      json: {
        entries: firstPage,
        total: 31,
        nextCursor: `${last.createdAt}|${last.id}`,
      },
    });
  });
  await page.goto("/");
  await page.getByTestId("gallery-search").fill("bandgap");
  // The words go to the server once typing pauses.
  await expect.poll(() => searchedPages).toBe(1);
  const progress = page.getByTestId("gallery-search-progress");
  await expect(progress).toHaveText("Searched all 31 circuits · 2 matches");
  await expect(page.getByTestId("gallery-tile-bandgap-old")).toBeVisible();
  const before = firstPages;
  holdOlder = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => firstPages).toBe(before + 1);
  // The refreshed newest page leaves the older one it had already read.
  await expect(page.getByTestId("gallery-tile-bandgap-old")).toBeVisible({
    timeout: 1000,
  });
  await expect(page.getByTestId("gallery-tile-bandgap-new")).toBeVisible();
  await expect(progress).toHaveText("Searched all 31 circuits · 2 matches");
});
// Tags.

test("a group chooses all its functions, keeps other groups and shows a mixed choice", async ({
  page,
}) => {
  const queries: string[][] = [];
  await mockGalleryApi(page, { tags: [] }, async (url, route) => {
    // The emptied wall's way-out totals (`limit=1`) are not the wall's query.
    if (url.searchParams.get("limit") !== "1")
      queries.push(
        (url.searchParams.get("functions") ?? "").split(",").filter(Boolean),
      );
    return route.fulfill({ json: { entries: [], nextCursor: null } });
  });
  // A link from before the concept tree names a concept by its tag: it is
  // chosen as that concept (#2751).
  await page.goto("/?tags=buffer");
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("functions") === "buffer" &&
      !url.searchParams.has("tags"),
  );
  const sidebar = page.getByTestId("gallery-tag-sidebar");
  const category = sidebar.getByRole("checkbox", {
    name: "Amplifiers",
    exact: true,
  });
  const buffer = sidebar.getByRole("checkbox", {
    name: "Buffers",
    exact: true,
  });
  const group = sidebar.locator(".gallery-tag-group").filter({
    has: page.getByRole("checkbox", { name: "Amplifiers", exact: true }),
  });
  await expect(category).toHaveAttribute("aria-checked", "false");
  await expect(buffer).toHaveAttribute("aria-checked", "true");
  await category.click();
  await expect(category).toHaveAttribute("aria-checked", "true");
  const functions = group.locator(
    ".gallery-concept-function > .gallery-sidebar-tag",
  );
  expect(await functions.count()).toBeGreaterThan(3);
  await expect(
    group.locator('.gallery-concept-function > [aria-pressed="true"]'),
  ).toHaveCount(await functions.count());
  await expect
    .poll(() => queries.at(-1))
    .toEqual(expect.arrayContaining(["buffer", "amplifier", "ota"]));
  await page.getByTestId("gallery-concept-ota").click();
  await expect(category).toHaveAttribute("aria-checked", "mixed");
  await category.press("Space");
  await expect(category).toHaveAttribute("aria-checked", "true");
  // Collapse is independent of selection, and selected groups can collapse.
  await sidebar
    .getByRole("button", { name: "Collapse Amplifiers", exact: true })
    .click();
  await expect(page.getByTestId("gallery-concept-ota")).toBeHidden();
  await expect(category).toHaveAttribute("aria-checked", "true");
  await page.reload();
  await expect(category).toHaveAttribute("aria-checked", "true");
  await category.press("Enter");
  await expect(category).toHaveAttribute("aria-checked", "false");
  await expect(buffer).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => queries.at(-1)).toEqual(["buffer"]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /^Search & filters/ }).click();
  await category.click();
  await expect(category).toHaveAttribute("aria-checked", "true");
  await category.click();
  await expect(category).toHaveAttribute("aria-checked", "false");
  await expect(buffer).toHaveAttribute("aria-checked", "true");
});

test("the tag sidebar resizes by dragging and keyboard, remembers width and adapts to narrow windows", async ({
  page,
}) => {
  await serveWall(page, () => ({
    entries: [ENTRY],
    nextCursor: null,
    total: 1,
  }));
  await page.route("**/api/gallery/tags", (route) =>
    route.fulfill({ json: { tags: [{ tag: "amplifier", count: 1 }] } }),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  // Invalid saved settings must not break the layout or disable resizing.
  await page.evaluate(() =>
    localStorage.setItem("icm.gallery.sidebarWidth", "invalid"),
  );
  await page.reload();
  const handle = page.getByRole("separator", {
    name: "Resize Gallery filters",
  });
  const slot = page.locator(".gallery-sidebar-slot");
  const expectWidth = async (width: number) => {
    await expect(handle).toHaveAttribute("aria-valuenow", String(width));
    await expect
      .poll(async () => (await slot.boundingBox())?.width)
      .toBe(width);
  };
  const drag = async (delta: number) => {
    const bounds = (await handle.boundingBox())!;
    const x = bounds.x + bounds.width / 2;
    // Below the sticky header, however far focus scrolled the Gallery: a
    // full filter list makes the column taller than the window.
    const y = Math.max(bounds.y, 0) + 100;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta, y + 70, { steps: 5 });
    await page.mouse.up();
  };
  await expectWidth(262);
  await expect(handle).toHaveCSS("cursor", "col-resize");
  await drag(110);
  await expectWidth(372);
  await page.reload();
  await expectWidth(372);
  await drag(-80);
  await expectWidth(292);
  // Releasing away from the edge must terminate the captured drag.
  await page.mouse.move(700, 500);
  await expectWidth(292);
  await handle.focus();
  await page.keyboard.press("ArrowRight");
  await expectWidth(300);
  await page.keyboard.press("Home");
  await expectWidth(180);
  await drag(-100);
  await expectWidth(180);
  await drag(700);
  await expectWidth(420);
  await page.setViewportSize({ width: 800, height: 800 });
  await expectWidth(360);
  await expect(page.locator(".gallery-main")).toHaveJSProperty(
    "scrollWidth",
    await page
      .locator(".gallery-main")
      .evaluate((element) => element.clientWidth),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(handle).toBeHidden();
  await page.getByRole("button", { name: "Search & filters" }).click();
  await expect(page.getByTestId("gallery-tag-sidebar")).toBeVisible();
  // Mobile filters fill their container instead of keeping the desktop width.
  expect((await slot.boundingBox())!.width).toBe(
    (await page.locator(".gallery-browser").boundingBox())!.width,
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await expectWidth(420);
  await page.reload();
  await expectWidth(420);
});

test("the gallery sidebar scrolls to its bottom item without scrolling the page (#2654)", async ({
  page,
}) => {
  await mockPreviews(page);
  const tags = [
    { tag: "amplifier", count: 8 },
    { tag: "bandgap", count: 6 },
    { tag: "adc", count: 4 },
    { tag: "pll", count: 3 },
    { tag: "buck", count: 2 },
    { tag: "lna", count: 2 },
    { tag: "switch", count: 1 },
  ];
  const entries = Array.from({ length: 24 }, (_, index) =>
    tile(`scroll-${index}`),
  );
  await mockGalleryApi(page, { tags }, (_url, route) =>
    route.fulfill({
      json: { entries, nextCursor: null, total: entries.length },
    }),
  );
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.goto("/");
  await expect(page.getByTestId("gallery-tile-scroll-0")).toBeVisible();

  const shell = page.locator(".gallery-shell");
  const sidebar = page.getByTestId("gallery-tag-sidebar");
  const lastGroup = sidebar.locator(".gallery-tag-group").last();
  const lastGroupToggle = lastGroup.locator(".gallery-tag-group-expand");

  const measure = () =>
    page.evaluate(() => {
      const s = document.querySelector(".gallery-shell")!;
      const c = document.querySelector(".gallery-chrome")!;
      const a = document.querySelector('[data-testid="gallery-tag-sidebar"]')!;
      const f = document.querySelector('[data-testid="gallery-footnote"]')!;
      return {
        shellTop: s.getBoundingClientRect().top + s.clientTop,
        shellBottom:
          s.getBoundingClientRect().top + s.clientTop + s.clientHeight,
        chromeBottom: c.getBoundingClientRect().bottom,
        sidebarTop: a.getBoundingClientRect().top,
        sidebarBottom: a.getBoundingClientRect().bottom,
        sidebarHeight: a.getBoundingClientRect().height,
        footnoteTop: f.getBoundingClientRect().top,
      };
    });

  // At scrollTop = 0, the sidebar must fit inside the viewport so scrolling
  // only the sidebar reaches its actual last group and last tag without
  // scrolling the page.
  expect(await shell.evaluate((el) => el.scrollTop)).toBe(0);
  await expect
    .poll(async () =>
      sidebar.evaluate((el) => el.scrollHeight > el.clientHeight),
    )
    .toBe(true);
  const atTop = await measure();
  expect(atTop.sidebarBottom).toBeLessThanOrEqual(atTop.shellBottom + 1);

  await sidebar.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  expect(await shell.evaluate((el) => el.scrollTop)).toBe(0);
  const lastToggleBox = (await lastGroupToggle.boundingBox())!;
  expect(lastToggleBox.y).toBeGreaterThanOrEqual(atTop.sidebarTop - 1);
  expect(lastToggleBox.y + lastToggleBox.height).toBeLessThanOrEqual(
    atTop.shellBottom + 1,
  );

  await lastGroupToggle.click();
  const lastTag = lastGroup.locator(".gallery-sidebar-tag").last();
  await expect(lastTag).toBeVisible();
  await sidebar.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  expect(await shell.evaluate((el) => el.scrollTop)).toBe(0);
  const lastTagBox = (await lastTag.boundingBox())!;
  expect(lastTagBox.y).toBeGreaterThanOrEqual(atTop.sidebarTop - 1);
  expect(lastTagBox.y + lastTagBox.height).toBeLessThanOrEqual(
    atTop.shellBottom + 1,
  );
  await lastTag.click();
  await expect(lastTag).toHaveAttribute("aria-pressed", "true");
  expect(await shell.evaluate((el) => el.scrollTop)).toBe(0);

  // Scrolling the page past the tabs and search lets the sticky sidebar grow
  // to fill the freed height while still staying inside the viewport.
  await shell.evaluate((el) => {
    el.scrollTop = 300;
  });
  await expect
    .poll(async () =>
      sidebar.evaluate((el) => el.getBoundingClientRect().height),
    )
    .toBeGreaterThan(atTop.sidebarHeight + 50);
  const afterScroll = await measure();
  expect(afterScroll.sidebarBottom).toBeLessThanOrEqual(
    afterScroll.shellBottom + 1,
  );

  // At the bottom of the wall, the sidebar stays between the sticky header
  // and the footnote without being pushed under the header.
  await shell.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect
    .poll(async () => {
      const m = await measure();
      return (
        m.sidebarTop >= m.chromeBottom - 1 &&
        m.sidebarBottom <= m.footnoteTop + 1
      );
    })
    .toBe(true);
});

test("a short wall is not stretched by the sticky sidebar and keeps its last tag reachable (#2654)", async ({
  page,
}) => {
  await mockPreviews(page);
  await mockGalleryApi(
    page,
    { tags: [{ tag: "amplifier", count: 1 }] },
    (_url, route) =>
      route.fulfill({
        json: { entries: [tile("only-1")], nextCursor: null, total: 1 },
      }),
  );
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.goto("/");
  await expect(page.getByTestId("gallery-tile-only-1")).toBeVisible();

  const shell = page.locator(".gallery-shell");
  const sidebar = page.getByTestId("gallery-tag-sidebar");
  const lastGroup = sidebar.locator(".gallery-tag-group").last();
  const lastGroupToggle = lastGroup.locator(".gallery-tag-group-expand");

  // With one tile, the sidebar stays inside the remaining viewport height
  // above the footnote instead of creating a spurious page scrollbar.
  const layout = await page.evaluate(() => {
    const s = document.querySelector(".gallery-shell")!;
    const a = document.querySelector('[data-testid="gallery-tag-sidebar"]')!;
    const f = document.querySelector('[data-testid="gallery-footnote"]')!;
    return {
      shellScrollHeight: s.scrollHeight,
      shellClientHeight: s.clientHeight,
      shellBottom: s.getBoundingClientRect().top + s.clientTop + s.clientHeight,
      sidebarTop: a.getBoundingClientRect().top,
      sidebarBottom: a.getBoundingClientRect().bottom,
      footnoteTop: f.getBoundingClientRect().top,
      footnoteBottom: f.getBoundingClientRect().bottom,
    };
  });
  expect(layout.shellScrollHeight).toBeLessThanOrEqual(
    layout.shellClientHeight + 1,
  );
  expect(layout.sidebarBottom).toBeLessThanOrEqual(layout.footnoteTop + 1);
  expect(layout.footnoteBottom).toBeLessThanOrEqual(layout.shellBottom + 1);

  await sidebar.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await lastGroupToggle.click();
  const lastTag = lastGroup.locator(".gallery-sidebar-tag").last();
  await expect(lastTag).toBeVisible();
  await sidebar.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const lastTagBox = (await lastTag.boundingBox())!;
  expect(lastTagBox.y).toBeGreaterThanOrEqual(layout.sidebarTop - 1);
  expect(lastTagBox.y + lastTagBox.height).toBeLessThanOrEqual(
    layout.footnoteTop + 1,
  );
  expect(await shell.evaluate((el) => el.scrollTop)).toBe(0);
});

test("the tag menu multi-selects and a tile's tag joins the selection", async ({
  page,
}) => {
  const listQueries: string[] = [];
  await mockPreviews(page);
  const tags = [
    { tag: "amplifier", count: 3 },
    { tag: "adc", count: 2 },
    { tag: "pll", count: 1 },
  ];
  const functions = tags.map(({ tag, count }) => ({ id: tag, count }));
  await mockGalleryApi(page, { tags, functions }, async (url, route) => {
    listQueries.push(url.searchParams.get("functions") ?? "");
    return route.fulfill({
      json: { entries: [tile("t-pll", classified(["pll"]))], nextCursor: null },
    });
  });

  await page.goto("/");
  // Two tags ask for either of them, and the link carries both.
  const sidebar = page.getByTestId("gallery-tag-sidebar");
  for (const group of ["Amplifiers", "Conversion"])
    await sidebar
      .getByRole("button", { name: `Expand ${group}`, exact: true })
      .click();
  // A group's name and its tags share one type and rhythm; a tag row stays
  // a compact line, its box starting where its group's name does.
  const amplifier = page.getByTestId("gallery-concept-amplifier");
  expect((await amplifier.boundingBox())!.height).toBeLessThanOrEqual(28);
  const rhythm = await sidebar
    .getByRole("checkbox", { name: "Amplifiers", exact: true })
    .evaluate((summary) => {
      const group = summary.closest(".gallery-tag-group")!;
      const items = [
        ...group.querySelectorAll<HTMLElement>(".gallery-sidebar-tag"),
      ];
      const own = getComputedStyle(summary);
      const item = getComputedStyle(items[0]!);
      const name = summary.querySelector(".gallery-tag-group-name")!;
      const check = items[0]!.querySelector(".gallery-tag-check")!;
      return {
        same: own.fontFamily === item.fontFamily && own.color === item.color,
        font: [own.fontSize, own.fontWeight, own.paddingTop, own.paddingBottom],
        groupMarginBottom: getComputedStyle(group).marginBottom,
        itemGap:
          items[1]!.getBoundingClientRect().top -
          items[0]!.getBoundingClientRect().bottom,
        tagIndent:
          check.getBoundingClientRect().left -
          name.getBoundingClientRect().left,
      };
    });
  expect(rhythm).toEqual({
    same: true,
    // With a mouse, rows sit about a tenth closer than touch rows.
    font: ["12px", "600", "4.5px", "4.5px"],
    groupMarginBottom: "4px",
    itemGap: 1,
    tagIndent: 0,
  });
  await page.getByTestId("gallery-concept-amplifier").click();
  await page.getByTestId("gallery-concept-adc").click();
  await expect(page).toHaveURL(
    /functions=amplifier%2Cadc|functions=amplifier,adc/,
  );
  await expect.poll(() => listQueries.at(-1)).toBe("amplifier,adc");

  // Clearing asks for the full wall; a tile's tag chip re-enters selection.
  await page.getByTestId("gallery-filters-clear").click();
  await expect.poll(() => listQueries.at(-1)).toBe("");
  // Its group opens by itself to show the choice.
  await page.getByTestId("gallery-tile-tag-t-pll-pll").click();
  await expect(page.getByTestId("gallery-concept-pll")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect.poll(() => listQueries.at(-1)).toBe("pll");
});

// The editor's Gallery panel.

test("the editor's Gallery search keeps focus through pending queries and ignores an older response", async ({
  page,
}) => {
  await mockGallery(page, [ENTRY]);
  let releaseOld: (() => void) | undefined;
  await page.route(
    (url) => url.pathname === "/api/gallery" && url.searchParams.has("q"),
    async (route) => {
      const query = new URL(route.request().url()).searchParams.get("q");
      if (query === "old")
        await new Promise<void>((resolve) => {
          releaseOld = resolve;
        });
      await route.fulfill({
        json: {
          entries: query === "new" ? [{ ...ENTRY, name: "new result" }] : [],
          nextCursor: null,
          total: query === "new" ? 1 : 0,
          search: query,
        },
      });
    },
  );
  await openEditor(page);
  await page.getByTestId("examples-toggle").click();
  const search = page.getByTestId("examples-panel-search");
  await search.fill("old");
  await expect.poll(() => Boolean(releaseOld)).toBe(true);
  await expect(search).toBeFocused();
  await search.press("ControlOrMeta+A");
  await search.pressSequentially("new");
  const card = page.getByTestId(`gallery-example-${ENTRY.id}`);
  await expect(card).toContainText("new result");
  const oldResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/gallery" && url.searchParams.get("q") === "old"
    );
  });
  releaseOld!();
  await (await oldResponse).finished();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("new");
  await expect(card).toContainText("new result");
});

test("the editor's Gallery discards pending data from the previous account", async ({
  page,
}) => {
  // Closing and reopening the panel invalidates the same way.
  await mockGallery(page, [ENTRY]);
  let requests = 0;
  let releaseOld: (() => void) | undefined;
  let signedOut = false;
  await page.route(
    (url) => url.pathname === "/api/gallery",
    async (route) => {
      const request = ++requests;
      if (request === 1)
        await new Promise<void>((resolve) => {
          releaseOld = resolve;
        });
      await route.fulfill({
        json: {
          entries: [
            {
              ...ENTRY,
              name: signedOut
                ? "Signed out"
                : request === 1
                  ? "Old account"
                  : "Current account",
            },
          ],
          nextCursor: null,
          total: 1,
        },
      });
    },
  );
  await openEditor(page);
  await page.getByTestId("examples-toggle").click();
  await expect.poll(() => Boolean(releaseOld)).toBe(true);
  const accountChanged = () =>
    page.evaluate(() => window.dispatchEvent(new Event("icm-account-changed")));
  await accountChanged();
  const card = page.getByTestId(`gallery-example-${ENTRY.id}`);
  await expect(card).toContainText("Current account");
  const oldResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/gallery",
  );
  releaseOld!();
  await (await oldResponse).finished();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(card).toContainText("Current account");
  await expect(page.getByTestId("examples-panel-count")).toHaveText(
    "1 circuit",
  );
  // Signed out, the panel reads the Gallery anew, as anyone does.
  signedOut = true;
  await accountChanged();
  await expect(card).toContainText("Signed out");
});

test("Gallery copies SKY130 dependencies with preview, repeat placement and atomic undo", async ({
  page,
}) => {
  const source = exampleProject("simulation-common-source.icproj.json");
  const count = source.documents.find((d) => d.id === source.topDocumentId)!
    .instances.length;
  await mockGallery(page, [{ ...ENTRY, tags: ["clock"] }], source);
  await openEditor(page);
  await page.getByTestId("examples-toggle").click();
  const panel = page.getByTestId("examples-panel");
  await expect(panel.getByTestId("examples-panel-tag-toggle")).toHaveCount(0);
  const search = panel.getByTestId("examples-panel-search");
  await expect(search).toHaveAttribute("placeholder", "Search Gallery…");
  await search.fill("clock");
  await expect(page.getByTestId(`gallery-example-${ENTRY.id}`)).toBeVisible();
  await search.fill("");
  await page.getByTestId(`gallery-example-${ENTRY.id}`).click();
  const instances = page.getByTestId("instance-count");
  const canvas = page.getByTestId("schematic-canvas");
  const box = await canvas.boundingBox();
  if (!box) throw new Error("Canvas is not measurable");
  await page.mouse.move(box.x + 260, box.y + 220);
  await expect(page.getByTestId("copy-placement-preview")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(instances).toHaveText("0");
  await page.getByTestId(`gallery-example-${ENTRY.id}`).click();
  await page.mouse.move(box.x + 260, box.y + 220);
  await page.keyboard.press("r");
  await canvas.click({ position: { x: 260, y: 220 } });
  await expect(instances).toHaveText(String(count));
  await expect(page.getByTestId("copy-placement-preview")).toBeVisible();
  await canvas.click({ position: { x: 600, y: 380 } });
  await expect(instances).toHaveText(String(count * 2));
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+z");
  await expect(instances).toHaveText(String(count));
  await page.keyboard.press("Control+z");
  await expect(instances).toHaveText("0");
  await page.keyboard.press("Control+Shift+z");
  await expect(instances).toHaveText(String(count));
});

test("Editor Gallery gives tags one column only after widening beyond three circuit columns", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 950 });
  const clockEntries = Array.from({ length: 30 }, (_, i) => ({
    ...ENTRY,
    id: `clock-${i}`,
    tags: ["clock"],
    name: `Clock ${i}`,
  }));
  let olderRequests = 0;
  await mockPreviews(page);
  const summary = {
    tags: [
      { tag: "clock", count: 30 },
      { tag: "bandgap", count: 1 },
    ],
    groups: [{ group: "Bias & references", count: 1 }],
  };
  await mockGalleryApi(page, summary, async (url, route) => {
    if (url.searchParams.get("tags")?.split(",").includes("bandgap")) {
      return route.fulfill({
        json: {
          entries: [
            {
              ...ENTRY,
              id: "bias",
              name: "Bandgap reference",
              author: "Lin",
              tags: ["bandgap"],
            },
          ],
          total: 1,
          nextCursor: null,
        },
      });
    }
    const older = url.searchParams.has("cursor");
    if (older) olderRequests++;
    return route.fulfill({
      json: {
        entries: older
          ? [
              {
                ...ENTRY,
                id: "bias",
                name: "Bandgap reference",
                author: "Lin",
                tags: ["bandgap"],
              },
            ]
          : clockEntries,
        total: 31,
        nextCursor: older ? null : "older",
      },
    });
  });
  await openEditor(page, "/editor?new=1");
  await page.getByTestId("examples-toggle").click();
  const panel = page.getByTestId("examples-panel");
  const tags = panel.getByTestId("examples-panel-tags");
  const cards = panel.locator(".shapes-example-card");
  const columns = () =>
    panel
      .locator(".shapes-example-list")
      .evaluate(
        (e) => getComputedStyle(e).gridTemplateColumns.split(" ").length,
      );
  const resize = async (width: number) => {
    const handle = await page
      .getByTestId("library-resize-handle")
      .boundingBox();
    const box = await panel.boundingBox();
    if (!handle || !box) throw new Error("Gallery cannot be measured");
    await page.mouse.move(handle.x + handle.width / 2, handle.y + 100);
    await page.mouse.down();
    await page.mouse.move(
      handle.x + handle.width / 2 + width - box.width,
      handle.y + 100,
      { steps: 10 },
    );
    await page.mouse.up();
    // The dock animates after pointer-up; settle before grabbing its next edge.
    await expect
      .poll(async () => Math.abs((await panel.boundingBox())!.width - width))
      .toBeLessThan(2);
  };
  await expect(cards).toHaveCount(30);
  await resize(640);
  await expect(tags).toBeHidden();
  await expect.poll(columns).toBe(3);
  await resize(720);
  await expect(tags).toBeVisible();
  await expect.poll(columns).toBe(3);
  const bias = tags.getByRole("checkbox", {
    name: "Bias & references",
    exact: true,
  });
  await expect(bias).toContainText("1");
  await tags
    .getByRole("button", { name: "Expand Bias & references", exact: true })
    .click();
  await tags.getByTestId("gallery-tag-option-bandgap").click();
  await expect(panel.getByTestId("gallery-example-bias")).toBeVisible();
  expect(olderRequests).toBe(0);
  await expect(cards).toHaveCount(1);
  await expect(panel.getByTestId("examples-panel-count")).toHaveText(
    "31 circuits · 1 match",
  );
  // Searching within a tag is the examples-panel "gallery panel view" tests.
  await resize(320);
  await expect(tags).toBeHidden();
  await expect(panel.getByTestId("gallery-example-bias")).toBeVisible();
  await expect(panel.getByTestId("examples-panel-search")).toBeVisible();
  await panel.getByTestId("examples-panel-clear-tags").click();
  await expect(cards).toHaveCount(30);
  await panel.locator(".examples-panel-results").evaluate((e) => {
    e.scrollTop = e.scrollHeight;
  });
  await expect(cards).toHaveCount(31);
  await resize(900);
  await expect(tags).toBeVisible();
  await expect.poll(columns).toBe(4);
  await bias.click();
  await expect(cards).toHaveCount(1);
  await bias.click();
  await panel.locator(".examples-panel-results").evaluate((e) => {
    e.scrollTop = e.scrollHeight;
  });
  await expect(cards).toHaveCount(31);
});

test("the Examples panel guards dirty work before opening an entry", async ({
  page,
}) => {
  await mockGallery(page, [ENTRY]);
  await page.goto("/editor");
  await placeResistors(page, [300, 380, 460]);
  await expect(page.getByTestId("hit-R1")).toHaveCount(1);
  await page.getByTestId("examples-toggle").click();
  const panel = page.getByTestId("examples-panel");
  await expect(panel).toHaveAttribute("data-open", "true");
  const card = panel.getByTestId(`gallery-example-${ENTRY.id}`);
  await expect(card).toBeVisible();
  await expect(card).toContainText(ENTRY.name);
  await expect(card).toContainText(ENTRY.author);
  // The panel replaced the bundled list with the shared gallery source.
  await expect(
    panel.getByTestId("shapes-example-common-source-amplifier"),
  ).toHaveCount(0);

  await card.click();
  const dialog = page.getByRole("dialog", {
    name: "Unsaved changes",
  });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Stay" }).click();
  await expect(page.getByTestId("hit-R1")).toHaveCount(1);

  await card.click();
  await dialog.getByRole("button", { name: "Continue without saving" }).click();
  await awaitEditorReady(page);
  await expectStatus(page, `Opened gallery circuit: ${ENTRY.name}`);
  await expect(page.getByTestId("hit-R1")).toHaveCount(0);
});

test("returns to the same Gallery position before a held refresh, scoped to its reader (#2851)", async ({
  page,
}) => {
  let reader: ReturnType<typeof sessionUser> | null = null;
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({ json: { user: reader } }),
  );
  const entries = Array.from({ length: 30 }, (_, i) => tile("wall-" + i));
  let failRefresh = false;
  let release: (() => void) | undefined;
  let held: Promise<void> | undefined;
  await mockGalleryApi(page, { tags: [], groups: [] }, async (url, route) => {
    await held;
    if (failRefresh && url.searchParams.has("pinned"))
      return route.fulfill({ status: 503 });
    await route.fulfill({
      headers: {
        "X-Gallery-Reader": reader
          ? encodeURIComponent(
              JSON.stringify([reader.id, reader.role, false, false, ""]),
            )
          : "null",
      },
      json: {
        entries: url.searchParams.has("pinned") ? [] : entries,
        nextCursor: null,
      },
    });
  });
  await mockPreviews(page);
  await page.goto("/");
  const shell = page.getByTestId("gallery-feed");
  const card = page.getByTestId("gallery-tile-wall-0");
  await expect(card).toBeVisible();
  for (const leaving of [
    "analytics",
    "shelf",
    "persisted",
    "account",
  ] as const) {
    await shell.evaluate((el) => {
      el.scrollTop = 400;
    });
    const y = await shell.evaluate((el) => el.scrollTop);
    expect(y).toBeGreaterThan(200);
    held = new Promise((resolve) => {
      release = resolve;
    });
    if (leaving === "shelf") {
      await page
        .getByTestId("gallery-view-shelf")
        .evaluate((el: HTMLElement) => el.click());
      await page
        .getByTestId("gallery-view-gallery")
        .evaluate((el: HTMLElement) => el.click());
    } else if (leaving === "persisted") {
      await page.evaluate(() =>
        window.dispatchEvent(
          new PageTransitionEvent("pagehide", { persisted: true }),
        ),
      );
      await expect(shell).toBeHidden();
      reader = sessionUser();
      await page.evaluate(() =>
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: true }),
        ),
      );
    } else {
      await page.evaluate(() => window.location.assign("/analytics"));
      await page.waitForURL("**/analytics");
      if (leaving === "account") reader = null;
      await page.locator(".analytics-home").click();
    }
    const withdrawn = entries.at(-1)!.id;
    const replacement = "new-" + leaving;
    entries[entries.length - 1] = tile(replacement);
    try {
      if (leaving === "account" || leaving === "persisted") {
        await expect(page.getByTestId("gallery-loading")).toBeVisible();
        await expect(card).toHaveCount(0);
      } else {
        await expect(card).toBeVisible();
        await expect
          .poll(() => shell.evaluate((el) => el.scrollTop))
          .toBeCloseTo(y, 0);
      }
    } finally {
      failRefresh = leaving === "shelf";
      release!();
      held = undefined;
    }
    if (failRefresh) {
      const notice = page.getByTestId("gallery-more-failed");
      await expect(notice).toBeVisible();
      await expect(card).toBeVisible();
      failRefresh = false;
      await notice
        .getByRole("button", { name: "Retry" })
        .evaluate((el: HTMLElement) => el.click());
    }
    await expect(page.getByTestId("gallery-tile-" + replacement)).toBeVisible();
    await expect(page.getByTestId("gallery-tile-" + withdrawn)).toHaveCount(0);
    await expect(card).toBeVisible();
  }
});

test("discards the old reader's tiles when a delayed continuation belongs to the next reader (#2851)", async ({
  page,
}) => {
  let reader: ReturnType<typeof sessionUser> | null = null;
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({ json: { user: reader } }),
  );
  const scope = () =>
    reader
      ? encodeURIComponent(
          JSON.stringify([reader.id, reader.role, false, false, ""]),
        )
      : "null";
  const oldTiles = Array.from({ length: 30 }, (_, i) => tile("old-" + i));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await mockGalleryApi(page, { tags: [], groups: [] }, async (url, route) => {
    const tail = url.searchParams.has("cursor");
    if (tail) await gate;
    const pinned = url.searchParams.has("pinned");
    return route.fulfill({
      headers: { "X-Gallery-Reader": scope() },
      json: {
        entries: pinned
          ? []
          : tail
            ? [tile("wrong-tail")]
            : reader
              ? [tile("fresh-head")]
              : oldTiles,
        nextCursor: pinned || reader ? null : "next",
      },
    });
  });
  await mockPreviews(page);
  await page.goto("/");
  await expect(page.getByTestId("gallery-tile-old-0")).toBeVisible();
  const pendingTail = page.waitForRequest(
    (request) => new URL(request.url()).searchParams.get("cursor") === "next",
  );
  await page.getByTestId("gallery-sentinel").scrollIntoViewIfNeeded();
  await pendingTail;
  reader = sessionUser();
  release();
  await expect(page.getByTestId("gallery-tile-fresh-head")).toBeVisible();
  await expect(page.getByTestId("gallery-tile-old-0")).toHaveCount(0);
  await expect(page.getByTestId("gallery-tile-wrong-tail")).toHaveCount(0);
});

test("Cite names the inspected revision and rechecks access on download", async ({
  page,
}) => {
  const revisionId = "ab123456-1111-4111-8111-aaaa12345678";
  const entryId = ENTRY.id;
  const path = "/g/g-ring/r/" + revisionId;
  const citation = {
    text: "张. OTA. " + revisionId,
    bibtex: "@misc{ota, title={OTA}}",
    url: "https://analog-canvas.tokenzhang.com" + path,
  };
  await serveWall(page, () => ({
    entries: [{ ...ENTRY, revisionId }],
    nextCursor: null,
  }));
  let status = "previous";
  let grant = revisionId;
  await page.route("**/api/gallery/g-ring/revisions/" + revisionId, (route) =>
    route.fulfill({
      json: {
        entryId,
        revisionId,
        status,
        ...(status === "previous"
          ? {
              citation,
              projectText: "{}",
              rights: {
                revision: grant,
                scope: ["drawing"],
                mode: "open-circuit",
                license: "CC0-1.0",
              },
            }
          : {}),
      },
    }),
  );
  await page.goto("/");
  await page.getByTestId("gallery-tile-g-ring").click();
  await page.getByRole("link", { name: "Cite", exact: true }).click();
  await expect(page).toHaveURL(path);
  // Keep the clipboard local to this page, including under parallel workers.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        async write(items: ClipboardItem[]) {
          const text = await items[0]?.getType("text/plain");
          document.body.dataset.copied = await text?.text();
        },
      },
    });
  });
  for (const [name, value] of Object.entries({
    "Copy plain text": citation.text,
    "Copy BibTeX": citation.bibtex,
    "Copy link": citation.url,
  })) {
    await page.getByRole("button", { name, exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => document.body.dataset.copied))
      .toBe(value);
  }
  grant = "different";
  await page.reload();
  await expect(page.getByText(/Could not check this revision/)).toBeVisible();
  await expect(page.getByText(citation.text)).toHaveCount(0);
  grant = revisionId;
  await page.reload();
  await expect(page.getByText(citation.text)).toBeVisible();
  status = "restricted";
  await page.getByRole("button", { name: "Download Project" }).click();
  await expect(page.getByText(/withdrawn or restricted/i)).toBeVisible();
  await expect(page.getByText(citation.text)).toHaveCount(0);
  status = "pruned";
  await page.reload();
  await expect(page.getByText(/files are unavailable/i)).toBeVisible();
  await expect(page.getByText(path)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Download Project" }),
  ).toHaveCount(0);
});
test("brand discovery keeps the wall open and Share only offers routes", async ({
  page,
}) => {
  await mockGallery(page, [ENTRY]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const brand = page.getByRole("button", { name: "Analog Canvas menu" });
  await expect(brand).toBeVisible({ timeout: 2000 });
  await brand.press("Enter");
  const menu = page.getByRole("navigation", { name: "Analog Canvas" });
  await expect(
    menu.getByRole("link", { name: "Plugins", exact: true }),
  ).toHaveAttribute("href", "/plugins");
  await page.keyboard.press("Tab");
  await expect(menu.getByRole("link", { name: /^What's new/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(brand).toBeFocused();
  await page
    .getByRole("button", { name: "Share to Gallery", exact: true })
    .click();
  const guide = page.getByRole("group", { name: "Share and contribute" });
  for (const href of ["/editor", "/?view=shelf", "/review"])
    await expect(guide.locator(`a[href="${href}"]`)).toBeVisible();
  await expect(page).toHaveURL("/");
});

test("a reuse click reads the tree while the opened card is still downloading", async ({
  page,
}) => {
  await mockGallery(page, [{ ...ENTRY, reuseCount: 1 }]);
  await mockPreviews(page);
  const card = await holdScript(page, "**/gallery-reading-card-*.js");
  let reads = 0;
  await page.route("**/api/gallery/*/tree", (route) => {
    reads++;
    return route.fulfill({
      json: { current: ENTRY, upstream: [], downstream: [], unavailable: true },
    });
  });
  await page.goto("/");
  const reuse = page.getByRole("button", {
    name: "1 public reuse of Ring Oscillator",
  });
  try {
    await reuse.hover();
    await card.downloading();
    expect(reads).toBe(0);
    await reuse.click();
    await expect.poll(() => reads).toBe(1);
  } finally {
    card.resume();
  }
  await expect(
    page.getByRole("region", { name: "Circuit tree" }),
  ).toContainText("Source unavailable");
  expect(reads).toBe(1);
});

test.describe("Contributor portfolio", () => {
  test.use({ hasTouch: true });
  test("a phone starts its circuit summary before the detail script arrives", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const script = await holdScript(page, "**/phone-circuit-page-*.js");
    let reads = 0;
    await page.route("**/api/gallery/g-ring?summary=1", (route) => {
      reads++;
      return route.fulfill({ status: 404 });
    });
    try {
      await page.goto("/g/g-ring#tree", { waitUntil: "commit" });
      await script.downloading();
      await expect.poll(() => reads).toBe(1);
    } finally {
      script.resume();
    }
    await expect(
      page.getByText("This circuit is not in the Gallery."),
    ).toBeVisible();
    expect(reads).toBe(1);
  });
  test("a card's views are explained on touch; Insights pick a period and outlast a profile recheck", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    // Ninety days of counting, so every period shows different days.
    await page.clock.setFixedTime(new Date("2027-04-01T12:00:00Z"));
    const work = { ...ENTRY, reuseCount: 3, likes: 2, views: 11 };
    await mockGallery(page, [work]);
    await mockPreviews(page);
    const counted: string[] = [];
    await page.route("**/api/gallery/*/view", (r) => {
      counted.push(r.request().url());
      return r.fulfill({ json: { recorded: true } });
    });
    await page.route("**/api/gallery/bylines?*", (r) =>
      r.fulfill({
        json: {
          cards: [
            { id: work.id, author: "Kai", username: "kai_1", fixers: [] },
          ],
        },
      }),
    );
    let overviews = 0;
    let weekReads = 0;
    const delayed = Promise.withResolvers<void>();
    const sent = Promise.withResolvers<void>();
    await page.route("**/api/gallery/portfolio/kai_1?*", (r) => {
      const params = new URL(r.request().url()).searchParams;
      const period = params.get("insights");
      const week = period === "7";
      if (period === "90") {
        return delayed.promise
          .then(() => r.fulfill({ status: 503 }))
          .finally(() => sent.resolve());
      }
      if (week && !weekReads++) return r.fulfill({ status: 503 });
      if (period)
        return r.fulfill({
          json: {
            since: "2026-11-20",
            views: week ? 4 : 11,
            start: week ? "2026-12-13" : "2026-11-20",
            end: "2026-12-19",
            daily: week
              ? [{ day: "2026-12-19", views: 4 }]
              : [
                  { day: "2026-11-20", views: 7 },
                  { day: "2026-12-19", views: 4 },
                ],
            entries: [
              {
                id: work.id,
                name: work.name,
                views: week ? 4 : 11,
                likes: 2,
                reuses: 3,
              },
            ],
            more: false,
            quiet: 2,
            reused: true,
          },
        });
      if (params.has("records"))
        return r.fulfill({
          json: {
            reuses: [
              {
                id: "child",
                name: "Output stage",
                author: "Sam",
                at: ENTRY.createdAt,
                sourceId: work.id,
                sourceName: work.name,
                revision: "rev1",
              },
            ],
            reviews: [],
            fixes: [],
          },
        });
      overviews++;
      return r.fulfill({
        json: {
          username: "kai_1",
          displayName: "Kai",
          insights: true,
          pins: [],
          entries: [work],
          counts: { circuits: 1, reuses: 1, reviews: 0, fixes: 0 },
        },
      });
    });
    await page.goto("/");
    const eye = page.getByRole("button", { name: /^11 views\./ });
    await eye.tap();
    await expect(page.getByText(/counts once a day/)).toBeVisible();
    await expect(page).toHaveURL("/");
    // Its explanation is no view; opening the circuit is.
    expect(counted).toEqual([]);
    await page.keyboard.press("Escape");
    await page.goto("/@kai_1#insights");
    const insights = page.getByRole("region", { name: "Views" });
    await expect(insights).toContainText("Nov 20");
    await expect(insights.getByRole("row").last()).toContainText("11");
    await expect(insights).toContainText(
      "2 other circuits had no views in this period.",
    );
    // Reuses is a column only because this circuit has some.
    await expect(
      insights.getByRole("columnheader", { name: "Reuses" }),
    ).toBeVisible();
    const pending = page.waitForRequest(/insights=90/);
    await insights.getByRole("combobox").selectOption("90");
    await pending;
    await insights.getByRole("combobox").selectOption("7");
    await expect(insights).toContainText("Insights unavailable.");
    await expect(insights.getByRole("table")).toHaveCount(0);
    await insights.getByRole("button", { name: "Retry" }).click();
    await expect(insights.getByRole("row").last()).toContainText("4");
    delayed.resolve();
    await sent.promise;
    await awaitTwoFrames(page);
    await expect(insights.getByRole("combobox")).toHaveValue("7");
    await expect(insights).toContainText("Dec 13");
    await expect(insights).toContainText("Dec 19");
    await expect(insights.getByRole("row").last()).toContainText("4");
    await expect(
      insights.getByRole("link", { name: ENTRY.name }),
    ).toHaveAttribute("href", "/g/" + work.id);
    await page.getByRole("button", { name: "Contributions 1" }).tap();
    const records = page.locator(".portfolio-records");
    await expect(records).toContainText(
      work.name + " reused in Output stage by Sam",
    );
    await expect(
      records.getByRole("link", { name: "Output stage" }),
    ).toHaveAttribute("href", "/g/child");
    await page.getByRole("button", { name: "Insights" }).tap();
    await expect(insights).toContainText("Nov 20");
    // A page restored from the back-forward cache rechecks the profile and
    // keeps what it shows until the answer arrives.
    expect(overviews).toBe(1);
    await page.evaluate(() =>
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: true }),
      ),
    );
    await expect.poll(() => overviews).toBe(2);
    await expect(insights).toContainText("Nov 20");
  });
  test("Insights draw the whole week before counting reaches a week, with no period to choose", async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date("2026-12-21T12:00:00Z"));
    await mockGallery(page, [ENTRY]);
    await mockPreviews(page);
    await page.route("**/api/gallery/portfolio/kai_1?*", (r) => {
      const params = new URL(r.request().url()).searchParams;
      if (params.get("insights") === "7")
        return r.fulfill({
          json: {
            since: "2026-12-20",
            start: "2026-12-20",
            end: "2026-12-21",
            views: 3,
            daily: [{ day: "2026-12-21", views: 3 }],
            entries: [],
            more: false,
            quiet: 1,
            reused: false,
          },
        });
      return r.fulfill({
        json: {
          username: "kai_1",
          displayName: "Kai",
          insights: true,
          pins: [],
          entries: [ENTRY],
          counts: { circuits: 1, reuses: 0, reviews: 0, fixes: 0 },
        },
      });
    });
    await page.goto("/@kai_1#insights");
    const insights = page.getByRole("region", { name: "Views" });
    await expect(insights).toContainText("Last 7 days");
    await expect(insights.getByRole("combobox")).toHaveCount(0);
    // Seven days, the five before counting began shaded.
    await expect(insights.locator(".insights-trend span")).toHaveCount(7);
    await expect(insights.locator(".insights-trend .uncounted")).toHaveCount(5);
    await expect(insights).toContainText("Dec 15");
    await expect(insights).toContainText("Counting began Dec 20.");
    await expect(insights.getByRole("table")).toHaveCount(0);
    await expect(insights).toContainText(
      "No circuit had views in this period.",
    );
  });
  test("Contributions fold a day's fixes into one row, drop a repeated dataset byline and clamp long notes", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 860, height: 900 });
    await mockGallery(page, [ENTRY]);
    await mockPreviews(page);
    const fix = (n: number, at: string, name = "Stage " + n) => ({
      id: "w" + n,
      name,
      author: "AnalogRetriever (redrawn)",
      at,
      recordId: "f" + n,
    });
    await page.route("**/api/gallery/portfolio/kai_1?*", (r) => {
      if (new URL(r.request().url()).searchParams.has("records"))
        return r.fulfill({
          json: {
            reuses: [],
            fixes: [
              fix(1, "2026-12-15T10:00:00Z", "AnalogRetriever #5050 · BJT"),
              fix(2, "2026-12-15T09:00:00Z"),
              fix(3, "2026-12-15T08:00:00Z"),
              fix(4, "2026-12-10T08:00:00Z", "AnalogRetriever #12 · OTA"),
            ],
            reviews: [
              {
                id: "w9",
                name: "Bandgap",
                author: "Mira",
                at: "2026-12-12T08:00:00Z",
                recordId: "r9",
                kind: "pass",
                note: "Looks right. ".repeat(80),
              },
            ],
          },
        });
      return r.fulfill({
        json: {
          username: "kai_1",
          displayName: "Kai",
          insights: true,
          pins: [],
          entries: [ENTRY],
          counts: { circuits: 1, reuses: 0, reviews: 1, fixes: 4 },
        },
      });
    });
    await page.goto("/@kai_1#contributions");
    const rows = page.locator(".portfolio-records > ol > li");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText("Fixed 3 circuits");
    await expect(rows.nth(0).getByRole("link")).toHaveCount(0);
    await rows.nth(0).getByText("Fixed 3 circuits").click();
    await expect(rows.nth(0).getByRole("link")).toHaveCount(3);
    // The dataset already names the circuit; others keep the byline.
    await expect(rows.nth(0).getByRole("listitem").first()).toHaveText(
      "AnalogRetriever #5050 · BJT",
    );
    await expect(rows.nth(0).getByRole("listitem").nth(1)).toContainText(
      "by AnalogRetriever (redrawn)",
    );
    await expect(rows.nth(2)).toHaveText(/^Fixed AnalogRetriever #12 · OTA/);
    const note = rows.nth(1).locator(".record-note p");
    const clamped = (await note.boundingBox())?.height ?? 0;
    expect(clamped).toBeLessThan(60);
    await rows.nth(1).getByRole("button", { name: "Show more" }).click();
    expect((await note.boundingBox())?.height ?? 0).toBeGreaterThan(clamped);
  });
  test("circuit tree opens direct reuses by keyboard, steps back and follows a public portfolio on desktop and phone", async ({
    page,
  }) => {
    const source = {
      ...ENTRY,
      author: "Kai",
      ownerUserId: "kai-owner",
      reuseCount: 1,
    };
    const next = {
      ...ENTRY,
      id: "stage",
      name: "Output stage",
      author: "Mira",
    };
    const cards = [
      { ...source, username: "kai_1", fixers: [] },
      { ...next, author: "Original seat", fixers: [] },
    ];
    await mockGallery(page, [source, next]);
    await mockPreviews(page);
    await page.route("**/api/gallery/bylines?*", (route) =>
      route.fulfill({ json: { cards } }),
    );
    await page.route("**/api/gallery/g-ring?summary=1", (route) =>
      route.fulfill({ json: { entry: source, status: "public" } }),
    );
    await page.route("**/api/gallery/stage?summary=1", (route) =>
      route.fulfill({ json: { entry: next, status: "public" } }),
    );
    let failNext = false;
    await page.route("**/api/gallery/*/tree", (route) => {
      if (failNext && route.request().url().includes("stage/"))
        return route.fulfill({ status: 503 });
      const first = route.request().url().includes(ENTRY.id);
      const link = {
        ...cards[first ? 1 : 0],
        kinds: ["branch", "cell"],
        revisions: [
          { kind: "branch", id: "rev-001", author: "Kai" },
          { kind: "cell", id: "rev-001", author: "Kai" },
        ],
      };
      return route.fulfill({
        json: {
          current: cards[first ? 0 : 1],
          upstream: first ? [] : [link],
          downstream: first ? [link] : [],
        },
      });
    });
    await page.route("**/api/gallery/portfolio/*", (route) =>
      route.fulfill({
        json: {
          displayName: "Kai",
          username: "kai_1",
          bio: "Analog design",
          counts: { circuits: 1, reuses: 1, fixes: 0, reviews: 0 },
          pins: [],
          circuits: [source.id],
          entries: [{ ...source, ownerUserId: undefined }],
          reuses: [
            {
              ...next,
              at: next.createdAt,
              sourceId: source.id,
              sourceName: source.name,
              revision: "rev-001",
            },
          ],
          reviews: [],
          fixes: [],
        },
      }),
    );
    await page.goto("/");
    const reuse = page.getByRole("button", {
      name: "1 public reuse of Ring Oscillator",
    });
    await reuse.press("Enter");
    const tree = page.getByRole("region", { name: "Circuit tree" });
    await expect(tree).toContainText("Used as a Cell");
    await expect(tree.locator(".tree-row")).toHaveCount(1);
    await expect(tree.locator(".tree-badge")).toHaveText([
      "Branch",
      "Used as a Cell",
    ]);
    await tree.getByText("Output stage", { exact: true }).first().click();
    await expect(tree).toContainText("Sources");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName(next.name);
    await expect(dialog.locator(".gallery-tile-meta")).toContainText(
      "Original seat",
    );
    await expect(
      dialog.getByRole("button", { name: "Show circuits by Mira" }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("link", { name: /Original seat/ }),
    ).toHaveCount(0);
    await tree.getByRole("button", { name: "Back to Ring Oscillator" }).click();
    await expect(tree).toContainText("Direct reuses");
    failNext = true;
    await tree.getByText("Output stage", { exact: true }).first().click();
    await expect(tree).toContainText("unavailable");
    await tree.getByRole("button", { name: "Back to Ring Oscillator" }).click();
    await expect(tree).toContainText("Direct reuses");
    failNext = false;
    await tree.getByRole("link", { name: /Kai/ }).first().click();
    await expect(page).toHaveURL(/\/@kai_1$/);
    await page.goBack();
    await expect(page).toHaveURL("/");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(
      await page.evaluate(() => history.state?.galleryReading),
    ).toBeUndefined();
    await reuse.press("Enter");
    await tree.getByRole("link", { name: /Kai/ }).first().hover();
    await page
      .getByLabel("Profile preview")
      .getByRole("link", { name: "1 reuse" })
      .click();
    await expect(page).toHaveURL(/\/@kai_1#reuses$/);
    await expect(page.locator(".portfolio-records")).toContainText(
      "Output stage",
    );
    await page.goBack();
    await expect(page).toHaveURL("/");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(
      await page.evaluate(() => history.state?.galleryReading),
    ).toBeUndefined();
    await page.goto("/@kai_1");
    await page.reload();
    await expect(page.getByRole("heading", { name: "Kai" })).toBeVisible();
    // Kai's own cards do not repeat Kai's name on Kai's profile.
    await expect(page.locator(".portfolio-work")).toContainText(source.name);
    await expect(
      page.getByRole("button", { name: "Show circuits by Kai" }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Contributions 1" }).click();
    await expect(page.getByText("Output stage")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/@KAI_1");
    await expect(page).toHaveURL(/\/@kai_1$/);
    await reuse.click();
    await expect(page).toHaveURL(/\/g\/g-ring#tree$/);
    await expect(tree).toContainText("Output stage");
    await tree.getByText("Output stage", { exact: true }).first().click();
    await expect(tree).toContainText("Sources");
    await page.goBack();
    await expect(page).toHaveURL(/\/g\/g-ring#tree$/);
    await expect(tree).toContainText("Output stage");
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
  });
});
test("author preview respects visibility changes, keyboard dismissal and contributor filters", async ({
  page,
}) => {
  const work = { ...ENTRY, ownerUserId: "kai-owner", author: "Kai" };
  await serveWall(page, () => ({
    entries: [work],
    total: 1,
    nextCursor: null,
    authors: [{ author: "Kai", ownerUserId: "kai-owner", count: 1 }],
  }));
  let shown = true,
    previews = 0;
  await page.route("**/api/gallery/bylines?*", (route) =>
    route.fulfill({
      json: {
        cards: [
          {
            id: work.id,
            author: "Kai",
            username: shown ? "kai_1" : undefined,
            fixers: [],
          },
        ],
      },
    }),
  );
  await page.route("**/api/gallery/contributor-profiles?*", (route) =>
    route.fulfill({ json: { names: shown ? { "kai-owner": "kai_1" } : {} } }),
  );
  await page.route("**/api/gallery/portfolio/kai_1?preview=1", (route) => {
    previews++;
    return shown
      ? route.fulfill({
          json: {
            username: "kai_1",
            displayName: "Kai",
            affiliation: "Lab",
            counts: { circuits: 1, reuses: 2, fixes: 3, reviews: 4 },
          },
        })
      : route.fulfill({ status: 404, json: { error: "not-found" } });
  });
  await page.goto("/");
  const name = page.getByRole("link", { name: "Kai @kai_1", exact: true });
  const preview = page.getByLabel("Profile preview");
  await expect(name).toBeVisible();
  expect(previews).toBe(0);
  await page.keyboard.press("Tab");
  await name.focus();
  await expect(preview).toContainText("Lab");
  await expect(preview.getByRole("link", { name: "3 fixes" })).toHaveAttribute(
    "href",
    "/@kai_1#fixes",
  );
  await expect(
    preview.getByRole("link", { name: "View profile" }),
  ).toHaveAttribute("href", "/@kai_1");
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await page.getByTestId("gallery-count-panel").click();
  await expect(
    page.getByRole("link", { name: "Profile of Kai" }),
  ).toHaveAttribute("href", "/@kai_1");
  await page.getByTestId("gallery-count-panel").click();
  await name.hover();
  await expect(preview).toBeVisible();
  shown = false;
  await page.evaluate(() =>
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    ),
  );
  await expect(preview).toHaveCount(0);
  await expect(name).toHaveCount(0);
  await page.getByTestId("gallery-count-panel").click();
  await expect(page.getByRole("link", { name: "Profile of Kai" })).toHaveCount(
    0,
  );
  await page.getByTestId("gallery-contributor-author-1").click();
  await expect(page).toHaveURL(/owner=kai-owner/);
});
