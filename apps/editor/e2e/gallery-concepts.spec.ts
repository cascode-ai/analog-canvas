// Finding circuits by concept (#2751), as a reader sees it: the Tags tree
// opens a function's implementations in place, the chosen filters sit under
// the search and go one at a time or all at once, a search ranks and says
// why an incidental match is there, and Gallery Review filters by the same
// tree. The mocks answer #2751's 22 demo circuits by the Worker's own rules
// (gallery-concepts.ts and gallery-search-rank.ts); the requests themselves
// are worker/gallery-search-ranking.test.ts's.

import { readFileSync } from "node:fs";
import type { Page, Route } from "@playwright/test";
import {
  classifyGalleryEntry,
  type GalleryPlatformClassification,
} from "../src/gallery-concepts";
import {
  gallerySearchPlan,
  rankGalleryEntry,
} from "../../../worker/gallery-search-rank";
import { galleryTagConcepts } from "../../../worker/gallery-tag-concepts";
import { expect, test } from "./gallery-test.js";
import { mockPreviews, signIn } from "./gallery-fixtures.js";

interface DemoEntry {
  id: string;
  name: string;
  author: string;
  description: string;
  tags: string[];
  createdAt: string;
  netlistable: boolean;
  platform?: GalleryPlatformClassification;
}

const demo = JSON.parse(
  readFileSync(
    new URL(
      "../../../fixtures/gallery-taxonomy/issue-2751-demo.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { entries: DemoEntry[] };

const CIRCUITS = demo.entries.map((entry) => {
  const classification = classifyGalleryEntry(entry.tags, entry.platform);
  return { entry, classification, dataset: entry.id.startsWith("i2n-") };
});
const idOf = (name: string) =>
  demo.entries.find((entry) => entry.name === name)!.id;
const STEERING_DAC = idOf("CMOS 2-bit current-steering DAC");
const IMAGE2NET_DAC = "i2n-832";
const R2R_DAC = idOf("4-bit R-2R ladder DAC");
const CHARGE_PUMP = idOf("Cascoded current-steering PLL charge pump");

type Circuit = (typeof CIRCUITS)[number];
type Kind = "functions" | "implementations" | "attributes";
const KINDS: Kind[] = ["functions", "implementations", "attributes"];
const conceptsOf = ({ classification }: Circuit, kind: Kind) =>
  kind === "functions"
    ? classification.function
      ? [classification.function]
      : []
    : classification[kind];

/** Whether the Worker keeps a circuit under these parameters. */
function keeps(circuit: Circuit, params: URLSearchParams, leaveOut?: Kind) {
  for (const kind of KINDS) {
    const chosen = params.get(kind)?.split(",") ?? [];
    if (kind === leaveOut || chosen.length === 0) continue;
    if (!conceptsOf(circuit, kind).some((id) => chosen.includes(id)))
      return false;
  }
  const tags = params.get("tags")?.split(",") ?? [];
  if (tags.length && !tags.some((tag) => circuit.entry.tags.includes(tag)))
    return false;
  if (params.get("ai") === "dataset" && !circuit.dataset) return false;
  if (params.get("netlistable") === "1" && !circuit.entry.netlistable)
    return false;
  const q = params.get("q");
  return !q || ranked(circuit, q) !== null;
}

function ranked(circuit: Circuit, q: string) {
  return rankGalleryEntry(
    { ...circuit.entry, classification: circuit.classification },
    q,
    gallerySearchPlan(q),
  );
}

function tile(circuit: Circuit, q: string | null) {
  const rank = q ? ranked(circuit, q) : null;
  return {
    id: circuit.entry.id,
    name: circuit.entry.name,
    author: circuit.entry.author,
    description: circuit.entry.description,
    createdAt: circuit.entry.createdAt,
    tags: circuit.entry.tags,
    netlistable: circuit.entry.netlistable,
    previewRevision: "revision-0",
    previewWidth: 640,
    previewHeight: 360,
    schemaVersion: 23,
    likes: 0,
    classification: circuit.classification,
    tagConcepts: galleryTagConcepts(circuit.entry.tags, circuit.classification),
    ...(circuit.dataset ? { aiGenerated: true } : {}),
    ...(rank?.reason ? { matchReason: rank.reason } : {}),
  };
}

/** Lists and counts the demo as the Worker would; records each list request. */
async function serveDemo(page: Page) {
  const asked: URLSearchParams[] = [];
  await mockPreviews(page);
  await page.route("**/api/gallery**", (route: Route) => {
    const url = new URL(route.request().url());
    const params = url.searchParams;
    if (url.pathname === "/api/gallery/tags") {
      const count = (leaveOut?: Kind) =>
        CIRCUITS.filter((circuit) => keeps(circuit, params, leaveOut));
      const byId = (kind: Kind) => {
        const counts = new Map<string, number>();
        for (const circuit of count(kind))
          for (const id of conceptsOf(circuit, kind))
            counts.set(id, (counts.get(id) ?? 0) + 1);
        return [...counts].map(([id, value]) => ({ id, count: value }));
      };
      const tagged = new Map<string, number>();
      const withoutTags = new URLSearchParams(params);
      withoutTags.delete("tags");
      for (const circuit of CIRCUITS.filter((each) => keeps(each, withoutTags)))
        for (const tag of circuit.entry.tags)
          tagged.set(tag, (tagged.get(tag) ?? 0) + 1);
      return route.fulfill({
        json: {
          tags: [...tagged].map(([tag, value]) => ({ tag, count: value })),
          groups: [],
          functions: byId("functions"),
          implementations: byId("implementations"),
          attributes: byId("attributes"),
          attributed: count("attributes").filter(
            (circuit) => circuit.classification.attributes.length > 0,
          ).length,
        },
      });
    }
    if (url.pathname !== "/api/gallery") return route.fallback();
    // The pinned head asks in pin order whatever the wall's order.
    if (params.get("pinned") === "1")
      return route.fulfill({ json: { entries: [], nextCursor: null } });
    asked.push(params);
    const q = params.get("q");
    const order = params.get("order");
    const kept = CIRCUITS.filter((circuit) => keeps(circuit, params));
    const newest = (a: Circuit, b: Circuit) =>
      b.entry.createdAt.localeCompare(a.entry.createdAt);
    kept.sort(
      q && !order
        ? (a, b) => ranked(a, q)!.tier - ranked(b, q)!.tier || newest(a, b)
        : newest,
    );
    return route.fulfill({
      json: {
        entries: kept.map((circuit) => tile(circuit, q)),
        nextCursor: null,
        total: kept.length,
        // The Worker echoes the search it answered.
        ...(q ? { search: q.trim() } : {}),
      },
    });
  });
  return asked;
}

/** The wall's circuits, in the order it shows them. */
const wallIds = (page: Page) =>
  page.evaluate(
    (ids) => {
      const known = new Set(ids);
      return [...document.querySelectorAll<HTMLElement>("[data-testid]")]
        .map((element) =>
          element.dataset.testid!.replace(/^gallery-tile-/u, ""),
        )
        .filter((id) => known.has(id));
    },
    CIRCUITS.map(({ entry }) => entry.id),
  );

const WIDTHS = [
  { name: "desktop", width: 1280, height: 900 },
  { name: "half screen", width: 860, height: 900 },
  { name: "phone", width: 390, height: 844 },
];

for (const { name, width, height } of WIDTHS)
  test(`a function opens its implementations in place, and the chosen filters go one at a time or all at once (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await signIn(page, null);
    await serveDemo(page);
    await page.goto("/");
    const sidebar = page.getByTestId("gallery-tag-sidebar");
    const toggle = page.getByRole("button", { name: /Search & filters/u });
    // A phone folds the filters under one toggle; wider screens show them.
    const openFilters = async () => {
      if (width >= 700) return;
      if ((await toggle.getAttribute("aria-expanded")) !== "true")
        await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
    };
    await openFilters();

    // Scenario 1: Conversion → DAC holds four, Current Steering two, one of
    // them Image2Net #832, which has no tags of its own.
    await sidebar
      .getByRole("button", { name: "Expand Conversion", exact: true })
      .click();
    await expect(page.getByTestId("gallery-implementations-dac")).toHaveCount(
      0,
    );
    await sidebar.getByTestId("gallery-concept-dac").click();
    await expect(page).toHaveURL(/functions=dac/u);
    const implementations = page.getByTestId("gallery-implementations-dac");
    await expect(implementations).toBeVisible();
    // Beneath its function, indented under it.
    const fn = sidebar.getByTestId("gallery-concept-dac");
    const steering = implementations.getByTestId(
      "gallery-concept-current-steering",
    );
    const fnName = (await fn.locator(".gallery-tag-name").boundingBox())!;
    const steeringName = (await steering
      .locator(".gallery-tag-name")
      .boundingBox())!;
    expect(steeringName.y).toBeGreaterThan(fnName.y);
    expect(steeringName.x).toBeGreaterThan(fnName.x);
    await expect(steering).toContainText("2");
    await expect.poll(() => wallIds(page).then((ids) => ids.length)).toBe(4);
    await steering.click();
    await expect
      .poll(() => wallIds(page).then((ids) => ids.sort()))
      .toEqual([IMAGE2NET_DAC, STEERING_DAC].sort());

    // Scenario 4: DAC, Datasets and With netlist leave Image2Net #832, and
    // the chosen filters read under the search box.
    const search = page.getByTestId("gallery-search");
    await search.fill("DAC");
    await openFilters();
    await page.getByTestId("gallery-filter-datasets").click();
    await page.getByTestId("gallery-filter-netlistable").click();
    await expect.poll(() => wallIds(page)).toEqual([IMAGE2NET_DAC]);
    const chosen = page.getByTestId("gallery-chosen-filters");
    await expect(chosen).toBeVisible();
    expect((await chosen.boundingBox())!.y).toBeGreaterThan(
      (await search.boundingBox())!.y,
    );
    for (const chip of [
      "functions-dac",
      "implementations-current-steering",
      "ai",
      "netlist",
    ])
      await expect(page.getByTestId(`gallery-chosen-${chip}`)).toBeVisible();
    await expect(
      page.getByTestId("gallery-chosen-functions-dac"),
    ).toContainText("DAC");

    // Each goes alone; the function, implementation and search stay.
    await page.getByTestId("gallery-chosen-ai").click();
    await page.getByTestId("gallery-chosen-netlist").click();
    await expect
      .poll(() => wallIds(page).then((ids) => ids.sort()))
      .toEqual([IMAGE2NET_DAC, STEERING_DAC].sort());
    await expect(
      page.getByTestId("gallery-chosen-functions-dac"),
    ).toBeVisible();
    await expect(
      page.getByTestId("gallery-chosen-implementations-current-steering"),
    ).toBeVisible();
    await expect(search).toHaveValue("DAC");

    // Clear all keeps the search, and the tree lets go too.
    await page.getByTestId("gallery-filters-clear").click();
    await expect(chosen).toBeHidden();
    await expect(search).toHaveValue("DAC");
    await expect(page).not.toHaveURL(/functions=|implementations=/u);
    await openFilters();
    await expect(sidebar.getByTestId("gallery-concept-dac")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await expect(page.getByTestId("gallery-implementations-dac")).toHaveCount(
      0,
    );
  });

for (const { name, width, height } of WIDTHS)
  test(`a search ranks by concept, says why an incidental match is there, and a chosen order stays (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await signIn(page, null);
    const asked = await serveDemo(page);
    await page.goto("/");
    const search = page.getByTestId("gallery-search");

    // Scenario 2: the four current-steering circuits first, the charge pump
    // and Image2Net #832 among them; the R-2R DAC says it is only a tag.
    await search.fill("current steering");
    await expect
      .poll(() => wallIds(page).then((ids) => ids.slice(0, 3).sort()))
      .toEqual([IMAGE2NET_DAC, STEERING_DAC, CHARGE_PUMP].sort());
    const reason = page.getByTestId(`gallery-tile-match-${R2R_DAC}`);
    await expect(reason).toHaveText("Tag · Current Steering");
    await expect(
      page.getByTestId(`gallery-tile-match-${STEERING_DAC}`),
    ).toHaveCount(0);
    // The reason takes the tag row's first place; the card keeps its size.
    const row = reason.locator("xpath=..");
    expect((await reason.boundingBox())!.height).toBeLessThanOrEqual(
      (await row.boundingBox())!.height,
    );
    await expect(page.getByTestId("gallery-order-button")).toContainText(
      "Relevance",
    );
    await expect(page.getByTestId("gallery-reshuffle")).toHaveCount(0);

    // Scenario 3, as a reader sees it: the R-2R DAC that only carries the
    // words as a tag comes after the op amps and says so, by the tag as
    // written: it is a DAC, so the tag names no concept it holds. One answer
    // for every spelling is worker/gallery-search-ranking.test.ts's.
    await search.fill("运放");
    await expect(page.getByTestId(`gallery-tile-match-${R2R_DAC}`)).toHaveText(
      "Tag · Op Amp",
    );
    expect((await wallIds(page)).indexOf(R2R_DAC)).toBeGreaterThan(2);
    expect(asked.at(-1)!.has("order")).toBe(false);

    // Newest, once chosen, outlasts the next search.
    await page.getByTestId("gallery-order-button").click();
    await page.getByTestId("gallery-order-newest").click();
    await expect.poll(() => asked.at(-1)?.get("order")).toBe("newest");
    await search.fill("DAC");
    await expect.poll(() => asked.at(-1)?.get("q")).toBe("DAC");
    expect(asked.at(-1)!.get("order")).toBe("newest");
    await expect(page.getByTestId("gallery-order-button")).toContainText(
      "Newest",
    );
  });

test("the opened card names a platform classification", async ({ page }) => {
  await signIn(page, null);
  await serveDemo(page);
  await page.goto("/");
  await page.getByTestId("gallery-search").fill("Image2Net");
  await page.getByTestId(`gallery-tile-${IMAGE2NET_DAC}`).click();
  await expect(
    page.getByTestId(`gallery-classification-${IMAGE2NET_DAC}`),
  ).toHaveText("Classified by the platform: DAC · Current Steering");
});

test("Gallery Review filters by the same tree, with the same answer for one source", async ({
  page,
}) => {
  await signIn(page, null);
  await mockPreviews(page);
  const card = (circuit: Circuit) => ({
    ...tile(circuit, null),
    components: 4,
    reviews: 0,
    issues: 0,
    comments: 0,
    passes: 0,
    likedByViewer: false,
    mine: null,
  });
  await page.route("**/api/gallery/review/*/queue", (route) => {
    const community = route.request().url().includes("/community/");
    const image2net = route.request().url().includes("/image2net/");
    return route.fulfill({
      json: {
        entries: CIRCUITS.filter((circuit) =>
          community ? !circuit.dataset : image2net && circuit.dataset,
        ).map(card),
      },
    });
  });
  await page.goto("/review?refs=0");
  const works = page.getByRole("region", { name: "Drawings" });
  await expect(works.getByRole("button").first()).toBeVisible();
  await page.getByRole("button", { name: "Tags", exact: true }).click();
  const tags = page.getByTestId("review-tags");
  await tags
    .getByRole("button", { name: "Expand Conversion", exact: true })
    .click();
  await tags.getByTestId("gallery-concept-dac").click();
  await tags
    .getByTestId("gallery-implementations-dac")
    .getByTestId("gallery-concept-current-steering")
    .click();
  await page.keyboard.press("Escape");
  // Scenario 5: the Gallery's two current-steering DACs, one a source each.
  await expect(works.getByRole("button")).toHaveText([
    /Image2Net #832|current-steering DAC/u,
    /Image2Net #832|current-steering DAC/u,
  ]);
  await page
    .getByRole("combobox", { name: "Source" })
    .selectOption("community");
  await expect(works.getByRole("button")).toHaveText([
    /CMOS 2-bit current-steering DAC/u,
  ]);
  await expect(page).toHaveURL(/functions=dac/u);
  await expect(page).toHaveURL(/implementations=current-steering/u);
});
