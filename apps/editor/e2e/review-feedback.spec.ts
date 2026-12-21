// Review's public feedback (#2871): anyone reads it, browsing judges
// nothing, and a comment, an issue and a pass each post once, numbered and
// placed on the version they were written on.

import type { Locator, Page } from "@playwright/test";

import type { ReviewCard } from "../src/review-queue";
import { expect, test } from "./gallery-test.js";
import { ENTRY, sessionUser, signIn } from "./gallery-fixtures.js";

const VERSION = "4f1c2d9e0b";
const NEWER = "9a8b7c6d5e";
const CARD = {
  ...ENTRY,
  previewRevision: VERSION,
  components: 2,
  reviews: 0,
  issues: 0,
  comments: 0,
  passes: 0,
  tags: ["amplifier"],
  // The queue's effective classification, as the Worker reads it off the tags.
  classification: { function: "amplifier", implementations: [] },
  likes: 0,
  likedByViewer: false,
  mine: null,
};
// What the queue reads off a lone "differential pair" tag.
const PAIR_CLASSIFICATION = { implementations: ["differential-pair"] };
// One device, M1, at the middle of the drawing.
const PREVIEW =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60"><rect width="100" height="60" fill="#fff"/><g data-symbol-id="nmos" data-object-id="M1"><rect x="40" y="20" width="20" height="20" fill="#000"/></g></svg>';

type Item = Record<string, unknown>;
const said = (over: Item): Item => ({
  id: "r-1",
  entryId: ENTRY.id,
  revision: VERSION,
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

async function selectIssue(page: Page) {
  await page
    .getByTestId("review-compose")
    .getByRole("button", { name: "Issue", exact: true })
    .click();
}

interface ReviewFixture {
  communityEntries?: () => readonly Omit<ReviewCard, "scope">[];
  refuse?: () => { status: number; json: object } | null;
}

/**
 * Community drawings and feedback. Posts land through the regional commit,
 * numbered as the server numbers them.
 */
async function serveReview(
  page: Page,
  items: Item[],
  { communityEntries = () => [CARD], refuse }: ReviewFixture = {},
) {
  const posts: Item[] = [];
  await page.route("**/preview.svg*", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: PREVIEW }),
  );
  await page.route("**/api/gallery/review/*/queue", (route) =>
    route.fulfill({
      json: {
        entries: route.request().url().includes("/community/")
          ? communityEntries()
          : [],
      },
    }),
  );
  await page.route(
    (url) =>
      url.pathname === `/api/gallery/${ENTRY.id}` &&
      url.searchParams.has("netlist"),
    (route) =>
      route.fulfill({
        json: {
          netlist: {
            text: "* Ring\nM1 out in 0 0 nmos\n.end\n",
            instances: [{ line: 1, instanceId: "M1" }],
          },
        },
      }),
  );
  await page.route("**/api/gallery/*/reviews", (route) => {
    if (route.request().method() !== "GET")
      return route.fulfill({
        status: 405,
        json: { error: "method-not-allowed" },
      });
    const entryId = new URL(route.request().url()).pathname.split("/")[3];
    return route.fulfill({
      json: {
        revision: VERSION,
        items: entryId === ENTRY.id ? items : [],
        fixes: [],
      },
    });
  });
  await page.route(`**/api/gallery/${ENTRY.id}/reviews/commit`, (route) => {
    const body = route.request().postDataJSON() as Item;
    posts.push(body);
    const refused = refuse?.();
    if (refused) return route.fulfill(refused);
    const number =
      body.kind === "pass"
        ? null
        : Math.max(0, ...items.map((item) => Number(item.number ?? 0))) + 1;
    const review = said({
      ...body,
      id: `r-${posts.length + 10}`,
      number,
      mine: true,
      reviewer: "Member",
    });
    items.push(review);
    return route.fulfill({ json: { review } });
  });
  return posts;
}

test("Review orders the queue by metadata with stable ties and remembers the sort", async ({
  page,
}) => {
  await signIn(page, null);
  await serveReview(page, [], {
    communityEntries: () => [
      { ...CARD, id: "c", createdAt: "2026-01-01", reviews: 3 },
      {
        ...CARD,
        id: "b",
        createdAt: "2026-03-01",
        reviews: 2,
        issues: 2,
        likes: 5,
      },
      {
        ...CARD,
        id: "a",
        createdAt: "2026-02-01",
        reviews: 1,
        likes: 5,
        issues: 1,
      },
      { ...CARD, id: "d", createdAt: "" },
    ],
  });
  await page.goto("/review?scope=community");
  const ids = () =>
    page
      .getByTestId("review-work")
      .evaluateAll((rows) =>
        rows.map((row) => row.getAttribute("data-entry")).join(""),
      );
  const sort = page.getByRole("combobox", { name: "Sort" });
  await expect.poll(ids).toBe("cbad");
  for (const [label, expected] of [
    ["Newest", "bacd"],
    ["Most liked", "abcd"],
    ["Open issues", "bacd"],
    ["Least reviewed", "dabc"],
  ] as const) {
    await sort.selectOption({ label });
    await expect.poll(ids).toBe(expected);
  }
  await page.goto("/review?scope=community");
  await expect(sort).toHaveValue("least reviewed");
  await expect.poll(ids).toBe("dabc");
});

test("Random preserves eligible neighbors across late queues, a like, R and reload until Shuffle", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const entries = Array.from({ length: 8 }, (_, n) => ({
    ...CARD,
    id: "pair-" + n,
    name: "Pair " + n,
  }));
  await serveReview(page, [], { communityEntries: () => entries });
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/gallery/review/analoggenie/queue", async (route) => {
    await gate.promise;
    await route.fulfill({ json: { entries: [{ ...CARD, id: "ag-1028" }] } });
  });
  await page.route("**/api/gallery/*/like/intent", (route) =>
    route.fulfill({ status: 404 }),
  );
  await page.route("**/api/gallery/*/like", (route) =>
    route.fulfill({ json: { likedByViewer: true, likes: 1 } }),
  );
  await page.goto("/review?scope=all&refs=0");
  const rows = page.getByTestId("review-work");
  const ids = () =>
    rows.evaluateAll((list) =>
      list.map((row) => row.getAttribute("data-entry")),
    );
  const current = () =>
    page
      .locator('[data-testid=review-work][aria-current="true"]')
      .getAttribute("data-entry");
  try {
    await expect(rows).toHaveCount(8);
    await page.evaluate(() => {
      Math.random = () => 0.75;
    });
    await page.getByLabel("Sort", { exact: true }).selectOption("random");
    await rows.nth(3).click();
    const order = await ids();
    await expect(
      page.getByRole("button", { name: "Shuffle", exact: true }),
    ).toBeVisible();
    gate.resolve();
    const full = [...order, "ag-1028"];
    await expect.poll(ids).toEqual(full);
    await page.getByRole("button", { name: "Like", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Liked", exact: true }),
    ).toBeVisible();
    await expect.poll(current).toBe(order[3]);
    await page.keyboard.press("r");
    await expect.poll(current).not.toBe(order[3]);
    const jumped = await current();
    await expect.poll(ids).toEqual(full);
    await page.reload();
    await expect.poll(ids).toEqual(full);
    await expect.poll(current).toBe(jumped);
    await page.evaluate(() => {
      Math.random = () => 0.25;
    });
    await page.getByRole("button", { name: "Shuffle", exact: true }).click();
    await expect.poll(ids).not.toEqual(full);
  } finally {
    gate.resolve();
  }
});

for (const sort of ["original", "random"]) {
  test(`Review resumes ${sort} neighbors, filters and scroll after a detour`, async ({
    page,
  }) => {
    await signIn(page, null);
    const entries = Array.from({ length: 42 }, (_, i) => ({
      ...CARD,
      id: "pair-" + i,
      name: "Pair " + i,
      netlistable: true,
      reference: i === 0 ? { revision: "image" } : undefined,
    })).map(({ reference, ...other }) =>
      reference ? { ...other, reference } : other,
    );
    await serveReview(page, [], {
      communityEntries: () => [
        ...entries,
        { ...CARD, id: "outside", name: "Outside" },
      ],
    });
    await page.goto("/review?scope=community&tags=amplifier");
    await page.getByLabel("Sort", { exact: true }).selectOption(sort);
    await page.getByTestId("review-search").fill("Pair ");
    await page
      .getByRole("button", { name: "With netlist", exact: true })
      .click();
    const scroll = page.locator(".review-works-scroll");
    await expect(page.getByTestId("review-works-count")).toHaveText(
      "42 drawings",
    );
    await scroll.evaluate((el) => (el.scrollTop = 610));
    const top = () => scroll.evaluate((el) => el.scrollTop);
    await expect.poll(top).toBe(610);
    const rows = page.getByTestId("review-work");
    const id = await scroll.evaluate((el) => {
      const { left, top, width, height } = el.getBoundingClientRect();
      return document
        .elementFromPoint(left + width / 2, top + height / 2)
        ?.closest("[data-entry]")
        ?.getAttribute("data-entry");
    });
    const row = page.locator(`[data-entry="${id}"]`);
    await expect(row).toBeInViewport();
    const neighbors = () =>
      rows.evaluateAll((items) => {
        const i = items.findIndex((x) => x.hasAttribute("aria-current"));
        return items
          .slice(i - 1, i + 2)
          .map((x) => x.getAttribute("data-entry"));
      });
    await row.click();
    const trio = await neighbors();
    expect(trio[1]).toBe(id);
    const restored = async () => {
      await expect(page.getByTestId("review-search")).toHaveValue("Pair ");
      await expect(page.getByLabel("Sort", { exact: true })).toHaveValue(sort);
      await expect(
        page.getByRole("button", { name: "With netlist", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByTestId("review-chosen-filters")).toContainText(
        "Amplifier",
      );
      await expect.poll(neighbors).toEqual(trio);
      await expect.poll(top).toBe(610);
    };
    await page.reload();
    await restored();
    for (const path of ["/", "/editor"]) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      await page.goto("/review");
      await restored();
    }
    await page
      .getByLabel("Source", { exact: true })
      .selectOption("analoggenie");
    await page.getByLabel("Source", { exact: true }).selectOption("community");
    await restored();
    await page.getByRole("button", { name: /^Reference \d+/ }).click();
    await expect(rows).toHaveCount(1);
    await page
      .getByRole("button", { name: "Remove With a reference figure" })
      .click();
    await restored();
    await page.goto("/review?id=outside&feedback=42");
    await expect(page.getByTestId("review-head")).toContainText("Outside");
    await expect(page).toHaveURL(/feedback=42/);
    await page.getByRole("button", { name: "Back to browsing" }).click();
    await restored();
  });
}

test("Review warms only the two exact adjacent previews after the selected schematic loads", async ({
  page,
}) => {
  await signIn(page, null);
  const entries = Array.from({ length: 5 }, (_, i) => ({
    ...CARD,
    id: "draw-" + i,
    name: "Drawing " + i,
    previewRevision: "feab123456" + i,
  }));
  await serveReview(page, [], { communityEntries: () => entries });
  const gate = Promise.withResolvers<void>();
  const warmed: string[] = [];
  const details: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/reviews") || url.searchParams.has("netlist"))
      details.push(url.pathname.split("/")[3]!);
  });
  await page.route(
    (url) =>
      url.pathname.endsWith("/preview.svg") && url.searchParams.has("exact"),
    async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.includes("draw-2")) await gate.promise;
      else
        warmed.push(
          url.pathname.split("/")[3] + "@" + url.searchParams.get("v"),
        );
      await route.fulfill({ contentType: "image/svg+xml", body: PREVIEW });
    },
  );
  try {
    await page.goto("/review?scope=community&id=draw-2", {
      waitUntil: "domcontentloaded",
    });
    await expect(page.getByTestId("review-head")).toContainText("Drawing 2");
    await expect.poll(() => details.length).toBeGreaterThanOrEqual(2);
    expect(warmed).toEqual([]);
    gate.resolve();
    await expect
      .poll(() => [...warmed].sort())
      .toEqual(["draw-1@feab1234561", "draw-3@feab1234563"]);
    expect([...new Set(details)]).toEqual(["draw-2"]);
  } finally {
    gate.resolve();
  }
});

for (const [selected, offset] of [
  ["ag-10", 1990],
  ["ag-1", 1450],
] as const)
  test(`Review retains a scroll anchor when an earlier source returns last (${selected})`, async ({
    page,
  }) => {
    await signIn(page, null);
    const batch = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        ...CARD,
        id: prefix + i,
        name: prefix + i,
      }));
    const first = batch("first-", 25);
    const later = batch("ag-", 40);
    await serveReview(page, [], { communityEntries: () => first });
    const delayed = Promise.withResolvers<void>();
    const initial = Promise.withResolvers<void>();
    let reloading = false;
    await page.route("**/api/gallery/review/community/queue", async (route) => {
      if (reloading) await delayed.promise;
      await route.fulfill({ json: { entries: first } });
    });
    await page.route(
      "**/api/gallery/review/analoggenie/queue",
      async (route) => {
        await initial.promise;
        await route.fulfill({ json: { entries: later } });
      },
    );
    try {
      await page.goto("/review?refs=0");
      await expect(page.getByTestId("review-works-count")).toContainText("25");
      initial.resolve();
      await expect(page.getByTestId("review-works-count")).toHaveText(
        "65 drawings",
      );
      const scroll = page.locator(".review-works-scroll");
      await scroll.evaluate((el, top) => (el.scrollTop = top), offset);
      const selectedRow = scroll.locator(`[data-entry="${selected}"]`);
      await selectedRow.click();
      await expect(page.getByTestId("review-head")).toContainText(selected);
      reloading = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("review-head")).toContainText(selected);
      await expect(selectedRow).toBeInViewport();
      delayed.resolve();
      await expect(page.getByTestId("review-works-count")).toHaveText(
        "65 drawings",
      );
      await expect
        .poll(() => scroll.evaluate((el) => el.scrollTop))
        .toBe(offset);
    } finally {
      initial.resolve();
      delayed.resolve();
    }
  });

test("Removing My drawings restores the previous reference choice and neighbors", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await serveReview(page, [], {
    communityEntries: () => [
      { ...CARD, id: "first", reference: { revision: "1" } },
      { ...CARD, id: "second", reference: { revision: "2" } },
      { ...CARD, id: "third", reference: { revision: "3" } },
      { ...CARD, id: "owned", own: true },
    ],
  });
  await page.goto("/review");
  const rows = page.getByTestId("review-work");
  await expect(rows).toHaveCount(3);
  await rows.nth(1).click();
  await page.getByRole("button", { name: /My drawings & authors/ }).click();
  await page.getByTestId("review-mine-all").click();
  await expect(rows).toHaveAttribute("data-entry", "owned");
  await page.reload();
  await page.getByRole("button", { name: "Remove All mine" }).click();
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(1)).toHaveAttribute("aria-current", "true");
});

test("A saved position yields to the first eligible drawing when it disappears", async ({
  page,
}) => {
  await signIn(page, null);
  const first = { ...CARD, id: "first", name: "First pair" };
  let entries = [first, { ...CARD, id: "retired", name: "Retired pair" }];
  await serveReview(page, [], { communityEntries: () => entries });
  await page.goto("/review?scope=community");
  await page.locator('[data-entry="retired"]').click();
  await expect(page.getByTestId("review-head")).toContainText("Retired pair");
  entries = [first];
  await page.goto("/review");
  await expect(page.getByTestId("review-head")).toContainText("First pair");
  await expect(
    page.getByRole("button", { name: "Back to browsing" }),
  ).toHaveCount(0);
});

for (const fails of [true, false])
  test(`A refreshed version uses current review rank and netlist mark when the queue ${fails ? "fails" : "loads"}`, async ({
    page,
  }) => {
    await signIn(page, null);
    let revision = VERSION;
    const version = () => ({
      ...CARD,
      id: ENTRY.id,
      previewRevision: revision,
      reviews: revision === VERSION ? 0 : 3,
      netlistable: revision === VERSION,
    });
    await serveReview(page, [], {
      communityEntries: () => [
        version(),
        { ...CARD, id: "other", name: "Other", reviews: 1, netlistable: true },
        { ...CARD, id: "four", name: "Four", reviews: 4, netlistable: true },
      ],
    });
    await page.route(
      (url) =>
        url.pathname === "/api/gallery/" + ENTRY.id &&
        url.searchParams.has("summary"),
      (route) =>
        route.fulfill({ json: { entry: version(), status: "public" } }),
    );
    await page.route("**/api/gallery/*/reviews", (route) =>
      route.fulfill({ json: { revision, items: [], fixes: [] } }),
    );
    await page.goto("/review?scope=community&sort=least+reviewed");
    const rows = page.getByTestId("review-work");
    await expect(rows.first()).toHaveAttribute("data-entry", ENTRY.id);
    if (fails)
      await page.route("**/api/gallery/review/community/queue", (r) =>
        r.fulfill({ status: 503 }),
      );
    revision = NEWER;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByAltText("The drawing under review")).toHaveAttribute(
      "src",
      new RegExp(NEWER),
    );
    await expect(rows.first()).toHaveAttribute("data-entry", "other");
    await expect(rows.nth(1)).toHaveAttribute(
      "data-entry",
      fails ? "four" : ENTRY.id,
    );
    await page
      .getByRole("button", { name: "Without netlist", exact: true })
      .click();
    if (fails) await expect(rows).toHaveCount(0);
    else await expect(rows).toHaveAttribute("data-entry", ENTRY.id);
  });

test("Differential pair browsing explains works hidden by the default reference filter", async ({
  page,
}) => {
  await signIn(page, null);
  const withReference = {
    ...CARD,
    name: "Differential pair with reference",
    tags: ["ota", "differential pair"],
    classification: {
      function: "ota",
      implementations: ["differential-pair"],
    },
    reference: { revision: "reference-1" },
  };
  await serveReview(page, [], {
    communityEntries: () => [
      withReference,
      {
        ...CARD,
        id: "without-reference",
        netlistable: true,
        name: "Differential pair without reference",
        tags: ["ota", "differential pair"],
        classification: withReference.classification,
      },
      {
        ...withReference,
        id: "without-classification",
        name: "Differential pair without classification",
        tags: [],
        classification: {},
      },
      {
        ...withReference,
        id: "legacy-tag",
        name: "Legacy folded cascode",
        tags: ["folded-cascode"],
        classification: {
          function: "ota",
          implementations: ["folded-cascode"],
        },
      },
    ],
  });
  await page.goto("/review");
  await expect(page.getByRole("combobox", { name: "Source" })).toHaveValue(
    "all",
  );
  await expect(page.getByRole("combobox", { name: "Sort" })).toHaveValue(
    "original",
  );
  const first = page.getByTestId("review-work").first();
  await expect(first).toBeVisible();
  const before = await first.boundingBox();
  await page.getByRole("button", { name: "Tags", exact: true }).click();
  await expect(page.getByTestId("review-tags")).toBeVisible();
  expect(await first.boundingBox()).toEqual(before);
  await expect(first).toBeInViewport();
  // The same tree as the Gallery's: a function opens its implementations.
  await page.getByRole("button", { name: "Expand Amplifiers" }).click();
  await page.getByTestId("gallery-concept-ota").click();
  await page
    .getByTestId("gallery-implementations-ota")
    .getByTestId("gallery-concept-differential-pair")
    .click();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("review-tags")).toBeHidden();
  await expect(page.getByTestId("review-work")).toBeInViewport();

  const works = page.getByRole("region", { name: "Drawings" });
  await expect(works.getByRole("button")).toHaveText([
    /Differential pair with reference/,
  ]);
  const without = page.getByRole("group", { name: "Without", exact: true });
  const include = without.getByRole("button", {
    name: "Include 1 community drawing without a reference figure",
  });
  await expect(include).toHaveText("Reference +1");
  await include.click();
  await expect(works.getByRole("button")).toHaveCount(2);
  await page.getByRole("button", { name: "With netlist", exact: true }).click();
  await expect(works.getByRole("button")).toHaveCount(1);
  await expect(
    works.getByRole("button", { name: /Differential pair without reference/ }),
  ).toBeVisible();
});

test("A filtered source restores its drawing, list position and reference choice", async ({
  page,
}) => {
  await signIn(page, null);
  const pair = {
    ...CARD,
    tags: ["differential pair"],
    classification: PAIR_CLASSIFICATION,
    reference: { revision: "reference-1" },
  };
  const pairs = Array.from({ length: 35 }, (_, index) => ({
    ...pair,
    id: `pair-${index}`,
    name: `Pair demo ${index}`,
  }));
  await serveReview(page, [], {
    communityEntries: () => [
      {
        ...pair,
        id: "other-author",
        name: "Pair demo by another author",
        author: "Another author",
      },
      ...pairs,
    ],
  });
  await page.goto(
    `/review?scope=community&refs=1&tags=differential+pair&author=${encodeURIComponent(CARD.author)}`,
  );
  const search = page.getByRole("searchbox", {
    name: "Search the drawings to review",
  });
  await search.fill("Pair demo");
  await expect(page.getByTestId("review-works-count")).toHaveText(
    "35 drawings",
  );

  const list = page.getByRole("region", { name: "Drawings" });
  const scroll = list.locator(".review-works-scroll");
  await scroll.hover();
  await page.mouse.wheel(0, 600);
  const scrollTop = () => scroll.evaluate((element) => element.scrollTop);
  await expect.poll(scrollTop).toBe(600);
  await list.getByText("Pair demo 13", { exact: true }).click();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  const head = page.getByTestId("review-head");
  await expect(head).toContainText("Pair demo 14");
  const position = await scrollTop();

  const source = page.getByRole("combobox", { name: "Source" });
  await source.selectOption("analoggenie");
  await source.selectOption("community");
  await expect(head).toContainText("Pair demo 14");
  await expect.poll(scrollTop).toBe(position);

  await page.getByRole("button", { name: `Remove ${CARD.author}` }).click();
  await expect(page.getByTestId("review-works-count")).toHaveText(
    "36 drawings",
  );
  await expect(search).toHaveValue("Pair demo");
  await expect(
    page.getByRole("button", { name: /Remove Differential pair/i }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Remove With a reference figure" }),
  ).toBeVisible();
});

test("Review keeps navigation still beside long titles and exposes drawing details", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const name = "A differential amplifier with " + "many stages ".repeat(15);
  const posts = await serveReview(page, [], {
    communityEntries: () => [
      { ...CARD, name, fixedBy: ["Rae"] },
      { ...CARD, id: "middle", name: "Middle" },
      { ...CARD, id: "last", name: "Last" },
    ],
  });
  await page.goto("/review?scope=community");
  const previous = page.getByRole("button", { name: "Previous", exact: true });
  const next = page.getByRole("button", { name: "Next", exact: true });
  await expect(previous).toBeDisabled();
  await expect(page.getByText("1 / 3", { exact: true })).toBeVisible();
  const before = await next.boundingBox();
  const title = page.getByTestId("review-head");
  expect(before!.x + before!.width).toBeLessThanOrEqual(
    (await title.boundingBox())!.x,
  );
  await title.click();
  const details = page.getByRole("group", { name: "Drawing details" });
  for (const value of [
    name.trim(),
    CARD.author,
    "Rae",
    CARD.id,
    "Community",
    "2 devices",
    VERSION,
  ])
    await expect(details).toContainText(value);
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Like", exact: true }),
  ).toHaveText("0");
  await expect(page.getByRole("link", { name: "Statistics" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Review", exact: true }),
  ).toHaveCount(0);
  await next.press("Enter");
  await expect(page.getByText("2 / 3", { exact: true })).toBeVisible();
  await expect(next).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(next).toBeDisabled();
  await expect(page.getByText("3 / 3", { exact: true })).toBeVisible();
  expect(await next.boundingBox()).toEqual(before);
  await previous.click();
  await previous.click();
  await expect(title).toContainText(name.trim());
  expect(posts).toEqual([]);
});

test("A link opens a drawing outside the filters and returns to the original list", async ({
  page,
}) => {
  await signIn(page, null);
  const visible = {
    ...CARD,
    name: "Differential pair in the list",
    tags: ["differential pair"],
    classification: PAIR_CLASSIFICATION,
    reference: { revision: "reference-1" },
  };
  const linked = {
    ...CARD,
    id: "linked-legacy",
    name: "Linked legacy drawing",
    tags: ["folded-cascode"],
    author: "Another author",
  };
  await serveReview(page, [], { communityEntries: () => [visible, linked] });
  await page.route(
    (url) =>
      url.pathname === `/api/gallery/${linked.id}` &&
      url.searchParams.has("summary"),
    (route) => route.fulfill({ json: { entry: linked, status: "public" } }),
  );

  await page.goto(
    `/review?scope=community&refs=1&tags=differential+pair&author=${encodeURIComponent(visible.author)}&id=${linked.id}`,
  );
  const head = page.getByTestId("review-head");
  await expect(head).toContainText(linked.name);
  await expect(
    page.getByRole("button", { name: "Next", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Previous", exact: true }),
  ).toBeDisabled();
  const browse = page.getByRole("button", { name: "Back to browsing" });
  await expect(browse).toBeVisible();
  await expect(page.getByTestId("review-works-count")).toHaveText("1 drawing");
  await expect(page.getByTestId("review-chosen-filters")).toContainText(
    "Differential Pair",
  );
  await expect(
    page.getByRole("button", { name: `Remove ${visible.author}` }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Remove With a reference figure" }),
  ).toBeVisible();
  await browse.click();
  await expect(head).toContainText(visible.name);
  await expect(
    page.getByRole("region", { name: "Drawings" }).getByRole("button"),
  ).toHaveAttribute("aria-current", "true");
});

test("A linked drawing offers a return while its source queue is still loading", async ({
  page,
}) => {
  await signIn(page, null);
  await serveReview(page, []);
  const linked = { ...CARD, id: "ag-123", name: "Linked dataset drawing" };
  const queue = Promise.withResolvers<void>();
  await page.route("**/api/gallery/review/analoggenie/queue", async (route) => {
    await queue.promise;
    await route.fulfill({ json: { entries: [linked] } });
  });
  await page.route(
    (url) =>
      url.pathname === `/api/gallery/${linked.id}` &&
      url.searchParams.has("summary"),
    (route) => route.fulfill({ json: { entry: linked, status: "public" } }),
  );

  try {
    await page.goto(`/review?scope=community&id=${linked.id}`);
    const head = page.getByTestId("review-head");
    await expect(head).toContainText(linked.name);
    await expect(page.getByTestId("review-works-count")).toHaveText(
      "1 drawing",
    );
    await page
      .getByRole("button", { name: "Back to browsing" })
      .click({ timeout: 5000 });
    await expect(head).toContainText(CARD.name);
  } finally {
    queue.resolve();
  }
});

test("An author finds their current open issues in the selected category", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const own = {
    ...CARD,
    own: true,
    tags: ["differential pair"],
    classification: PAIR_CLASSIFICATION,
  };
  await serveReview(
    page,
    [
      said({ kind: "issue", note: "Open on this revision" }),
      said({ id: "comment", number: 2, note: "Ordinary comment" }),
      said({
        id: "resolved",
        number: 3,
        kind: "issue",
        resolved: true,
        note: "Already checked",
      }),
      said({
        id: "earlier",
        number: 4,
        kind: "issue",
        revision: "earlier-version",
        current: false,
        note: "Issue from an earlier revision",
      }),
    ],
    {
      communityEntries: () => [
        {
          ...own,
          name: "My open issue",
          issues: 1,
          comments: 1,
          outcome: "flagged",
        },
        { ...own, id: "comment-only", name: "Only comments", comments: 1 },
        { ...own, id: "resolved-only", name: "Resolved issues only" },
        { ...own, id: "earlier-only", name: "Earlier issues only" },
        {
          ...own,
          id: "elsewhere",
          name: "Another category",
          tags: ["oscillator"],
          classification: { function: "oscillator", implementations: [] },
          issues: 1,
          outcome: "flagged",
        },
        {
          ...own,
          id: "another-author",
          name: "Someone else's issue",
          own: false,
          issues: 1,
        },
      ],
    },
  );

  await page.goto("/review?scope=community&tags=differential+pair");
  await page.getByRole("button", { name: /My drawings & authors/ }).click();
  const issues = page.getByTestId("review-mine-flagged");
  await expect(issues).toHaveAccessibleName("Current open issues 1");
  await issues.click();
  await page.getByRole("button", { name: /My drawings & authors/ }).click();

  await expect(page.getByTestId("review-works-count")).toHaveText("1 drawing");
  await expect(page.getByTestId("review-work")).toContainText("My open issue");
  const note = (text: string) =>
    page.getByTestId("review-feedback").filter({ hasText: text });
  await expect(note("Open on this revision")).toContainText("Issue");
  await expect(note("Ordinary comment")).toBeVisible();
  await expect(note("Already checked")).toContainText("resolved");
  const earlierVersions = page.getByTestId("review-earlier");
  await earlierVersions.locator("summary").click();
  await expect(
    earlierVersions.getByText("Issue from an earlier revision"),
  ).toBeVisible();
});

test("A new revision refreshes the author's open issue filter", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  let revision = VERSION;
  const oldIssue = said({
    kind: "issue",
    public: false,
    note: "Issue on the older drawing",
  });
  await serveReview(page, [], {
    communityEntries: () => [
      {
        ...CARD,
        own: true,
        previewRevision: revision,
        outcome: revision === VERSION ? "flagged" : "passed",
      },
    ],
  });
  await page.route(
    (url) =>
      url.pathname === `/api/gallery/${CARD.id}` &&
      url.searchParams.has("summary"),
    (route) =>
      route.fulfill({
        json: {
          entry: { ...CARD, previewRevision: revision },
          status: "public",
        },
      }),
  );
  await page.route(`**/api/gallery/${CARD.id}/reviews`, (route) =>
    route.fulfill({
      json: {
        revision,
        items:
          revision === VERSION
            ? [oldIssue]
            : [
                { ...oldIssue, current: false },
                said({
                  id: "new-pass",
                  revision: NEWER,
                  kind: "pass",
                  public: false,
                }),
              ],
        fixes: [],
      },
    }),
  );

  await page.goto("/review?scope=community&mine=flagged");
  await expect(page.getByTestId("review-work")).toContainText(CARD.name);
  await expect(page.getByTestId("review-feedback")).toContainText(
    "Issue on the older drawing",
  );
  revision = NEWER;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByTestId("review-works-count")).toHaveText("0 drawings");

  await page.getByRole("button", { name: /My drawings & authors/ }).click();
  const passed = page.getByTestId("review-mine-passed");
  await expect(passed).toHaveAccessibleName("Passed 1");
  await passed.click();
  await page.getByRole("button", { name: /My drawings & authors/ }).click();
  const earlier = page.getByTestId("review-earlier");
  await earlier.locator("summary").click();
  await expect(earlier.getByText("Issue on the older drawing")).toBeVisible();
});

test("An author's stale comment keeps its draft when the drawing leaves open issues", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  let revision = VERSION;
  await serveReview(page, [said({ kind: "issue", public: false })], {
    communityEntries: () => [
      {
        ...CARD,
        own: true,
        previewRevision: revision,
        outcome: revision === VERSION ? "flagged" : undefined,
      },
    ],
    refuse: () => {
      revision = NEWER;
      return {
        status: 409,
        json: { error: "stale", previewRevision: revision },
      };
    },
  });
  await page.goto("/review?scope=community&mine=flagged");
  await page.getByAltText("The drawing under review").first().click();
  await page.getByRole("button", { name: "Comment at M1" }).click();
  const note = page.locator(".review-note");
  await note.fill("Here is why I used M1.");
  await page.getByRole("button", { name: "Comment", exact: true }).click();

  await expect(page.getByTestId("review-works-count")).toHaveText("0 drawings");
  await expect(note).toHaveValue("Here is why I used M1.");
  await expect(page.getByTestId("review-anchor")).toContainText("M1");
  await expect(page.getByTestId("review-anchor-old")).toContainText("4f1c2d9");
  await expect(page.getByRole("alert")).toContainText("The drawing changed.");
  await expect(
    page.getByRole("button", { name: "Comment", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "I checked version 9a8b7c6" }),
  ).toBeVisible();
});

test("Resolving an author's last open issue updates their filtered list", async ({
  page,
}) => {
  await signIn(page, sessionUser({ isOwner: true }));
  const issue = said({
    id: "author-open-issue",
    kind: "issue",
    public: false,
    note: "An unresolved issue",
  });
  await serveReview(page, [issue], {
    communityEntries: () => [
      { ...CARD, own: true, outcome: issue.resolved ? undefined : "flagged" },
    ],
  });
  await page.route(
    `**/api/gallery/${CARD.id}/reviews/author-open-issue`,
    (route) => {
      issue.resolved = true;
      return route.fulfill({ json: { ok: true } });
    },
  );

  await page.goto("/review?scope=community&mine=flagged");
  const works = page.getByTestId("review-works-count");
  await expect(works).toHaveText("1 drawing");
  await page.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(works).toHaveText("0 drawings");
  await expect(page.getByTestId("review-feedback")).toContainText(
    "Issue · resolved",
  );
});

test("A visitor reads numbered feedback and finds it on the drawing without signing in", async ({
  page,
}) => {
  await signIn(page, null);
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET" && request.url().includes("/api/gallery"))
      writes.push(request.url());
  });
  await serveReview(page, [
    said({
      note: "Why is M1 this wide?",
      anchor: { kind: "device", side: "redraw", instanceId: "M1", name: "M1" },
      replies: [
        {
          id: "casey-answer",
          entryId: ENTRY.id,
          reviewId: "r-1",
          targetId: "r-1",
          reviewer: "Casey",
          mine: false,
          note: "The width sets the current ratio.",
          at: "2026-12-11T00:01:00Z",
        },
        {
          id: "reader-answer",
          entryId: ENTRY.id,
          reviewId: "r-1",
          targetId: "casey-answer",
          reviewer: "Reader",
          mine: false,
          note: "That explains the ratio.",
          at: "2026-12-11T00:02:00Z",
        },
      ],
    }),
    said({
      id: "r-2",
      kind: "issue",
      number: 2,
      note: "The gap between the stages is too wide.",
      anchor: { kind: "box", side: "redraw", x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
    }),
    said({ id: "r-3", kind: "pass", number: null, reviewer: "Checker" }),
    said({
      id: "r-0",
      revision: "0ld0ld0ld",
      current: false,
      number: 0,
      note: "On the first version.",
    }),
  ]);
  await page.goto("/review?scope=community&refs=0");

  await expect(page.getByTestId("review-counts")).toHaveText(
    "1 open issue · 1 comment",
  );
  await expect(
    page.getByText("No reference image.", { exact: true }),
  ).toBeVisible();
  const feed = page.locator(".review-feed > ol [data-testid=review-feedback]");
  await expect(feed).toHaveCount(2);
  await expect(page.getByTestId("review-earlier")).toContainText(
    "Version history · 1",
  );
  await expect(page.getByTestId("review-check")).toContainText(
    "Passed by Checker",
  );
  // Both places are numbered on the drawing; choosing an item marks it.
  await expect(page.locator(".review-pin")).toHaveCount(2);
  const issue = feed
    .filter({ hasText: "gap between" })
    .locator(".review-fb-main");
  await issue.click();
  await expect(issue).toHaveAttribute("aria-pressed", "true");
  await page
    .locator(".review-pin-labels")
    .getByRole("button", { name: "Feedback 1", exact: true })
    .click();
  const conversation = feed.filter({ hasText: "Why is M1 this wide?" });
  await expect(conversation).toContainText("2 replies");
  await expect(conversation).toContainText("The width sets the current ratio.");
  await expect(conversation).toContainText("That explains the ratio.");
  const direct = conversation.getByTestId("review-reply").first();
  await expect(direct).not.toContainText("Why is M1 this wide?");
  await expect(direct.locator("time")).toHaveAttribute(
    "datetime",
    "2026-12-11T00:01:00Z",
  );
  await expect(conversation.locator(".review-fb-main")).not.toContainText(
    "Comment",
  );
  const more = direct.getByRole("button", { name: "More" });
  await more.press("Enter");
  await expect(
    direct.getByRole("link", { name: /View version 4f1c2d9/ }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  const target = conversation.getByRole("link", { name: "In reply to Casey" });
  await expect(target).toHaveAttribute("href", "#review-message-casey-answer");
  await target.click();
  await expect(conversation.getByTestId("review-reply").first()).toBeFocused();
  await expect(
    conversation.getByRole("button", { name: "Reply", exact: true }),
  ).toHaveCount(0);
  await issue.click();
  await expect(conversation.getByTestId("review-reply")).toHaveCount(0);
  await page
    .getByRole("region", { name: "Canvas SPICE netlist" })
    .getByRole("button", { name: "Feedback 1", exact: true })
    .click();
  await expect(conversation.getByTestId("review-reply")).toHaveCount(2);
  await issue.click();
  await conversation.locator(".review-fb-main").click();
  await expect(conversation.getByTestId("review-reply")).toHaveCount(2);
  // Nothing to write with, and nothing written.
  await expect(page.getByTestId("review-signed-out")).toBeVisible();
  await expect(page.getByTestId("review-compose")).toHaveCount(0);
  await expect(page.getByTestId("review-pass")).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("A reply keeps its message target and key across reload and another account’s submission", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const original = said({
    id: "comment-m1",
    note: "Why is M1 this wide?",
    anchor: { kind: "device", side: "redraw", instanceId: "M1", name: "M1" },
    replies: [
      {
        id: "casey-reply",
        entryId: ENTRY.id,
        reviewId: "comment-m1",
        targetId: "comment-m1",
        reviewer: "Casey",
        mine: false,
        note: "To set its transconductance.",
        at: "2026-12-11T00:01:00Z",
      },
    ],
  });
  await serveReview(page, [original]);
  const endpoint = `**/api/gallery/${ENTRY.id}/reviews/comment-m1/replies`;
  const attempts: { key: string | undefined; body: Item }[] = [];
  let signedInAccount = "u1";
  let intents = 0;
  await page.route(endpoint + "/intent", (route) => {
    intents += 1;
    return route.fulfill({
      json: { key: `account-reply-${intents}` },
    });
  });
  await page.route(endpoint + "/commit", (route) => {
    const request = route.request();
    const body = request.postDataJSON() as Item;
    attempts.push({ key: request.headers()["idempotency-key"], body });
    if (body.expectedReviewerId && body.expectedReviewerId !== signedInAccount)
      return route.fulfill({
        status: 409,
        json: { error: "reviewer-changed" },
      });
    if (attempts.length === 1)
      return route.fulfill({
        contentType: "application/json",
        body: '{"reply":',
      });
    return route.fulfill({
      json: {
        reply: {
          ...body,
          id: signedInAccount === "u2" ? "other-member-reply" : "member-reply",
          entryId: ENTRY.id,
          reviewId: "comment-m1",
          reviewer: "Member",
          mine: true,
          at: "2026-12-11T00:02:00Z",
        },
      },
    });
  });
  await page.goto("/review?scope=community&refs=0");
  const root = page.getByTestId("review-feedback");
  const topLevelCounts = page.getByTestId("review-counts");
  await expect(topLevelCounts).toContainText("1 comment");
  const originalCounts = await topLevelCounts.innerText();
  await expect(root).toContainText("1 reply");
  await page
    .locator(".review-pin-labels")
    .getByRole("button", { name: "Feedback 1", exact: true })
    .click();
  await page
    .getByTestId("review-compose")
    .getByRole("textbox")
    .fill("Private top-level draft.");
  const prior = root.getByTestId("review-reply");
  await expect(prior).not.toContainText("In reply to Reader");
  await prior.getByRole("button", { name: "Reply", exact: true }).click();
  const form = page.getByTestId("review-reply-compose");
  const draft = form.getByRole("textbox", { name: "Reply to Casey" });
  await expect(form).toContainText("To set its transconductance.");
  await draft.fill("Thanks, that explains the ratio.");
  await form.getByRole("button", { name: "Post reply" }).press("Enter");
  await expect(form.getByRole("alert")).toContainText("could not be confirmed");

  // Another tab changed the session cookie. This Review page still holds u1's draft.
  signedInAccount = "u2";
  await page.unroute("**/api/auth/me");
  await signIn(page, sessionUser({ id: "u2", displayName: "Other member" }));
  await form.getByRole("button", { name: "Retry reply" }).press("Enter");
  await expect(form).toHaveCount(0);
  await expect(
    page.getByTestId("review-compose").getByRole("textbox"),
  ).toHaveValue("");
  await root.locator(".review-fb-main").click();
  await prior.getByRole("button", { name: "Reply", exact: true }).click();
  await draft.fill("I was checking the same thing.");
  await form.getByRole("button", { name: "Post reply" }).press("Enter");
  await expect(form).toHaveCount(0);
  await expect(root).toContainText("2 replies");

  signedInAccount = "u1";
  await page.unroute("**/api/auth/me");
  await signIn(page, sessionUser());
  await page.reload();
  await expect(draft).toHaveValue("Thanks, that explains the ratio.");
  await form.getByRole("button", { name: "Retry reply" }).press("Enter");
  await expect(root).toContainText("2 replies");
  await expect(root.getByTestId("review-reply").last()).toContainText(
    "In reply to Casey",
  );
  await expect(form).toHaveCount(0);
  await expect(
    page.getByTestId("review-compose").getByRole("textbox"),
  ).toHaveValue("Private top-level draft.");
  await expect(page.locator(".review-pin")).toHaveCount(1);
  await expect(topLevelCounts).toHaveText(originalCounts);
  expect(intents).toBe(2);
  expect(attempts.map(({ key }) => key)).toEqual([
    "account-reply-1",
    "account-reply-1",
    "account-reply-2",
    "account-reply-1",
  ]);
  expect(attempts[0]?.body).toEqual(attempts[3]?.body);
  expect(attempts[2]?.body.expectedReviewerId).toBe("u2");
  expect(attempts[0]?.body).toEqual({
    targetId: "casey-reply",
    note: "Thanks, that explains the ratio.",
    expectedReviewerId: "u1",
  });
});

test("A reply confirmed after an account switch still names its author", async ({
  page,
}) => {
  await signIn(page, sessionUser({ displayName: "Ada" }));
  const root = said({
    id: "thread-root",
    note: "Which resistor sets the gain?",
  });
  await serveReview(page, [root]);
  const reviewPath = `**/api/gallery/${ENTRY.id}/reviews`;
  const endpoint = reviewPath + "/thread-root/replies";
  await page.route(endpoint + "/intent", (route) =>
    route.fulfill({ json: { key: "held-reply-intent" } }),
  );

  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const reply = {
    id: "held-reply",
    entryId: ENTRY.id,
    reviewId: "thread-root",
    targetId: "thread-root",
    reviewer: "Ada",
    mine: true,
    note: "The output resistor sets it.",
    at: "2026-12-11T00:01:00Z",
  };
  await page.route(endpoint + "/commit", async (route) => {
    await held;
    root.replies = [{ ...reply, mine: false }];
    await route.fulfill({ json: { reply } });
  });
  await page.route(reviewPath + "/commit", (route) =>
    route.fulfill({ status: 409, json: { error: "account-changed" } }),
  );
  await page.goto("/review?scope=community&refs=0");
  const feedback = page.getByTestId("review-feedback");
  await feedback.locator(".review-fb-main").click();
  await feedback.getByRole("button", { name: "Reply", exact: true }).click();
  const form = page.getByTestId("review-reply-compose");
  await form.getByRole("textbox").fill(reply.note);
  const committing = page.waitForRequest(endpoint + "/commit", {
    timeout: 10000,
  });
  await form.getByRole("button", { name: "Post reply" }).press("Enter");
  await committing;

  await page.unroute("**/api/auth/me");
  await signIn(page, sessionUser({ id: "u2", displayName: "Other member" }));
  // The separate Pass confirmation detects the changed session while the reply is pending.
  await page.getByTestId("review-pass").click();
  await page.getByTestId("review-pass-confirm").click();
  await expect(
    page.getByTestId("review-compose").getByRole("textbox"),
  ).toHaveValue("");
  await expect(form).toHaveCount(0);
  await feedback.locator(".review-fb-main").click();

  release();
  const shown = feedback.getByTestId("review-reply");
  await expect(shown).toContainText(reply.note);
  await expect(shown.locator("strong")).toHaveText("Ada");
  await expect(page.getByTestId("review-counts")).toHaveText("1 comment");
});

test("Changing drawings shares the same pending reply intent", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await serveReview(page, [
    said({ id: "navigation-comment", note: "Why this ratio?" }),
  ]);
  const other = { ...CARD, id: "g-next", name: "Other drawing" };
  await page.route("**/api/gallery/review/*/queue", (route) =>
    route.fulfill({
      json: {
        entries: route.request().url().includes("/community/")
          ? [CARD, other]
          : [],
      },
    }),
  );

  const endpoint = `**/api/gallery/${ENTRY.id}/reviews/navigation-comment/replies`;
  let releaseFirst!: () => void;
  const waitForFirst = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let intents = 0;
  const commits = new Set<string>();
  await page.route(endpoint + "/intent", async (route) => {
    const intent = ++intents;
    if (intent === 1) await waitForFirst;
    return route.fulfill({ json: { key: `navigation-reply-${intent}` } });
  });
  await page.route(endpoint + "/commit", (route) => {
    const request = route.request();
    const key = request.headers()["idempotency-key"]!;
    commits.add(key);
    return route.fulfill({
      json: {
        reply: {
          ...request.postDataJSON(),
          id: key,
          entryId: ENTRY.id,
          reviewId: "navigation-comment",
          reviewer: "Member",
          mine: true,
          at: "2026-12-11T00:02:00Z",
        },
      },
    });
  });

  await page.goto("/review?scope=community&refs=0");
  const selectDrawing = (id: string) =>
    page.locator(`[data-testid=review-work][data-entry="${id}"]`).click();
  await selectDrawing(ENTRY.id);
  const root = page.getByTestId("review-feedback");
  await root.getByRole("button", { name: "Reply", exact: true }).click();
  const composer = page.getByTestId("review-reply-compose");
  await composer.getByRole("textbox").fill("It sets the current mirror ratio.");
  try {
    await composer.getByRole("button", { name: "Post reply" }).press("Enter");
    await expect.poll(() => intents).toBe(1);
    await selectDrawing(other.id);
    await expect(page.getByTestId("review-head")).toContainText(other.name);
    await selectDrawing(ENTRY.id);
    await expect(composer.getByRole("textbox")).toHaveValue(
      "It sets the current mirror ratio.",
    );
    // Returning to the drawing observes the pending write before it lands.
    await expect(
      composer.getByRole("button", { name: "Posting…" }),
    ).toBeDisabled();
  } finally {
    releaseFirst();
  }
  await expect(composer).toHaveCount(0);
  await expect(root).toContainText("1 reply");
  expect(intents).toBe(1);
  expect([...commits]).toEqual(["navigation-reply-1"]);
});

test("A follow-up keeps its draft editable when the linked version is refused", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await serveReview(
    page,
    [
      said({
        id: "v1-issue",
        revision: "original-v1",
        current: false,
        kind: "issue",
        note: "M3 bulk is floating.",
        anchor: {
          kind: "device",
          side: "redraw",
          instanceId: "M3",
          name: "M3",
        },
      }),
    ],
    { communityEntries: () => [{ ...CARD, own: true }] },
  );
  const reviews = `**/api/gallery/${ENTRY.id}/reviews`;
  await page.route(reviews + "/versions", (route) =>
    route.fulfill({ json: { revisions: [VERSION, NEWER] } }),
  );
  let prepared = 0;
  await page.route(reviews + "/v1-issue/replies/intent", (route) =>
    route.fulfill({ json: { key: `follow-up-${++prepared}` } }),
  );
  const keys: (string | undefined)[] = [];
  await page.route(reviews + "/v1-issue/replies/commit", (route) => {
    const request = route.request();
    keys.push(request.headers()["idempotency-key"]);
    if (keys.length === 1)
      return route.fulfill({
        contentType: "application/json",
        body: '{"reply":',
      });
    if (keys.length === 2)
      return route.fulfill({
        status: 409,
        json: { error: "version-unavailable" },
      });
    return route.fulfill({
      json: {
        reply: {
          ...request.postDataJSON(),
          id: "owner-follow-up",
          entryId: ENTRY.id,
          reviewId: "v1-issue",
          reviewer: "Member",
          mine: true,
          at: "2026-12-11T00:02:00Z",
        },
      },
    });
  });
  await page.goto("/review?scope=community&refs=0");
  const earlier = page.getByTestId("review-earlier");
  await earlier.locator("summary").click();
  await earlier.getByRole("button", { name: "Reply", exact: true }).click();
  const composer = page.getByTestId("review-reply-compose");
  const text = composer.getByRole("textbox");
  const version = composer.getByLabel("Published version");
  const post = composer.getByRole("button", { name: "Post reply" });
  await text.fill("The published drawing ties the bulk to VSS.");
  await version.selectOption(NEWER);
  await post.press("Enter");
  await expect(composer.getByRole("alert")).toContainText(
    "could not be confirmed",
  );
  await composer.getByRole("button", { name: "Retry reply" }).press("Enter");
  await expect(composer.getByRole("alert")).toContainText(
    "Change or clear the version",
  );
  await expect(text).toHaveValue("The published drawing ties the bulk to VSS.");
  await version.selectOption(VERSION);
  await post.press("Enter");
  await expect(composer).toHaveCount(0);
  await expect(earlier).toContainText("Issue · open");
  await expect(earlier).toContainText("M3");
  await expect(
    earlier.getByRole("link", { name: /Published version/ }),
  ).toHaveAttribute(
    "href",
    `/api/gallery/${ENTRY.id}/reviews/versions/${VERSION}/preview.svg`,
  );
  await expect(page.locator(".review-pin")).toHaveCount(0);
  expect(keys).toEqual(["follow-up-1", "follow-up-1", "follow-up-2"]);
});

test("Writer actions refresh Least reviewed after withdrawal and a new pass", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const items = [said({ kind: "pass", mine: true, number: null })];
  const other = { ...CARD, id: "g-z", name: "Another drawing" };
  await serveReview(page, items, {
    communityEntries: () => [
      { ...CARD, reviews: items.length, passes: items.length },
      other,
    ],
  });
  await page.route("**/api/gallery/*/reviews/r-1", (route) => {
    items.splice(0);
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/review?scope=community&refs=0&sort=least+reviewed");
  const rows = page.getByTestId("review-work");
  await expect(rows.first()).toHaveAttribute("data-entry", other.id);
  await rows.last().click();
  await page
    .getByRole("button", { name: "Withdraw pass for version 4f1c2d9" })
    .click();
  await expect(rows.first()).toHaveAttribute("data-entry", ENTRY.id);
  await page.getByTestId("review-pass").click();
  await page.getByTestId("review-pass-confirm").click();
  await expect(rows.first()).toHaveAttribute("data-entry", other.id);
});
test("Writer actions keep declined edit text for recovery without changing the public note", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await serveReview(page, [said({ mine: true, note: "Published" })]);
  await page.route("**/api/gallery/*/reviews/r-1", (route) =>
    route.fulfill({ status: 409, json: { error: "history-full" } }),
  );
  await page.goto("/review?scope=community&refs=0");
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await page
    .locator('[data-message-id="r-1"]')
    .getByRole("button", { name: "More" })
    .click();
  await button("Edit comment").click();
  await page
    .getByLabel("Edit comment", { exact: true })
    .fill("Unsaved correction");
  await button("Save edit").click();
  await expect(page.getByLabel("Unsaved edit")).toHaveValue(
    "Unsaved correction",
  );
  await page.reload();
  await expect(page.getByLabel("Unsaved edit")).toHaveValue(
    "Unsaved correction",
  );
  await expect(page.getByTestId("review-feedback")).toContainText("Published");
  await button("Dismiss").click();
  await expect(page.getByLabel("Unsaved edit")).toHaveCount(0);
});

test("Writer actions redact a deleted reply from quotes and preserve a link to its placeholder", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const replies = [
    {
      id: "reply-a",
      entryId: ENTRY.id,
      reviewId: "r-1",
      targetId: "r-1",
      mine: true,
      reviewer: "Member",
      note: "My answer",
    },
    {
      id: "reply-b",
      entryId: ENTRY.id,
      reviewId: "r-1",
      targetId: "reply-a",
      mine: false,
      reviewer: "Casey",
      note: "Response",
    },
  ];
  await serveReview(page, [said({ note: "Question", replies })]);
  await page.route("**/api/gallery/*/reviews/reply-a", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      action: "delete",
      revision: VERSION,
    });
    Object.assign(replies[0]!, {
      deleted: true,
      mine: false,
      reviewer: "Deleted",
      note: "",
    });
    return route.fulfill({ json: { ok: true } });
  });
  const open = () => page.locator(".review-fb-main").click();
  await page.goto("/review?scope=community&refs=0");
  await open();
  await page
    .getByTestId("review-reply")
    .first()
    .getByRole("button", { name: "Reply", exact: true })
    .click();
  await expect(page.locator(".review-reply-compose blockquote")).toHaveText(
    "My answer",
  );
  await page
    .locator('[data-message-id="reply-a"]')
    .getByRole("button", { name: "More" })
    .click();
  await page.getByRole("button", { name: "Delete reply" }).click();
  await expect(
    page.getByRole("button", { name: "Undo", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".review-reply-compose blockquote")).toHaveCount(0);
  await page.reload();
  if (!(await page.getByTestId("review-reply").count())) await open();
  await expect(page.locator(".review-feed")).not.toContainText("My answer");
  await expect(page.locator(".review-feed")).toContainText("1 reply");
  await expect(
    page.getByRole("link", { name: "In reply to Deleted" }),
  ).toHaveAttribute("href", "#review-message-reply-a");
  await expect(page.getByTestId("review-reply").first()).toHaveText("Deleted");
  await expect(page.getByTestId("review-reply").last()).toContainText(
    "Response",
  );
});
test("Writer actions retry the same edit after reload, remove device references, Undo, and require a fresh pass confirmation", async ({
  page,
}) => {
  const user = sessionUser();
  await signIn(page, user);
  const anchor = {
    kind: "device",
    side: "redraw",
    instanceId: "M1",
    name: "M1",
  };
  const comment = said({
    id: "comment",
    mine: true,
    note: "First note",
    anchor,
  });
  const issue = said({
    id: "issue",
    kind: "issue",
    mine: true,
    number: 2,
    note: "Check M1",
    anchor,
  });
  const pass = said({ id: "pass", kind: "pass", mine: true, number: null });
  const items = [
    comment,
    issue,
    pass,
    said({ id: "other", number: 3, note: "Someone else" }),
  ];
  const posts = await serveReview(page, items);
  const attempts: string[] = [];
  await page.route("**/api/gallery/*/reviews/*", (route) => {
    const request = route.request();
    if (request.method() !== "PATCH") return route.fallback();
    const body = request.postDataJSON();
    expect(request.headers()["x-canvas-reviewer"]).toBe(user.id);
    expect(body.revision).toBe(VERSION);
    const id = request.url().split("/").at(-1);
    if (body.action === "edit") {
      attempts.push(request.headers()["idempotency-key"]!);
      if (attempts.length === 1) return route.abort();
      Object.assign(comment, { note: body.note, edited: true });
    } else if (body.action === "delete" || id === "pass")
      items.splice(
        items.findIndex((item) => item.id === id),
        1,
      );
    else if (body.action === "undo") items.unshift(comment);
    else if (id === "issue")
      Object.assign(issue, { withdrawn: true, anchor: null });
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/review?scope=community&refs=0");
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const menu = (id: string) =>
    page
      .locator('[data-message-id="' + id + '"]')
      .getByRole("button", { name: "More" });
  const actions = menu("comment");
  await menu("other").click();
  await expect(button("Edit comment")).toHaveCount(0);
  await expect(button("Delete comment")).toHaveCount(0);
  await actions.click();
  await button("Edit comment").click();
  await page.getByLabel("Edit comment", { exact: true }).fill("Corrected note");
  await button("Save edit").click();
  await expect(button("Retry change")).toBeVisible();
  await page.reload();
  await button("Retry change").click();
  await expect(page.getByTestId("review-feedback").first()).toContainText(
    "Edited",
  );
  expect(attempts).toEqual([expect.any(String), attempts[0]]);
  const work = page.getByTestId("review-work");
  const workComments = work.getByTitle("Comments on this version");
  await expect(workComments).toHaveText("2");
  await expect(work.getByTitle("Issues on this version")).toHaveText("1");
  const refs = button("Feedback 1");
  await expect(refs).toHaveCount(2);
  await actions.click();
  await button("Delete comment").click();
  await expect(refs).toHaveCount(0);
  await expect(workComments).toHaveText("1");
  await button("Undo").click();
  await expect(refs).toHaveCount(2);
  await expect(workComments).toHaveText("2");
  await menu("issue").click();
  await button("Withdraw issue").click();
  await expect(page.getByTestId("review-feedback").nth(1)).toContainText(
    "Withdrawn",
  );
  await expect(button("Feedback 2")).toHaveCount(0);
  await expect(work.getByTitle("Issues on this version")).toHaveCount(0);
  await expect(work.getByTitle("Passes of this version")).toBeVisible();
  await button("Withdraw pass for version 4f1c2d9").click();
  await expect(work.getByTitle("Passes of this version")).toHaveCount(0);
  await page.getByTestId("review-pass").click();
  expect(posts).toHaveLength(0);
  await page.getByTestId("review-pass-confirm").click();
  await expect(page.getByTestId("review-check")).toContainText("Passed by you");
  expect(posts).toHaveLength(1);
  await page.reload();
  await expect(page.getByTestId("review-feedback").first()).toContainText(
    "Corrected note",
  );
  await expect(page.getByTestId("review-counts")).toHaveText("2 comments");
  // Read the same post-action state as the drawing author and as Owner.
  // The HTTP suite independently verifies the store's counts and permissions.
  await page.unroute("**/api/auth/me");
  await signIn(page, sessionUser({ id: "author" }));
  await page.route("**/api/gallery/review/community/queue", (route) =>
    route.fulfill({
      json: {
        entries: [
          {
            ...CARD,
            own: true,
            comments: 2,
            issues: 0,
            passes: 1,
            outcome: "passed",
          },
        ],
      },
    }),
  );
  for (const message of items) message.mine = false;
  await page.goto("/review?scope=community&refs=0&mine=passed");
  await expect(work).toContainText(CARD.name);
  await actions.click();
  await expect(button("Edit comment")).toHaveCount(0);
  await expect(button("Delete comment")).toHaveCount(0);
  await page.getByRole("button", { name: /My drawings & authors/ }).click();
  await expect(page.getByTestId("review-mine-flagged")).toHaveAccessibleName(
    "Current open issues 0",
  );
  await page.unroute("**/api/auth/me");
  await signIn(page, sessionUser({ id: "owner", isOwner: true }));
  await page.route("**/api/gallery/sources/*/comparisons", (route) =>
    route.fulfill({ json: { comparisons: [] } }),
  );
  await page.route("**/api/gallery/sources/*/bookmarks", (route) =>
    route.fulfill({ json: { ids: [] } }),
  );
  await page.route("**/api/gallery/review/*/issues", (route) =>
    route.fulfill({ json: { issues: [], disputed: [] } }),
  );
  await page.route("**/api/gallery/review/*/people", (route) =>
    route.fulfill({
      json: {
        people: route.request().url().includes("/community/")
          ? [
              {
                person: "Member",
                reviews: 1,
                issues: 0,
                passes: 1,
                comments: 1,
                fixes: 0,
                changes: 0,
                circuits: 0,
                addressed: 0,
              },
            ]
          : [],
      },
    }),
  );
  await page.goto("/datasets");
  await expect(page.getByTestId("review-open-issues")).toContainText(
    "Open issues · 0",
  );
  await expect(page.getByTestId("review-summary").getByRole("cell")).toHaveText(
    ["Member", "1", "1", "0", "1", "0", "0", "0"],
  );
});
test("Browsing judges nothing; a comment, an issue on a device and a confirmed pass each post once", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET" && request.url().includes("/api/gallery"))
      writes.push(request.url());
  });
  const others = [
    { ...CARD, id: "g-buffer", name: "Source Follower" },
    { ...CARD, id: "g-mirror", name: "Current Mirror" },
  ];
  const posts = await serveReview(page, [], {
    communityEntries: () => [CARD, ...others],
  });
  await page.goto("/review?scope=community&refs=0");
  const counts = page.getByTestId("review-counts");
  const works = page.getByRole("region", { name: "Drawings" });
  for (const work of [...others, CARD]) {
    await works.getByRole("button", { name: new RegExp(work.name) }).click();
    await expect(page.locator(".review-item")).toHaveAttribute(
      "data-entry",
      work.id,
    );
    await expect(page.locator(".review-feed")).toHaveText(
      "No feedback on this version yet.",
    );
    await expect(counts).toHaveCount(0);
  }
  for (const key of ["ArrowRight", "ArrowLeft", "r", "Enter"])
    await page.keyboard.press(key);
  expect(writes).toEqual([]);
  await works.getByRole("button", { name: new RegExp(CARD.name) }).click();

  await page.route("**/like/intent", (route) => route.fulfill({ status: 404 }));
  await page.route("**/like", (route) =>
    route.fulfill({ json: { likes: 1, likedByViewer: true } }),
  );
  await page.keyboard.press("l");
  await expect(
    page.getByRole("button", { name: "Liked", exact: true }),
  ).toHaveText("1");
  expect(posts).toEqual([]);

  // A double click creates one whole-drawing comment.
  await page.locator(".review-note").fill("Is the tail current set by M1?");
  await page.getByTestId("review-comment").dblclick();
  await expect(counts).toHaveText("1 comment");
  const posted = page.locator(".review-fb.on");
  await expect(posted.locator(".num")).toHaveText("1");
  await expect(posted).not.toContainText("Whole drawing");
  await expect(posted).toContainText("Is the tail current set by M1?");
  await expect(page.locator(".review-note")).toHaveValue("");
  expect(posts[0]).toEqual({
    kind: "comment",
    revision: VERSION,
    note: "Is the tail current set by M1?",
    anchor: null,
  });

  // A device clicked on the drawing is where an issue points.
  await page.getByAltText("The drawing under review").first().click();
  await page.getByRole("button", { name: "Comment at M1" }).click();
  await expect(page.getByTestId("review-anchor")).toContainText("M1");
  await page.locator(".review-note").fill("M1 has no bulk connection.");
  await selectIssue(page);
  await page.getByTestId("review-submit-issue").click();
  await expect(posted.locator(".num")).toHaveText("2");
  await expect(posted).toContainText("Issue · open");
  await expect(posted).toContainText("M1");
  expect(posts[1]).toMatchObject({
    kind: "issue",
    anchor: { kind: "device", side: "redraw", instanceId: "M1" },
  });
  const toolbar = page.getByRole("group", { name: "Drawing controls" });
  await expect(toolbar.getByTestId("review-counts")).toHaveText(
    "1 open issue · 1 comment",
  );
  await expect(toolbar.getByTestId("review-pass")).toBeVisible();

  // A pass names the version and waits for a second click.
  await page.getByTestId("review-pass").click();
  await expect(page.getByTestId("review-check")).toContainText(
    "Nothing wrong with version 4f1c2d9?",
  );
  expect(posts).toHaveLength(2);
  await page.getByTestId("review-pass-confirm").click();
  await expect(page.getByTestId("review-check")).toContainText("Passed by you");
  expect(posts[2]).toEqual({
    kind: "pass",
    revision: VERSION,
    note: "",
    anchor: null,
  });
  await expect(page.getByTestId("review-pass")).toHaveCount(0);
  await expect(counts).toHaveText("1 open issue · 1 comment");
  await expect(
    works
      .getByRole("button", { name: new RegExp(CARD.name) })
      .getByTitle("Passes of this version"),
  ).toBeVisible();
  expect(posts).toHaveLength(3);
});

test("A pending pass keeps device inspection separate from the composer", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const posts = await serveReview(page, [], {
    refuse: () => ({
      status: 503,
      json: { error: "regional-unavailable" },
    }),
  });
  await page.goto("/review?scope=community&refs=0");
  await page.getByTestId("review-pass").click();
  await page.getByTestId("review-pass-confirm").click();
  await expect(page.getByTestId("review-pass-confirm")).toHaveText(
    "Retry pass",
  );
  const row = page
    .getByRole("region", { name: "Canvas SPICE netlist" })
    .getByRole("button", { name: /^M1 out/ });
  await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("review-lit")).toBeVisible();
  await expect(page.getByTestId("review-anchor")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(row).toHaveAttribute("aria-pressed", "false");

  await page.getByAltText("The drawing under review").click();
  await expect(row).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("review-anchor")).toHaveCount(0);
  expect(posts).toEqual([
    { kind: "pass", revision: VERSION, note: "", anchor: null },
  ]);
});

test("A post refused because the drawing changed keeps its words and place", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  let stale = true;
  const posts = await serveReview(page, [], {
    refuse: () =>
      stale
        ? { status: 409, json: { error: "stale", previewRevision: NEWER } }
        : null,
  });
  await page.goto("/review?scope=community&refs=0");
  await page.getByAltText("The drawing under review").first().click();
  await page.getByRole("button", { name: "Comment at M1" }).click();
  await page.locator(".review-note").fill("M1 looks floating.");
  await selectIssue(page);
  await page.getByTestId("review-submit-issue").click();
  await expect(page.getByRole("alert")).toContainText("The drawing changed.");
  await expect(page.locator(".review-note")).toHaveValue("M1 looks floating.");
  await expect(page.getByTestId("review-anchor")).toContainText("M1");
  await expect(page.getByTestId("review-anchor-old")).toContainText(
    "Written on version 4f1c2d9; the drawing is now version 9a8b7c6.",
  );
  await expect(page.getByTestId("review-submit-issue")).toBeDisabled();
  await page.locator(".review-note").press("Control+Enter");
  expect(posts).toHaveLength(1);

  stale = false;
  await page.getByRole("button", { name: "I checked version 9a8b7c6" }).click();
  await expect(page.getByTestId("review-submit-issue")).toBeEnabled();
  expect(posts).toHaveLength(1);
  await page.getByTestId("review-submit-issue").click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1]).toMatchObject({
    kind: "issue",
    revision: NEWER,
    note: "M1 looks floating.",
    anchor: { kind: "device", side: "redraw", instanceId: "M1" },
  });
});

test("A moved marker stays on the new drawing through a pending retry and reload", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  let afterStale = false;
  const posts = await serveReview(page, [], {
    communityEntries: () => [
      { ...CARD, previewRevision: afterStale ? NEWER : VERSION },
    ],
    refuse: () =>
      afterStale
        ? { status: 503, json: { error: "regional-unavailable" } }
        : { status: 409, json: { error: "stale", previewRevision: NEWER } },
  });
  await page.goto("/review?scope=community&refs=0");
  const note = page.locator(".review-note");
  const drawing = page.getByAltText("The drawing under review");
  await drawing.click();
  await page.getByRole("button", { name: "Comment at M1" }).click();
  await note.fill("Check the output wiring.");
  await selectIssue(page);
  await page.getByTestId("review-submit-issue").click();
  await expect(page.getByTestId("review-anchor-old")).toContainText(
    "Written on version 4f1c2d9; the drawing is now version 9a8b7c6.",
  );
  await expect(drawing).toHaveAttribute("src", new RegExp(NEWER));

  const marker = page.locator(".review-pin.is-draft");
  await expect(marker).toHaveCount(0);
  await drawing.click();
  await page.getByRole("button", { name: "Point at M1 instead" }).click();
  await expect(marker).toBeVisible();
  await page.getByRole("button", { name: "Box", exact: true }).click();
  await drawReviewBox(page, drawing, 0.15, 0.2);
  await expectReviewBox(drawing, marker, 0.15, 0.2);
  await expect(page.getByTestId("review-submit-issue")).toBeDisabled();
  await page.getByRole("button", { name: "I checked version 9a8b7c6" }).click();
  afterStale = true;
  await page.getByTestId("review-submit-issue").click();
  await expect(page.getByTestId("review-submit-issue")).toHaveAccessibleName(
    "Retry issue",
  );
  expect(posts[1]).toMatchObject({
    revision: NEWER,
    anchor: { kind: "box", side: "redraw" },
    note: "Check the output wiring.",
  });

  await page.reload();
  await expect(drawing).toHaveAttribute("src", new RegExp(NEWER));
  await expectReviewBox(drawing, marker, 0.15, 0.2);
  await expect(note).toHaveValue("Check the output wiring.");
  await expect(page.getByTestId("review-anchor-old")).toContainText(
    "Written on version 4f1c2d9; the drawing is now version 9a8b7c6.",
  );
  await expect(page.getByTestId("review-submit-issue")).toHaveAccessibleName(
    "Retry issue",
  );
  expect(posts).toHaveLength(2);
});

test("A pending comment survives reload, a newer drawing and an account switch", async ({
  page,
}) => {
  const reviewer = sessionUser();
  const other = sessionUser({
    id: "other-reviewer",
    displayName: "Other reviewer",
  });
  let activeAccount = reviewer.id;
  await signIn(page, reviewer);
  const items: Item[] = [];
  await serveReview(page, items);
  let latest = VERSION;
  await page.route(
    (url) =>
      url.pathname === `/api/gallery/${ENTRY.id}` &&
      url.searchParams.has("summary"),
    (route) =>
      route.fulfill({ json: { entry: { ...CARD, previewRevision: latest } } }),
  );
  await page.route("**/api/gallery/review/*/queue", (route) =>
    route.fulfill({
      json: {
        entries: route.request().url().includes("/community/")
          ? [{ ...CARD, previewRevision: latest }]
          : [],
      },
    }),
  );
  const attempts: Array<{ key: string | undefined; body: Item }> = [];
  const committed = said({
    note: "Is M1 intentionally wider?",
    anchor: { kind: "device", side: "redraw", instanceId: "M1", name: "M1" },
    mine: true,
  });
  await page.route(`**/api/gallery/${ENTRY.id}/reviews/commit`, (route) => {
    const request = route.request();
    if (request.headers()["x-canvas-reviewer"] !== activeAccount)
      return route.fulfill({ status: 409, json: { error: "account-changed" } });
    attempts.push({
      key: request.headers()["idempotency-key"],
      body: request.postDataJSON() as Item,
    });
    if (attempts.length < 5)
      return route.fulfill({
        status: 503,
        json: { error: "action-unconfirmed" },
      });
    items.push(committed);
    return route.fulfill({ json: { review: committed } });
  });
  await page.goto("/review?scope=community&refs=0");
  await page.getByAltText("The drawing under review").click();
  await page.getByRole("button", { name: "Comment at M1" }).click();
  await page.locator(".review-note").fill("Is M1 intentionally wider?");
  const comment = page.getByTestId("review-comment");
  await comment.click();
  await expect(page.getByTestId("review-compose-status")).toContainText(
    "Awaiting confirmation",
  );

  latest = NEWER;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByTestId("review-anchor-old")).toContainText(
    "version 9a8b7c6",
  );
  activeAccount = other.id;
  await signIn(page, other);
  // The shared cookie changes before this still-open composer reloads.
  await comment.click();
  await expect(page.getByTestId("review-compose")).toBeVisible();
  await expect(page.locator(".review-note")).toHaveValue("");
  await page.locator(".review-note").fill("A separate reviewer's observation.");
  await comment.click();
  await expect(page.getByTestId("review-compose-status")).toContainText(
    "Awaiting confirmation",
  );
  activeAccount = reviewer.id;
  await signIn(page, reviewer);
  await page.reload();
  await expect(page.locator(".review-note")).toHaveValue(
    "Is M1 intentionally wider?",
  );
  await expect(page.getByTestId("review-anchor")).toContainText("M1");
  await expect(page.getByTestId("review-anchor-old")).toContainText(
    "Written on version 4f1c2d9",
  );
  await expect(comment).toBeEnabled();
  await comment.click();
  await expect(page.getByTestId("review-compose-status")).toContainText(
    "posted on version 4f1c2d9",
  );
  const [first, , second] = attempts;
  expect(first?.key).toBeTruthy();
  expect(second?.key).toBeTruthy();
  expect(second?.key).not.toBe(first?.key);
  expect(attempts).toEqual([first, first, second, second, first]);
  await expect(page.getByTestId("review-counts")).toHaveCount(0);
  await expect(page.getByTestId("review-earlier")).toContainText(
    "Version history · 1",
  );
});

test("An issue receipt keeps the Owner's resolution on a fresh read", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const items: Item[] = [];
  await serveReview(page, items);
  const issue = said({
    kind: "issue",
    note: "The feedback wire is loose.",
    mine: true,
  });
  let failReadBack = false;
  await page.route(`**/api/gallery/${ENTRY.id}/reviews`, (route) =>
    failReadBack
      ? route.fulfill({ status: 503, json: { error: "unavailable" } })
      : route.fulfill({ json: { revision: VERSION, items, fixes: [] } }),
  );
  let awaiting = true;
  await page.route(`**/api/gallery/${ENTRY.id}/reviews/commit`, (route) => {
    if (awaiting)
      return route.fulfill({
        status: 503,
        json: { error: "action-unconfirmed" },
      });
    return route.fulfill({ json: { review: issue } });
  });
  await page.goto("/review?scope=community&refs=0");
  await page.locator(".review-note").fill("The feedback wire is loose.");
  await selectIssue(page);
  const submit = page.getByTestId("review-submit-issue");
  await submit.click();
  await expect(page.getByTestId("review-compose-status")).toContainText(
    "Awaiting confirmation",
  );

  awaiting = false;
  items.push({ ...issue, resolved: true });
  failReadBack = true;
  await submit.click();
  await expect(page.getByTestId("review-compose-status")).toContainText(
    "Issue posted",
  );
  await expect(page.getByTestId("review-feedback")).toHaveCount(0);
  await expect(page.getByTestId("review-counts")).toHaveCount(0);
  await expect(
    page
      .getByRole("region", { name: "Drawings" })
      .getByTitle("Issues on this version"),
  ).toHaveCount(0);
  const retryRead = page.getByRole("button", { name: "Retry feedback" });
  await expect(retryRead).toBeVisible();
  failReadBack = false;
  await retryRead.click();
  await expect(page.getByTestId("review-feedback")).toContainText("· resolved");
  await expect(page.getByTestId("review-counts")).toHaveCount(0);
});

test("A reload after transport confirmation restores the saved item", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await page.addInitScript(() => {
    type Signals = { pauseReviewReply?: boolean; reviewReceiptRead?: boolean };
    const signals = window as unknown as Signals;
    const clones = new WeakSet<Response>();
    const { clone, json } = Response.prototype;
    Response.prototype.clone = function () {
      const copy = clone.call(this);
      clones.add(copy);
      return copy;
    };
    Response.prototype.json = function () {
      if (
        signals.pauseReviewReply &&
        this.url.endsWith("/reviews/commit") &&
        !clones.has(this)
      ) {
        signals.reviewReceiptRead = true;
        return new Promise(() => undefined);
      }
      return json.call(this);
    };
  });
  const posts = await serveReview(page, []);
  await page.goto("/review?scope=community&refs=0");
  await page.evaluate(() => Object.assign(window, { pauseReviewReply: true }));
  await page.locator(".review-note").fill("The drain resistor is intentional.");
  await page.getByTestId("review-comment").click();
  await page.waitForFunction(
    () =>
      (window as unknown as { reviewReceiptRead?: boolean }).reviewReceiptRead,
  );
  await page.reload();
  await expect(page.getByTestId("review-feedback")).toContainText(
    "The drain resistor is intentional.",
  );
  await expect(page.locator(".review-note")).toHaveValue("");
  expect(posts).toHaveLength(1);
});

test("A confirmed issue preserves the queue counts during an incomplete feedback read", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const posts = await serveReview(page, []);
  await page.route("**/api/gallery/review/*/queue", (route) =>
    route.fulfill({
      json: {
        entries: route.request().url().includes("/community/")
          ? [{ ...CARD, comments: 2, passes: 1 }]
          : [],
      },
    }),
  );
  await page.route(`**/api/gallery/${ENTRY.id}/reviews`, async (route) => {
    if (posts.length === 0) return;
    await route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  await page.goto("/review?scope=community&refs=0");
  const card = page
    .getByRole("region", { name: "Drawings" })
    .getByRole("button", { name: new RegExp(CARD.name) });
  await expect(card.locator(".is-comment")).toHaveText("2");
  await expect(card.getByTitle("Passes of this version")).toBeVisible();
  await page.locator(".review-note").fill("Missing feedback connection.");
  await selectIssue(page);
  await page.getByTestId("review-submit-issue").click();
  await expect(page.getByTestId("review-compose-status")).toContainText(
    "Issue posted",
  );
  await expect(card.locator(".is-comment")).toHaveText("2");
  await expect(card.getByTitle("Passes of this version")).toBeVisible();
  await expect(page.getByTestId("review-counts")).toHaveText("2 comments");

  const feedback = page.getByRole("group", { name: "Drawing controls" });
  await expect(feedback.getByTestId("review-counts")).toHaveText("2 comments");
  await expect(feedback.getByTitle("1 pass", { exact: true })).toBeVisible();
});

test("A delayed feedback read cannot replace a later confirmed comment", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const items: Item[] = [];
  await serveReview(page, items);
  let holdNext = false;
  let held!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    held = resolve;
  });
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/gallery/${ENTRY.id}/reviews`, async (route) => {
    const json = { revision: VERSION, items: [...items], fixes: [] };
    if (holdNext) {
      holdNext = false;
      held();
      await delayed;
    }
    await route.fulfill({ json });
  });
  await page.goto("/review?scope=community&refs=0");
  await expect(page.locator(".review-feed")).toHaveText(
    "No feedback on this version yet.",
  );
  holdNext = true;
  const note = page.locator(".review-note");
  const comment = page.getByTestId("review-comment");
  await note.fill("The first statement.");
  await comment.click();
  await waiting;
  await expect(note).toHaveValue("");
  await note.fill("The second statement.");
  await comment.click();
  await expect(page.getByTestId("review-counts")).toHaveText("2 comments");
  const returned = page.waitForResponse(`**/api/gallery/${ENTRY.id}/reviews`);
  release();
  await (await returned).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
  await expect(page.getByTestId("review-counts")).toHaveText("2 comments");
});

test("Two publication notices received together show the last drawing", async ({
  page,
}) => {
  // Deliver both notices in one task so React may process them in one render.
  await page.addInitScript(() => {
    const NativeChannel = window.BroadcastChannel;
    window.BroadcastChannel = class extends NativeChannel {
      constructor(name: string) {
        super(name);
        if (name === "analog-canvas-gallery-change-v1")
          window.addEventListener("test-gallery-publication", (event) => {
            this.dispatchEvent(
              new MessageEvent("message", {
                data: (event as CustomEvent).detail,
              }),
            );
          });
      }
    };
  });
  await serveReview(page, []);
  await page.goto("/review?scope=community&refs=0");
  const drawing = page.getByAltText("The drawing under review");
  await expect(drawing).toHaveAttribute("src", new RegExp(VERSION));
  const latest = "1b2c3d4e5f";
  await page.evaluate(
    ([entryId, earlier, newest]) => {
      for (const previewRevision of [earlier, newest])
        window.dispatchEvent(
          new CustomEvent("test-gallery-publication", {
            detail: {
              type: "gallery-changed",
              sourceId: "test",
              entryId,
              previewRevision,
            },
          }),
        );
    },
    [ENTRY.id, NEWER, latest],
  );
  await expect(drawing).toHaveAttribute("src", new RegExp(latest));
});

test("A delayed stale refusal keeps the newer drawing already on screen", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await serveReview(page, []);
  const newest = "1a2b3c4d5e";
  await page.route(
    (url) =>
      url.pathname === `/api/gallery/${ENTRY.id}` &&
      url.searchParams.has("summary"),
    (route) =>
      route.fulfill({ json: { entry: { ...CARD, previewRevision: newest } } }),
  );
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    `**/api/gallery/${ENTRY.id}/reviews/commit`,
    async (route) => {
      await delayed;
      await route.fulfill({
        status: 409,
        json: { error: "stale", previewRevision: NEWER },
      });
    },
  );
  await page.goto("/review?scope=community&refs=0");
  await page.locator(".review-note").fill("Please check the tail current.");
  const committing = page.waitForRequest(
    `**/api/gallery/${ENTRY.id}/reviews/commit`,
  );
  await page.getByTestId("review-comment").click();
  await committing;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const drawing = page.getByAltText("The drawing under review");
  await expect(drawing).toHaveAttribute("src", new RegExp(newest));
  release();
  await expect(page.getByRole("alert")).toContainText("The drawing changed.");
  await expect(drawing).toHaveAttribute("src", new RegExp(newest));
  await expect(
    page.getByRole("button", { name: "I checked version 1a2b3c4" }),
  ).toBeVisible();
});

async function openLongComparison(page: Page) {
  const extra =
    "* Long netlist line for comparing devices and connections\n".repeat(100);
  await serveLocations(
    page,
    [
      said({
        note: "Why is M1 this wide?",
        anchor: {
          kind: "device",
          side: "redraw",
          instanceId: "M1",
          name: "XM1",
        },
      }),
    ],
    {
      sourceNetlist: SOURCE_SPICE + extra,
      canvas: {
        json: { netlist: { ...CANVAS_SPICE, text: CANVAS_SPICE.text + extra } },
      },
    },
  );
  await page.goto("/review?scope=analoggenie");
}

test("Feedback spans both drawings and SPICE in a persistent right sidebar", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await openLongComparison(page);
  await expect(page.getByTestId("review-counts")).toHaveText("1 comment");
  const panel = page.getByRole("complementary", { name: "Feedback" });
  const images = page.locator(".review-cols img");
  const sizes = () =>
    images.evaluateAll((nodes) =>
      nodes.map((node) => [node.clientWidth, node.clientHeight]),
    );
  const spice = page.getByTestId("netlist-1");
  for (const [width, height] of [
    [1280, 720],
    [1440, 900],
    [1920, 1080],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect(panel).toBeVisible();
    const sidebar = (await panel.boundingBox())!;
    const figures = (await page.locator(".review-cols").boundingBox())!;
    expect(sidebar.y).toBeCloseTo(figures.y, 0);
    expect(sidebar.x).toBeGreaterThan(figures.x + figures.width);
    const docked = await sizes();
    expect(docked).toHaveLength(2);
    for (const [w, h] of docked) {
      expect(w).toBeGreaterThan(width * 0.25);
      expect(h).toBeGreaterThan(height * 0.245);
    }
    const netlist = await spice.boundingBox();
    expect(netlist!.height).toBeGreaterThan(height * 0.17);
    expect(sidebar.x).toBeGreaterThan(netlist!.x + netlist!.width);
    expect(sidebar.y + sidebar.height).toBeCloseTo(
      netlist!.y + netlist!.height,
      0,
    );
    expect(
      await page.evaluate(() => [
        document.documentElement.scrollHeight - window.innerHeight,
        document.documentElement.scrollWidth - window.innerWidth,
      ]),
    ).toEqual([0, 0]);
    await expect(
      panel.getByRole("button", { name: "Expand discussion" }),
    ).toHaveCount(0);
  }
  // The smallest desktop still has two readable, scrollable SPICE views.
  await page.setViewportSize({ width: 901, height: 560 });
  await spice.scrollIntoViewIfNeeded();
  await expect(spice).toBeInViewport({ ratio: 0.95 });
  expect((await spice.boundingBox())!.height).toBeGreaterThanOrEqual(80);
  const frame = page.locator(".review-cols");
  const open = (await frame.boundingBox())!.width;
  await page.getByTestId("review-sidebar-fold").click();
  await expect
    .poll(async () => (await frame.boundingBox())!.width)
    .toBeGreaterThan(open);
});

test("A marker selects the thread and a focused reply survives sidebar resizing", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const reads: string[] = [];
  page.on("request", (request) => {
    if (
      request.url().includes("/preview.svg") ||
      request.url().includes("netlist=spice") ||
      request.url().includes("/comparisons/")
    )
      reads.push(request.url());
  });
  await openLongComparison(page);
  const panel = page.getByRole("complementary", { name: "Feedback" });
  const image = page.getByAltText("The drawing under review");
  const marker = page
    .locator(".review-cols")
    .getByRole("button", { name: "Feedback 1" });
  await expect(marker).toBeVisible();
  await image.hover();
  await page.mouse.wheel(0, -120);
  const zoom = page.getByTestId("review-pic-fit");
  const scale = await zoom.innerText();
  const before = await image.boundingBox();
  await marker.click();
  await expect(marker).toBeFocused();
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("review-lit")).toBeVisible();
  expect(await image.boundingBox()).toEqual(before);
  const spice = page.getByTestId("netlist-1");
  await spice.evaluate((el) => {
    el.scrollTop = 210;
  });
  const loaded = [...reads];
  const divider = page.getByRole("separator", { name: "Feedback width" });
  await divider.press("ArrowLeft");
  await divider.press("Enter");
  expect(await spice.evaluate((el) => el.scrollTop)).toBe(210);
  await expect(page.getByTestId("review-lit")).toBeVisible();
  await panel.getByRole("button", { name: "Reply", exact: true }).click();
  const reply = page.getByRole("textbox", { name: "Reply to Reader" });
  await reply.fill("It sets the gain.");
  await expect(reply).toBeInViewport({ ratio: 0.98 });
  const grip = (await divider.boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + 50);
  await page.mouse.down();
  await page.mouse.move(grip.x - 45, grip.y + 50);
  await page.mouse.up();
  await expect(reply).toBeFocused();
  await divider.dblclick();
  await expect(reply).toHaveValue("It sets the gain.");
  await expect(reply).toBeFocused();
  await expect(zoom).toHaveText(scale);
  expect(await image.boundingBox()).toEqual(before);
  expect(reads).toEqual(loaded);
  await zoom.click();
  await expect(zoom).toBeHidden();
});

test("Review adapts the drawing split until a reader sets or resets it", async ({
  page,
}) => {
  await signIn(page, null);
  await serveReview(page, [], {
    communityEntries: () => [
      CARD,
      { ...CARD, id: "tall", name: "Tall drawing" },
    ],
  });
  await page.route("**/tall/preview.svg*", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: PREVIEW.replace("100 60", "100 200"),
    }),
  );
  await page.goto("/review?scope=community");
  const split = page.getByRole("separator", { name: "Drawing height" });
  const height = async () =>
    (await page.locator(".review-cols").boundingBox())!.height;
  await expect(split).toBeVisible();
  await expect(page.getByAltText("The drawing under review")).toBeVisible();
  const single = await height();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect.poll(height).toBeGreaterThan(single);
  const tall = await height();
  await split.press("ArrowUp");
  expect(await height()).toBeLessThan(tall);
  const handle = (await split.boundingBox())!;
  await page.mouse.move(handle.x + 15, handle.y + 5);
  await page.mouse.down();
  await page.mouse.move(handle.x + 15, handle.y - 75);
  await page.mouse.up();
  const chosen = await height();
  expect(chosen).toBeLessThan(tall - 60);
  await page.reload();
  await expect.poll(height).toBeCloseTo(chosen, 0);
  await page.getByRole("button", { name: "Reset drawing height" }).click();
  await expect.poll(height).toBeCloseTo(tall, 0);
  await page.getByRole("button", { name: "Previous", exact: true }).click();
  await expect.poll(height).toBeCloseTo(single, 0);
});

test("Loading the names of reviewers keeps the drawing still at the desktop threshold", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await page.setViewportSize({ width: 901, height: 560 });
  await serveReview(page, [], {
    communityEntries: () => [{ ...CARD, name: "MOS", comments: 1, passes: 1 }],
  });
  const details = Promise.withResolvers<void>();
  await page.route("**/api/gallery/*/reviews", async (route) => {
    await details.promise;
    await route.fulfill({
      json: {
        revision: VERSION,
        items: [
          said({ note: "A question" }),
          said({
            id: "r2",
            kind: "pass",
            number: null,
            reviewer: "A long reviewer name",
          }),
        ],
        fixes: [],
      },
    });
  });
  await page.goto("/review?scope=community");
  await expect(page.getByTestId("review-pass")).toBeVisible();
  await expect(page.getByText("Loading feedback…")).toBeVisible();
  const picture = page.getByAltText("The drawing under review");
  await expect(picture).toBeVisible();
  const before = await picture.boundingBox();
  details.resolve();
  await expect(page.getByTestId("review-check")).toContainText(
    "A long reviewer name",
  );
  expect(await picture.boundingBox()).toEqual(before);
});

test("Review stacks narrow evidence and keeps both long netlists reachable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, sessionUser());
  const text = "* " + "Wide line ".repeat(32) + "\n" + SOURCE_SPICE.repeat(20);
  await serveLocations(page, [said({ note: "Check this." })], {
    sourceNetlist: text,
    canvas: {
      json: { netlist: { ...CANVAS_SPICE, text: CANVAS_SPICE.text + text } },
    },
  });
  await page.goto("/review?scope=analoggenie");
  const source = page.getByRole("region", { name: "Source SPICE netlist" });
  const canvas = page.getByRole("region", { name: "Canvas SPICE netlist" });
  await expect(
    page.getByRole("separator", { name: "Drawing height" }),
  ).toBeHidden();
  await expect(source).toContainText("Wide line");
  await expect(canvas).toContainText("Wide line");
  for (const content of [
    page.getByTestId("review-pass"),
    page.getByAltText("The drawing under review"),
    page.getByTestId("review-compose"),
    source,
    canvas,
  ]) {
    await content.scrollIntoViewIfNeeded();
    await expect(content).toBeInViewport({ ratio: 0.99 });
  }
  expect((await canvas.boundingBox())!.y).toBeGreaterThan(
    (await source.boundingBox())!.y,
  );
});

test("A direct Review drawing survives failure of its own list", async ({
  page,
}) => {
  await signIn(page, null);
  await serveReview(page, []);
  await page.route("**/api/gallery/review/community/queue", (route) =>
    route.fulfill({ status: 503, json: { error: "unavailable" } }),
  );
  let releaseEntry!: () => void;
  const entryReady = new Promise<void>((resolve) => (releaseEntry = resolve));
  await page.route(`**/api/gallery/${ENTRY.id}?summary=1`, async (route) => {
    await entryReady;
    await route.fulfill({ json: { entry: CARD, status: "public" } });
  });

  await page.goto(`/review?scope=community&id=${ENTRY.id}`);
  await expect(page.getByTestId("review-scope-community")).toContainText("!");
  await expect(page.getByTestId("review-status")).toHaveText(
    "Loading the drawing…",
  );
  releaseEntry();

  await expect(page.getByTestId("review-head")).toContainText(ENTRY.name);
  await expect(page).toHaveURL(new RegExp(`id=${ENTRY.id}`));
  const picture = page.getByAltText("The drawing under review");
  await expect
    .poll(() =>
      picture.evaluate((image) => (image as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(0);
  await picture.hover();
  await page.mouse.wheel(0, -120);
  await expect(page.getByTestId("review-pic-fit")).toBeVisible();
});

test("Review keeps author permissions when a linked drawing outlives its list", async ({
  page,
}) => {
  const viewer = sessionUser();
  await signIn(page, viewer);
  await serveReview(page, []);
  let listFailed = true;
  await page.route("**/api/gallery/review/community/queue", (route) =>
    listFailed
      ? route.fulfill({ status: 503, json: { error: "unavailable" } })
      : route.fulfill({ json: { entries: [{ ...CARD, own: true }] } }),
  );
  await page.route(`**/api/gallery/${ENTRY.id}?summary=1`, (route) =>
    route.fulfill({
      json: { entry: { ...CARD, ownerUserId: viewer.id }, status: "public" },
    }),
  );

  await page.goto(`/review?scope=community&id=${ENTRY.id}`);
  await expect(page.getByTestId("review-head")).toContainText(ENTRY.name);
  await expect(page.getByTestId("review-comment")).toBeVisible();
  await expect(page.getByTestId("review-submit-issue")).toHaveCount(0);
  await expect(page.getByTestId("review-pass")).toHaveCount(0);
  const referenceDrop = page.getByTestId("review-reference-drop");
  await expect(referenceDrop).toHaveCount(0);

  listFailed = false;
  await page.reload();
  await expect(referenceDrop).toBeVisible();
  const drawing = (await page
    .locator(".review-cols .review-pic")
    .boundingBox())!;
  const workspace = (await page.locator(".review-drawer").boundingBox())!;
  expect(drawing.width).toBeGreaterThan(workspace.width * 0.95);
  expect((await referenceDrop.boundingBox())!.y).toBeGreaterThanOrEqual(
    drawing.y + drawing.height,
  );
});

test("A summary for a private entry does not open it in Review", async ({
  page,
}) => {
  const viewer = sessionUser();
  await signIn(page, viewer);
  await serveReview(page, []);
  await page.route("**/api/gallery/review/community/queue", (route) =>
    route.fulfill({ json: { entries: [] } }),
  );
  await page.route(`**/api/gallery/${ENTRY.id}?summary=1`, (route) =>
    route.fulfill({
      json: { entry: { ...CARD, ownerUserId: viewer.id }, status: "pending" },
    }),
  );

  await page.goto(`/review?scope=community&id=${ENTRY.id}`);
  await expect(page.getByTestId("review-status")).toHaveText(
    "This linked drawing could not be loaded.",
  );
  await expect(page.getByAltText("The drawing under review")).toHaveCount(0);
});

test("A later Review list advances a linked drawing to its current revision", async ({
  page,
}) => {
  await signIn(page, null);
  await serveReview(page, []);
  let releaseList!: () => void;
  const list = new Promise<void>((resolve) => (releaseList = resolve));
  let published = false;
  await page.route("**/api/gallery/review/community/queue", async (route) => {
    await list;
    await route.fulfill({
      json: { entries: [{ ...CARD, previewRevision: NEWER }] },
    });
  });
  await page.route(`**/api/gallery/${ENTRY.id}?summary=1`, (route) =>
    route.fulfill({
      json: {
        entry: { ...CARD, previewRevision: published ? NEWER : VERSION },
        status: "public",
      },
    }),
  );

  await page.goto(`/review?scope=community&id=${ENTRY.id}`);
  const preview = page.getByAltText("The drawing under review");
  await expect(preview).toHaveAttribute("src", new RegExp(VERSION));
  published = true;
  releaseList();
  await expect(page.getByTestId("review-work")).toBeVisible();
  await expect(preview).toHaveAttribute("src", new RegExp(NEWER));
});

test("Review recovers an unavailable linked preview from a newer list revision", async ({
  page,
}) => {
  await signIn(page, null);
  await serveReview(page, []);
  let releaseList!: () => void;
  const list = new Promise<void>((resolve) => (releaseList = resolve));
  let listed = false;
  await page.route("**/api/gallery/review/community/queue", async (route) => {
    await list;
    await route.fulfill({
      json: { entries: [{ ...CARD, previewRevision: NEWER }] },
    });
  });
  await page.route(`**/api/gallery/${ENTRY.id}?summary=1`, (route) =>
    listed
      ? route.fulfill({ status: 503, json: { error: "unavailable" } })
      : route.fulfill({ json: { entry: CARD, status: "public" } }),
  );
  await page.route(
    (url) =>
      url.pathname === `/api/gallery/${ENTRY.id}/preview.svg` &&
      url.searchParams.get("v") === VERSION,
    (route) =>
      route.fulfill({ status: 404, json: { error: "revision-unavailable" } }),
  );

  await page.goto(`/review?scope=community&id=${ENTRY.id}`);
  await expect(page.getByText("Canvas schematic unavailable.")).toBeVisible();
  const confirmation = page.waitForResponse(
    (response) =>
      response.url().endsWith("?summary=1") && response.status() === 503,
  );
  listed = true;
  releaseList();
  await confirmation;
  const preview = page.getByAltText("The drawing under review");
  await expect(preview).toHaveAttribute("src", new RegExp(NEWER));
  await expect
    .poll(() =>
      preview.evaluate((image) => (image as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(0);
  await preview.hover();
  await page.mouse.wheel(0, -120);
  await expect(page.getByTestId("review-pic-fit")).toBeVisible();
});

test("A stale Review list preserves the zoomed drawing during revision recovery", async ({
  page,
}) => {
  await signIn(page, null);
  await serveReview(page, []);
  let releaseList!: () => void;
  const list = new Promise<void>((resolve) => (releaseList = resolve));
  let listed = false;
  await page.route("**/api/gallery/review/community/queue", async (route) => {
    await list;
    await route.fulfill({ json: { entries: [CARD] } });
  });
  const summaryPath = `**/api/gallery/${ENTRY.id}?summary=1`;
  await page.route(summaryPath, (route) =>
    listed
      ? route.fulfill({ status: 503, json: { error: "unavailable" } })
      : route.fulfill({
          json: {
            entry: { ...CARD, previewRevision: NEWER },
            status: "public",
          },
        }),
  );

  await page.goto(`/review?scope=community&id=${ENTRY.id}`);
  const preview = page.getByAltText("The drawing under review");
  await expect(preview).toHaveAttribute("src", new RegExp(NEWER));
  await expect
    .poll(() =>
      preview.evaluate((image) => (image as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(0);
  await preview.hover();
  await page.mouse.wheel(0, -120);
  const fit = page.getByTestId("review-pic-fit");
  await expect(fit).toBeVisible();
  const retryRead = page.waitForResponse(
    (response) =>
      response.url().endsWith("?summary=1") && response.status() === 503,
  );
  listed = true;
  releaseList();
  await retryRead;
  await expect(page.getByTestId("review-work")).toBeVisible();
  await expect(preview).toHaveAttribute("src", new RegExp(NEWER));
  await expect(fit).toBeVisible();
});

test("A stale refusal advances both snapshots of a pinned linked drawing", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const current = "1b2c3d4e5f";
  const posts = await serveReview(page, [], {
    refuse: () => ({
      status: 409,
      json: { error: "stale", previewRevision: current },
    }),
  });
  let releaseList!: () => void;
  const list = new Promise<void>((resolve) => (releaseList = resolve));
  let listed = false;
  await page.route("**/api/gallery/review/community/queue", async (route) => {
    await list;
    await route.fulfill({
      json: { entries: [{ ...CARD, previewRevision: NEWER }] },
    });
  });
  await page.route(`**/api/gallery/${ENTRY.id}?summary=1`, (route) =>
    listed
      ? route.fulfill({ status: 503, json: { error: "unavailable" } })
      : route.fulfill({ json: { entry: CARD, status: "public" } }),
  );
  await page.goto(`/review?scope=community&id=${ENTRY.id}`);
  const drawing = page.getByAltText("The drawing under review");
  await expect(drawing).toHaveAttribute("src", new RegExp(VERSION));
  const failedConfirmation = page.waitForResponse(
    (response) =>
      response.url().endsWith("?summary=1") && response.status() === 503,
  );
  listed = true;
  releaseList();
  await failedConfirmation;
  await expect(drawing).toHaveAttribute("src", new RegExp(VERSION));
  const note = page.locator(".review-note");
  await note.fill("Keep the current reference connected.");
  await page.getByTestId("review-comment").click();

  await expect(drawing).toHaveAttribute("src", new RegExp(current));
  await expect(note).toHaveValue("Keep the current reference connected.");
  await expect(
    page.getByRole("button", { name: "I checked version 1b2c3d4" }),
  ).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ revision: VERSION });
});

for (const includesReceipt of [false, true]) {
  test(`A delayed feedback retry preserves comment order when it ${includesReceipt ? "includes" : "omits"} the acknowledged comment`, async ({
    page,
  }) => {
    await signIn(page, sessionUser());
    const saved: Item[] = [];
    await serveReview(page, saved);
    let finishRetry!: () => void;
    const retryReply = new Promise<void>((resolve) => (finishRetry = resolve));
    let retrying = false;
    const reviewPath = `**/api/gallery/${ENTRY.id}/reviews`;
    await page.route(reviewPath, async (route) => {
      if (!retrying)
        return route.fulfill({ status: 503, json: { error: "unavailable" } });
      await retryReply;
      return route.fulfill({
        json: {
          revision: VERSION,
          items: [
            ...(includesReceipt ? saved : []),
            said({
              id: "r-second",
              number: 2,
              note: "A later comment.",
              at: "2026-12-11T01:00:00Z",
            }),
          ],
          fixes: [],
        },
      });
    });

    await page.goto("/review?scope=community");
    const retry = page.getByRole("button", { name: "Retry feedback" });
    await expect(retry).toBeVisible();
    retrying = true;
    await retry.click();
    await expect(page.getByText("Loading feedback…")).toBeVisible();
    const note = "Does the tail current match the reference?";
    await page.locator(".review-note").fill(note);
    await page.getByTestId("review-comment").click();
    await expect(page.getByTestId("review-feedback")).toContainText(note);
    finishRetry();
    await expect(page.getByText("Loading feedback…")).toHaveCount(0);
    await expect(
      page.getByTestId("review-feedback").locator(".text"),
    ).toHaveText([note, "A later comment."]);
  });
}

test("Failed netlist and feedback can be retried on the zoomed drawing", async ({
  page,
}) => {
  await signIn(page, null);
  await serveReview(page, []);
  let releaseFailure!: () => void;
  const failure = new Promise<void>((resolve) => (releaseFailure = resolve));
  let recovered = false;
  let changed = false;
  const netlists = page.locator(".review-netlists");
  const feedback = page.locator(".review-feed");
  await page.route(
    (url) =>
      url.pathname === `/api/gallery/${ENTRY.id}` &&
      url.searchParams.has("netlist"),
    async (route) => {
      await failure;
      return recovered
        ? route.fulfill({
            json: {
              entry: { ...CARD, previewRevision: changed ? NEWER : VERSION },
              netlist: { text: changed ? "* Other version" : " " },
            },
          })
        : route.fulfill({ status: 503, json: { error: "unavailable" } });
    },
  );
  await page.route(`**/api/gallery/${ENTRY.id}/reviews`, async (route) => {
    await failure;
    return recovered
      ? route.fulfill({ json: { revision: VERSION, items: [], fixes: [] } })
      : route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  await page.goto("/review?scope=community");
  const image = page.getByAltText("The drawing under review");
  await expect
    .poll(() =>
      image.evaluate((element) => (element as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(0);
  await image.hover();
  await page.mouse.wheel(0, -120);
  const fit = page.getByTestId("review-pic-fit");
  await expect(fit).toBeVisible();
  await expect(netlists).toContainText("Loading the netlist");
  await expect(feedback).toContainText("Loading feedback");
  const before = await image.boundingBox();
  releaseFailure();

  await expect(netlists).toContainText("The netlist could not be loaded.");
  await expect(feedback).toContainText("The feedback could not be loaded");
  expect(await image.boundingBox()).toEqual(before);
  recovered = true;
  changed = true;
  const retryNetlist = netlists.getByRole("button", {
    name: "Retry Canvas netlist",
  });
  await retryNetlist.click();
  await expect(netlists).toContainText(
    "The netlist belongs to a different version.",
  );
  await expect(fit).toBeVisible();
  changed = false;
  await retryNetlist.click();
  await feedback.getByRole("button", { name: "Retry feedback" }).click();
  await expect(netlists).toContainText("This drawing exports no netlist.");
  await expect(feedback).toHaveText("No feedback on this version yet.");
  await expect(page.getByTestId("review-head")).toContainText(ENTRY.name);
  await expect(fit).toBeVisible();
});

test("A linked drawing shows before its list, slow and failed lists say so, and quick clicks end on the last drawing", async ({
  page,
}) => {
  await signIn(page, null);
  const names = { "g-one": "One", "g-two": "Two", "g-three": "Three" };
  const filler = Array.from({ length: 20 }, (_, index) => ({
    ...CARD,
    id: `other-${index}`,
    name: `Other drawing ${index}`,
  }));
  type Id = keyof typeof names;
  let finishSecond!: () => void;
  const second = new Promise<void>((done) => (finishSecond = done));
  const idOf = (url: URL) =>
    /^\/api\/gallery\/(g-one|g-two|g-three)(?:\/reviews)?$/.exec(
      url.pathname,
    )?.[1] as Id | undefined;
  const secondAnswers = new Set<string>();
  const answer = async (
    id: Id,
    detail: "feedback" | "netlist",
    reply: () => Promise<void>,
  ) => {
    if (id === "g-two") await second;
    // The browser may already have cancelled requests for the old drawing.
    await reply().catch(() => undefined);
    if (id === "g-two") secondAnswers.add(detail);
  };
  let release = () => {};
  const community = new Promise<void>((done) => (release = done));
  await page.route("**/preview.svg*", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: PREVIEW }),
  );
  await page.route("**/api/gallery/review/*/queue", async (route) => {
    const store = route.request().url().split("/review/")[1]!.split("/")[0];
    if (store === "analoggenie")
      return route.fulfill({ status: 500, json: { error: "boom" } });
    // AMS-Net's list never comes.
    if (store === "amsnet") return;
    if (store !== "community") return route.fulfill({ json: { entries: [] } });
    await community;
    return route.fulfill({
      json: {
        entries: [
          ...filler,
          ...(Object.keys(names) as Id[]).map((id) => ({
            ...CARD,
            id,
            name: names[id],
            previewRevision: `${id}-v`,
          })),
        ],
      },
    });
  });
  await page.route(
    (url) => !!idOf(url),
    (route) => {
      const url = new URL(route.request().url());
      const id = idOf(url)!;
      if (url.searchParams.has("summary"))
        return route.fulfill({
          json: {
            status: "public",
            entry: {
              id,
              name: names[id],
              author: "tz",
              previewRevision: `${id}-v`,
              componentCount: 2,
            },
          },
        });
      if (url.pathname.endsWith("/reviews"))
        return answer(id, "feedback", () =>
          route.fulfill({
            json: {
              revision: `${id}-v`,
              items: [
                said({
                  id: `${id}-c`,
                  entryId: id,
                  revision: `${id}-v`,
                  note: `About ${names[id]}.`,
                }),
              ],
              fixes: [],
            },
          }),
        );
      return answer(id, "netlist", () =>
        route.fulfill({
          json: {
            netlist: { text: `* ${names[id]}\nM1 out in 0 0 nmos\n.end\n` },
          },
        }),
      );
    },
  );
  await page.goto("/review?scope=community&refs=0&id=g-one");

  // The linked drawing comes from its own entry while its list waits.
  await expect(page.getByTestId("review-head")).toContainText("One");
  await expect(
    page.getByText("No reference image.", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByAltText("The drawing under review").first(),
  ).toBeVisible();
  await expect(page.getByTestId("review-scope-amsnet")).toContainText("…");
  await expect(page.getByTestId("review-scope-analoggenie")).toContainText("!");
  await expect(page.getByTestId("review-scope-circuitthink")).toContainText(
    "0",
  );
  const firstDrawing = page.getByAltText("The drawing under review");
  await expect
    .poll(() =>
      firstDrawing.evaluate(
        (image) => (image as HTMLImageElement).naturalWidth,
      ),
    )
    .toBeGreaterThan(0);
  await firstDrawing.hover();
  await page.mouse.wheel(0, -120);
  await expect(page.getByTestId("review-pic-fit")).toBeVisible();
  release();
  const work = (id: Id) =>
    page.locator(`[data-testid=review-work][data-entry=${id}]`);
  await expect(work("g-three")).toBeVisible();
  await expect(
    page.getByText("No reference image.", { exact: true }),
  ).toBeVisible();

  const search = page.getByLabel("Search the drawings to review");
  await search.fill("tz");
  const list = page.locator(".review-works-scroll");
  const scrollTop = () => list.evaluate((element) => element.scrollTop);
  await expect.poll(scrollTop).toBeGreaterThan(0);
  const place = await scrollTop();
  const secondReads = [
    page.waitForRequest((request) => request.url().includes("/g-two?netlist=")),
    page.waitForRequest("**/g-two/reviews"),
  ];
  await work("g-two").click();
  await Promise.all(secondReads);
  await work("g-three").click();
  await expect(page.locator(".review-netlists")).toContainText("* Three");
  await expect(page.locator(".review-feed")).toContainText("About Three.");
  finishSecond();
  await expect.poll(() => secondAnswers.size).toBe(2);
  await expect(page.locator(".review-item")).toHaveAttribute(
    "data-entry",
    "g-three",
  );
  await expect(page.getByTestId("review-head")).toContainText("Three");
  await expect(page.getByTestId("review-head")).toHaveAttribute(
    "title",
    /version g-three/u,
  );
  await expect(
    page.getByAltText("The drawing under review").first(),
  ).toHaveAttribute("src", /\/g-three\/preview\.svg\?v=g-three-v&/u);
  await expect(page.locator(".review-netlists")).toContainText("* Three");
  await expect(page.locator(".review-feed")).toContainText("About Three.");
  await expect(page.locator(".review-feed")).not.toContainText(
    /About (One|Two)\./,
  );

  await work("g-one").click();
  await expect(page.getByTestId("review-head")).toContainText("One");
  await expect(search).toHaveValue("tz");
  await expect(work("g-one")).toHaveAttribute("aria-current", "true");
  await expect.poll(scrollTop).toBe(place);
});

const LOCATION_PREVIEW =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60"><rect width="100" height="60" fill="#fff"/><g data-symbol-id="nmos" data-object-id="M1"><rect x="40" y="20" width="20" height="20"/></g><g data-symbol-id="pmos" data-object-id="M2"><rect x="76" y="29" width="12" height="12"/></g></svg>';
const CANVAS_SPICE = {
  text: "* Canvas\nXM1 out in 0 0 nfet\nXM2 drain2 gate2 vdd vdd pfet\n.end\n",
  instances: [
    { line: 1, instanceId: "M1" },
    { line: 2, instanceId: "M2" },
  ],
};
const FIGURE_REVISION = "f1a273648596b0cd";
const SOURCE_SPICE =
  "* Original\nM7 (drain gate gnd gnd) nmos\nM8 (x y tail vdd) pmos\n.end\n";

async function serveLocations(
  page: Page,
  items: Item[],
  {
    sourceNetlist = SOURCE_SPICE,
    canvas = { json: { netlist: CANVAS_SPICE } },
    figureStatus = 200,
    figureRevision = FIGURE_REVISION,
  }: {
    sourceNetlist?: string;
    canvas?: { status?: number; json: object };
    figureStatus?: number;
    figureRevision?: string;
  } = {},
) {
  const posts = await serveReview(page, items);
  const sourcePath = "/api/gallery/sources/analoggenie/comparisons/" + ENTRY.id;
  await page.route("**/preview.svg*", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: LOCATION_PREVIEW }),
  );
  await page.route("**/api/gallery/review/analoggenie/queue", (route) =>
    route.fulfill({
      json: {
        entries: [
          {
            ...CARD,
            comparison: {
              verdict: "notation",
              category: "",
              detail: "",
              reason: "",
              figureRevision,
            },
          },
        ],
      },
    }),
  );
  await page.route(
    (url) => url.pathname === sourcePath,
    (route) => route.fulfill({ json: { sourceNetlist } }),
  );
  await page.route(
    (url) => url.pathname === sourcePath + "/figure",
    (route) =>
      figureStatus === 200
        ? route.fulfill({ contentType: "image/svg+xml", body: PREVIEW })
        : route.fulfill({ status: figureStatus, json: { error: "not-found" } }),
  );
  await page.route(
    (url) =>
      url.pathname === "/api/gallery/" + ENTRY.id &&
      url.searchParams.has("netlist"),
    (route) => route.fulfill(canvas),
  );
  return posts;
}

test("A zoomed drawing follows offscreen rows while a large comparison retries independently", async ({
  page,
}) => {
  await signIn(page, null);
  await serveLocations(page, [], {
    sourceNetlist:
      "* metadata\n".repeat(1800) + SOURCE_SPICE.replace("M8 ", "M7 "),
  });
  let retrying = false;
  const { promise, resolve } = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname.endsWith("/comparisons/" + ENTRY.id),
    async (route) => {
      if (retrying) return route.fallback();
      await promise;
      await route.fulfill({ status: 503, json: {} });
    },
  );
  await page.goto("/review?scope=analoggenie&refs=0");
  const image = page.getByAltText("The drawing under review");
  const canvas = page.getByRole("region", { name: "Canvas SPICE netlist" });
  const source = page.getByRole("region", { name: "Source SPICE netlist" });
  await expect(source).toContainText("Loading");
  await expect(canvas.getByRole("button", { name: /^XM1 / })).toBeVisible();
  const reads: string[] = [];
  page.on("request", (request) => {
    if (
      request.url().includes("/api/gallery/") &&
      /preview.svg|netlist=|comparisons/.test(request.url())
    )
      reads.push(request.url());
  });
  await image.hover();
  await page.mouse.wheel(0, -1150);
  const fit = page.getByTestId("review-pic-fit");
  await expect(fit).toBeVisible();
  const zoom = await fit.textContent();
  await canvas.getByRole("button", { name: /^XM2 / }).click();
  await expect(page.getByTestId("review-lit")).toBeInViewport();
  resolve();
  const retry = source.getByRole("button", { name: "Retry source netlist" });
  await expect(retry).toBeVisible();
  retrying = true;
  await retry.click();
  const duplicate = source.getByRole("button", { name: /^M7 / });
  await expect(duplicate).toHaveCount(2);
  await duplicate.first().click();
  await expect(page.getByTestId("review-lit")).toHaveCount(0);
  await expect(page.getByTestId("netlist-pairing")).toContainText(
    "No known match",
  );
  await canvas.getByRole("button", { name: /^XM1 / }).click();
  await expect(page.getByTestId("review-lit")).toBeInViewport();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(fit).toHaveText(zoom!);
  await expect(page.getByTestId("review-lit")).toBeInViewport();
  const panel = page.locator(".review-pic").filter({ has: image });
  await panel.getByRole("button", { name: "Pan" }).click();
  const rect = (await panel.boundingBox())!;
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width * 2, rect.y + rect.height / 2, {
    steps: 4,
  });
  await page.mouse.up();
  await expect(page.getByTestId("review-lit")).not.toBeInViewport();
  await canvas.getByRole("button", { name: /^XM1 / }).click();
  await expect(page.getByTestId("review-lit")).toBeInViewport();
  expect(reads).toEqual([expect.stringContaining("/comparisons/" + ENTRY.id)]);
});

test("Read long SPICE at original line numbers, fold, jump, wrap and copy the full export", async ({
  page,
  context,
}) => {
  await signIn(page, null);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const text =
    "\n* Canvas\n.subckt model a b\n" +
    "+ coefficient=0.1\n".repeat(2000) +
    ".ends model\n.subckt main in out\n* gate bias\nXM1 out in 0 0 nfet\nXM2 drain2 gate2 vdd vdd pfet\n.ends main\n.end\n\n";
  await serveLocations(page, [], {
    canvas: {
      json: {
        netlist: {
          text,
          instances: [
            { line: 2006, instanceId: "M1" },
            { line: 2007, instanceId: "M2" },
          ],
        },
      },
    },
  });
  await page.goto("/review?scope=analoggenie&refs=0");
  const panel = page.getByRole("region", { name: "Canvas SPICE netlist" });
  const tool = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  const row = panel.getByRole("button", { name: /^XM1 out/ });
  await expect(panel.getByRole("heading")).toHaveCount(0);
  await panel.hover();
  for (const label of ["Top circuit", "Wrap", "Copy", "Expand SPICE"]) {
    await expect(tool(label)).toHaveAttribute("title", label);
    await expectInsetButton(page.getByTestId("netlist-1"), tool(label));
  }
  await expect(tool("Top circuit")).toBeVisible();
  await tool("Expand SPICE").click();
  await tool("Wrap").click();
  await expect(tool("Wrap")).toHaveAttribute("aria-pressed", "true");
  await tool("Top circuit").click();
  await expect(row).toBeInViewport();
  await expect(panel.getByText("2007", { exact: true })).toBeInViewport();
  await tool("Fold main").click();
  await expect(row).toBeHidden();
  await tool("Copy").click();
  await expect
    .poll(() =>
      page.evaluate(async () =>
        (await navigator.clipboard.readText()).replace(/\r\n/gu, "\n"),
      ),
    )
    .toBe(text);
  await tool("Restore SPICE").click();
  await page.getByAltText("The drawing under review").click();
  await expect(row).toHaveAttribute("aria-pressed", "true");
  await expect(
    panel.getByText("* gate bias", { exact: true }),
  ).toBeInViewport();
  await expect(panel.getByRole("button", { name: /^XM2 / })).toBeInViewport();
  await row.click();
  await expect(page.getByTestId("review-lit")).toBeInViewport();
  await expect(
    page.getByRole("button", { name: "Box", exact: true }),
  ).toHaveCount(0);
});

test("A device name outside feedback limits remains readable without attaching a rejected location", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const name = "M" + "a".repeat(128);
  await serveLocations(page, [], {
    sourceNetlist: SOURCE_SPICE.replace("M7", name),
  });
  await page.goto("/review?scope=analoggenie&refs=0");
  const row = page.getByRole("button", { name: new RegExp("^" + name + " ") });
  await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: /^Comment at/ })).toHaveCount(
    0,
  );
  await expect(
    page.getByText("This device name cannot be attached. Use Box instead."),
  ).toBeVisible();
});

test("Inspecting devices never changes the draft until a reader attaches a location", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const posts = await serveLocations(page, []);
  await page.goto("/review?scope=analoggenie&refs=0");
  const drawing = page.getByAltText("The drawing under review");
  const enlarge = page
    .locator(".review-pic")
    .filter({ has: drawing })
    .getByRole("button", { name: "Enlarge drawing" });
  await enlarge.click();
  const draft = page.locator(".review-pin.is-draft");
  await drawing.click();
  await expect(enlarge).toBeVisible();
  await expect(page.getByRole("button", { name: /^XM1 / })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(draft).toHaveCount(0);
  await page.getByRole("button", { name: "Comment at XM1" }).click();
  await expect(draft).toBeVisible();
  await page.getByRole("button", { name: /^XM2 / }).click();
  await expect(
    page.getByRole("button", { name: "At XM1", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Point at XM2 instead" }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "At XM2", exact: true }).click();
  await expect(draft).toHaveCount(0);
  await page.getByRole("button", { name: /^M7 / }).click();
  await page.getByRole("button", { name: "Comment at M7" }).click();
  await page.getByRole("button", { name: /^XM2 / }).click();
  const original = page.getByRole("button", { name: /^M7 / });
  await expect(original).toHaveAttribute("aria-pressed", "false");
  await expect(original).toHaveCSS("outline-style", "dashed");
  await expect(draft).toHaveCount(0);
  await page.locator(".review-note").fill("Check the original.");
  await page.getByTestId("review-comment").click();
  await expect
    .poll(() => posts[0]?.anchor)
    .toEqual({
      kind: "device",
      side: "original",
      instanceId: "M7",
      name: "M7",
    });
});

test("A reader follows a device issue between the drawing, SPICE rows and the original feedback", async ({
  page,
}) => {
  await signIn(page, null);
  const anchor = {
    kind: "device",
    side: "redraw",
    instanceId: "M1",
    name: "XM1",
  };
  await serveLocations(
    page,
    [
      said({ anchor, note: "Is the gate bias documented?" }),
      said({
        id: "r-2",
        kind: "issue",
        number: 2,
        anchor,
        note: "The gate should connect to IN.",
      }),
      said({
        id: "source-device",
        number: 3,
        note: "Check the dataset's M7.",
        anchor: {
          kind: "device",
          side: "original",
          instanceId: "M7",
          name: "M7",
        },
      }),
    ],
    { sourceNetlist: "* source metadata\n".repeat(40) + SOURCE_SPICE },
  );
  await page.goto("/review?scope=analoggenie&refs=0");

  const drawing = page
    .locator(".review-pic")
    .filter({ has: page.getByAltText("The drawing under review") });
  const nets = page.locator(".review-netlists");
  const canvas = nets.getByRole("button", { name: /^XM1 out/ });
  const source = nets.getByRole("button", { name: /^M7 / });
  const feedback = page.getByRole("complementary", { name: "Feedback" });
  const issue = feedback.getByRole("button", {
    name: /The gate should connect to IN/,
  });
  const comment = feedback.getByRole("button", {
    name: /Is the gate bias documented/,
  });

  await issue.click();
  await expect(drawing.getByTestId("review-lit")).toBeVisible();
  await expect(canvas).toHaveAttribute("aria-pressed", "true");
  await expect(source).toHaveAttribute("aria-pressed", "true");
  await expect(source).toBeInViewport();
  await expect(canvas).toBeInViewport();

  const unmatched = nets.getByRole("button", { name: /^M8 / });
  await unmatched.click();
  await expect(canvas).toHaveAttribute("aria-pressed", "false");
  await expect(drawing.getByTestId("review-lit")).toHaveCount(0);
  const pairing = nets.getByTestId("netlist-pairing");
  await expect(pairing).toContainText("No known match for M8");
  await expect(pairing).toBeInViewport();

  await source.click();
  await expect(canvas).toHaveAttribute("aria-pressed", "true");
  await expect(drawing.getByTestId("review-lit")).toBeVisible();
  await unmatched.click();
  await drawing.getByAltText("The drawing under review").click();
  await expect(canvas).toHaveAttribute("aria-pressed", "true");

  await drawing
    .getByRole("button", { name: "Feedback 1", exact: true })
    .click();
  await expect(comment).toHaveAttribute("aria-pressed", "true");
  await nets.getByRole("button", { name: "Feedback 2", exact: true }).click();
  await expect(issue).toHaveAttribute("aria-pressed", "true");
  const marker = drawing.getByRole("button", {
    name: "Feedback 2",
    exact: true,
  });
  await marker.hover();
  await expect(marker).toHaveCSS("background-color", "rgb(208, 59, 59)");
  await nets.getByRole("button", { name: "Feedback 3", exact: true }).click();
  await expect(
    feedback.getByRole("button", { name: /Check the dataset's M7/ }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(source).toHaveAttribute("aria-pressed", "true");
  await expect(canvas).toHaveAttribute("aria-pressed", "true");
});

test("Review identifies missing evidence and keeps the Canvas drawing and available SPICE usable", async ({
  page,
}) => {
  await signIn(page, null);
  await serveLocations(
    page,
    [
      said({
        note: "Check the first stage on the reference.",
        anchor: {
          kind: "box",
          side: "original",
          x: 0.1,
          y: 0.1,
          w: 0.2,
          h: 0.2,
        },
      }),
    ],
    { sourceNetlist: "", figureStatus: 404 },
  );
  await page.goto("/review?scope=analoggenie&refs=0");
  await expect(
    page.getByText("Reference image unavailable.", { exact: true }),
  ).toBeVisible();
  await expect(page.locator(".review-item")).toHaveClass(/\bsingle\b/u);
  await expect(
    page.getByRole("button", { name: "Feedback 1", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /Check the first stage/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Source SPICE netlist" }),
  ).toContainText(/no netlist/i);
  const canvas = page.getByRole("region", { name: "Canvas SPICE netlist" });
  await canvas.getByRole("button", { name: /^XM1 / }).click();
  await expect(page.getByTestId("review-lit")).toBeVisible();
});

for (const unavailable of [
  {
    status: 503,
    json: { error: "unavailable" },
    description: "could not be loaded",
  },
  {
    json: {
      netlist: { format: "spice", blocked: ["A pin is not connected."] },
    },
    description: "exports no netlist",
  },
]) {
  test(
    "Review keeps source inspection usable when the Canvas SPICE " +
      unavailable.description,
    async ({ page }) => {
      await signIn(page, null);
      await serveLocations(page, [], { canvas: unavailable });
      await page.goto("/review?scope=analoggenie&refs=0");
      await expect(
        page.getByRole("region", { name: "Canvas SPICE netlist" }),
      ).toContainText(unavailable.description);
      const source = page.getByRole("region", { name: "Source SPICE netlist" });
      const row = source.getByRole("button", { name: /^M7 / });
      await row.click();
      await expect(row).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByAltText("The drawing under review")).toBeVisible();
      await expect(page.getByTestId("review-lit")).toHaveCount(0);
    },
  );
}

async function picturePoint(image: Locator, x: number, y: number) {
  await expect
    .poll(() =>
      image.evaluate((element: HTMLImageElement) => element.naturalWidth),
    )
    .toBeGreaterThan(0);
  const rect = (await image.boundingBox())!;
  return { x: rect.x + rect.width * x, y: rect.y + rect.height * y };
}

async function drawReviewBox(page: Page, image: Locator, x: number, y: number) {
  const start = await picturePoint(image, x, y);
  const end = await picturePoint(image, x + 0.2, y + 0.15);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 4 });
  await page.mouse.up();
}

async function expectReviewBox(
  image: Locator,
  marker: Locator,
  x: number,
  y: number,
) {
  await expect(marker).toBeVisible();
  await expect
    .poll(async () => {
      const picture = await image.boundingBox();
      const box = await marker.boundingBox();
      if (!picture || !box) return Infinity;
      return Math.max(
        Math.abs((box.x - picture.x) / picture.width - x),
        Math.abs((box.y - picture.y) / picture.height - y),
        Math.abs(box.width / picture.width - 0.2),
        Math.abs(box.height / picture.height - 0.15),
      );
    })
    .toBeLessThan(0.02);
}

test("Drawing tools pan, fit and box the enlarged original after zoom and resize", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const posts = await serveLocations(page, []);
  await page.goto("/review?scope=analoggenie&refs=0");
  const image = page.getByAltText("Original figure");
  const panel = page.locator(".review-pic").filter({ has: image });
  const tool = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  await expect(tool("Select")).toHaveAttribute("aria-pressed", "true");
  await tool("Pan").press("Space");
  const x = async () => (await image.boundingBox())!.x;
  const before = await x();
  await drawReviewBox(page, image, 0.35, 0.4);
  await expect.poll(x).toBeGreaterThan(before + 10);
  await expect(panel.locator(".is-draft")).toHaveCount(0);
  await tool("Fit").click();
  await expect.poll(x).toBeCloseTo(before, 0);
  const width = (await panel.boundingBox())!.width;
  await tool("Enlarge drawing").press("Enter");
  await expect
    .poll(async () => (await panel.boundingBox())!.width)
    .toBeGreaterThan(width);
  await image.hover();
  await page.mouse.wheel(0, -310);
  await expect(panel.getByTestId("review-pic-fit")).toContainText("%");
  await tool("Box").press("Enter");
  await expect(tool("Box")).toHaveAttribute("aria-pressed", "true");
  await drawReviewBox(page, image, 0.4, 0.4);
  const marker = panel.locator(".review-pin.is-draft");
  await expectReviewBox(image, marker, 0.4, 0.4);
  await expect(tool("Enlarge drawing")).toBeVisible();
  await expect(page.locator(".review-note")).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId("review-sidebar-fold").click();
  await expectReviewBox(image, marker, 0.4, 0.4);
  await page.locator(".review-note").fill("Original at zoom");
  await page.getByTestId("review-comment").click();
  await expect
    .poll(() => posts[0]?.anchor)
    .toMatchObject({
      kind: "box",
      side: "original",
      imageRevision: FIGURE_REVISION,
    });
});

test("Original and Canvas boxes stay on their own pictures after zooming and selecting feedback", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const oldAnchor = {
    kind: "box",
    side: "redraw",
    x: 0.15,
    y: 0.15,
    w: 0.2,
    h: 0.15,
  };
  const posts = await serveLocations(page, [
    said({ note: "This applies to the whole drawing." }),
    said({
      id: "historical-issue",
      number: 2,
      kind: "issue",
      current: false,
      note: "The wire crossed here on the first version.",
      revision: "025bdb4a7e",
      anchor: oldAnchor,
    }),
  ]);
  await page.goto("/review?scope=analoggenie&refs=0");
  const original = page.getByAltText("Original figure");
  const canvas = page.getByAltText("The drawing under review");
  const picture = (image: Locator) =>
    page.locator(".review-pic").filter({ has: image });
  const note = page.locator(".review-note");

  await picture(original)
    .getByRole("button", { name: "Box", exact: true })
    .click();
  await drawReviewBox(page, original, 0.28, 0.2);
  await note.fill("The source wire meets the upper junction.");
  await page.getByTestId("review-comment").click();
  await expect(
    page.getByRole("button", { name: /The source wire meets/ }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(posts[0]?.anchor).toMatchObject({
    kind: "box",
    side: "original",
    imageRevision: FIGURE_REVISION,
  });

  await picture(canvas)
    .getByRole("button", { name: "Box", exact: true })
    .click();
  await drawReviewBox(page, canvas, 0.12, 0.62);
  await note.fill("The lower wiring crosses without a junction.");
  await selectIssue(page);
  const draft = picture(canvas).locator(".review-pin.is-draft");
  const mos = await picturePoint(canvas, 0.82, 0.58);
  await page.mouse.click(mos.x, mos.y);
  await expect(page.getByTestId("review-anchor-move")).toContainText(
    /Point at .* instead/,
  );
  await page
    .locator(".review-netlists")
    .getByRole("button", { name: /^XM2 / })
    .click();
  await expect(page.getByTestId("review-anchor-move")).toHaveText(
    "Point at XM2 instead",
  );
  await expect(note).toHaveValue(
    "The lower wiring crosses without a junction.",
  );
  await expectReviewBox(canvas, draft, 0.12, 0.62);
  await page.getByTestId("review-submit-issue").click();
  await expect(
    page.getByRole("button", { name: /The lower wiring crosses/ }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(posts[1]?.anchor).toMatchObject({ kind: "box", side: "redraw" });

  for (const [image, x, y, number, tone, text] of [
    [original, 0.28, 0.2, 3, "comment", "The source wire meets"],
    [canvas, 0.12, 0.62, 4, "issue", "The lower wiring crosses"],
  ] as const) {
    const panel = picture(image);
    const zoomAt = await picturePoint(image, x + 0.1, y + 0.07);
    await page.mouse.move(zoomAt.x, zoomAt.y);
    await page.mouse.wheel(0, -180);
    await expect(panel.getByTestId("review-pic-fit")).toBeVisible();
    await expectReviewBox(image, panel.locator(".review-pin.is-" + tone), x, y);
    await panel
      .getByRole("button", { name: "Feedback " + number, exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: new RegExp(text) }),
    ).toHaveAttribute("aria-pressed", "true");
    await expectReviewBox(image, panel.locator(".review-pin.is-" + tone), x, y);
  }

  await page
    .getByTestId("review-earlier")
    .getByText(/Version history/)
    .click();
  await expect(
    page.getByRole("heading", { name: /Version 025bdb4/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: /The wire crossed here/ }).click();
  await expect(page.locator(".review-pic .review-pin")).toHaveCount(2);
  await expect(page.locator(".review-pic .review-pin.on")).toHaveCount(0);
  await expect(page.getByTestId("review-lit")).toHaveCount(0);
});

test("A replacement original image keeps earlier and unverified boxes off the new figure", async ({
  page,
}) => {
  await signIn(page, null);
  const box = {
    kind: "box",
    side: "original",
    x: 0.2,
    y: 0.3,
    w: 0.2,
    h: 0.15,
  };
  await serveLocations(
    page,
    [
      said({
        note: "The connection on the earlier figure.",
        anchor: { ...box, imageRevision: FIGURE_REVISION },
      }),
      said({
        id: "legacy-reference",
        number: 2,
        note: "The legacy location.",
        anchor: box,
      }),
      said({
        id: "current-reference",
        number: 3,
        note: "The connection on the current image.",
        anchor: { ...box, imageRevision: "0f9e8d7c6b5a4321" },
      }),
    ],
    { figureRevision: "0f9e8d7c6b5a4321" },
  );
  await page.goto("/review?scope=analoggenie&refs=0");
  await expect(
    page.getByRole("button", { name: /The connection on the earlier figure/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /The legacy location/ }),
  ).toBeVisible();
  const original = page
    .locator(".review-pic")
    .filter({ has: page.getByAltText("Original figure") });
  await expect(
    original.getByRole("button", { name: "Feedback 3", exact: true }),
  ).toBeVisible();
  await expect(
    original.getByRole("button", { name: "Feedback 1", exact: true }),
  ).toHaveCount(0);
  await expect(
    original.getByRole("button", { name: "Feedback 2", exact: true }),
  ).toHaveCount(0);
});

test("Version history includes a fix with no feedback and hides empty history", async ({
  page,
}) => {
  await signIn(page, null);
  await serveReview(page, []);
  let fixes: Item[] = [
    {
      id: "fix",
      fromRevision: "abcdef0123",
      toRevision: VERSION,
      editor: "Pat",
      at: "2026-12-10T00:00:00Z",
      devices: 1,
      wires: 0,
      labels: 0,
    },
  ];
  await page.route("**/api/gallery/*/reviews", (route) =>
    route.fulfill({ json: { revision: VERSION, items: [], fixes } }),
  );
  await page.goto("/review?scope=community");
  const history = page.getByTestId("review-earlier");
  await expect(history.locator("summary")).toHaveText("Version history · 1");
  await history.locator("summary").click();
  await expect(history).toContainText("Version abcdef0");
  await expect(history).toContainText("Fixed by Pat");
  await expect(history).toContainText("4f1c2d9");
  fixes = [];
  await page.reload();
  await expect(
    page.getByText("No feedback on this version yet."),
  ).toBeVisible();
  await expect(history).toHaveCount(0);
});

test("A public reply link follows stable IDs across renumbering, revisions and removal", async ({
  page,
  browser,
}) => {
  await signIn(page, sessionUser());
  const issue = said({
    id: "issue-id",
    kind: "issue",
    note: "Is this gate floating?",
    anchor: { kind: "device", side: "redraw", instanceId: "M1", name: "M1" },
    replies: [
      {
        entryId: ENTRY.id,
        id: "reply-id",
        reviewId: "issue-id",
        targetId: "issue-id",
        note: "See the updated wire.",
        reviewer: "Sam",
        mine: false,
        at: "2026-12-11T01:00:00Z",
        referenceRevision: NEWER,
      },
    ],
  });
  const whole = said({
    id: "whole-id",
    number: 2,
    note: "Check the output swing.",
  });
  await serveReview(page, [issue, whole]);
  await page.context().grantPermissions(["clipboard-write", "clipboard-read"]);
  await page.goto("/review?scope=community&layout=expanded");

  const copyRoot = async (text: string) => {
    const card = page.getByTestId("review-feedback").filter({ hasText: text });
    await card.getByRole("button", { name: "Copy link" }).click();
    await expect(card.getByText("Link copied")).toBeVisible();
    return page.evaluate(() => navigator.clipboard.readText());
  };
  const commentUrl = await copyRoot("Check the output swing.");
  const issueUrl = await copyRoot("Is this gate floating?");
  await page.getByText("Is this gate floating?").click();
  await page
    .getByTestId("review-reply")
    .getByRole("button", { name: "Copy link" })
    .press("Enter");
  await expect(page.getByText("Link copied")).toBeVisible();
  const url = await page.evaluate(() => navigator.clipboard.readText());
  expect(new URL(url).searchParams.get("layout")).toBe("expanded");
  const guest = await browser.newPage({
    viewport: { width: 1280, height: 720 },
  });
  try {
    await guest.addInitScript(() =>
      Object.assign(window, { __icmLocalGalleryReplica: true }),
    );
    await signIn(guest, null);

    const items: Item[] = [{ ...issue, number: 7 }, whole];
    await serveReview(guest, items);
    const focused = guest.locator(".review-fb.on");

    const panel = guest.getByRole("complementary", { name: "Feedback" });
    for (const width of [1280, 1920]) {
      await guest.setViewportSize({ width, height: 720 });
      await guest.goto(commentUrl);
      await expect(focused).toBeFocused();
      await expect(focused).toContainText("Check the output swing.");
      await expect(guest.locator(".review-pin.on")).toHaveCount(0);
      await guest.goto(issueUrl);
      await expect(focused).toBeFocused();
      await expect(focused).toContainText("Is this gate floating?");
      await expect(guest.locator(".review-pin.on")).toHaveCount(1);
      await guest.goto(url);
      const reply = guest.getByTestId("review-reply");
      await expect(reply).toBeFocused();
      await expect(reply).toContainText("Published version 9a8b7c6");
      await expect(
        reply.getByRole("link", { name: /Published version/ }),
      ).toBeInViewport();
      await expect(focused).toContainText("Version 4f1c2d9");
      await expect(guest.locator(".review-pin.on")).toHaveCount(1);
      await expect(guest.getByTestId("review-lit")).toBeVisible();
      await expect(guest.getByTestId("review-compose")).toHaveCount(0);
      await expect(panel).toBeInViewport({ ratio: 0.99 });
      const divider = guest.getByRole("separator", { name: "Feedback width" });
      await divider.press("ArrowLeft");
      await expect(
        reply.getByRole("link", { name: /Published version/ }),
      ).toBeInViewport();
      await divider.press("Enter");
      await expect(
        reply.getByRole("link", { name: /Published version/ }),
      ).toBeInViewport();
    }
    const reply = guest.getByTestId("review-reply");
    Object.assign(items[0]!, { revision: "older-version", current: false });
    await guest.reload();
    await expect(reply).toBeFocused();
    await expect(guest.getByTestId("review-earlier")).toContainText(
      "Version older-v",
    );
    await expect(guest.locator(".review-pin")).toHaveCount(0);
    items.length = 0;
    await guest.reload();
    await expect(guest.getByText("This message is unavailable.")).toBeVisible();
    await expect(guest.getByText("See the updated wire.")).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(guest.getByText("This message is unavailable.")).toBeVisible();
    await expect(guest.locator(".review-pin")).toHaveCount(0);
  } finally {
    await guest.close();
  }
});

for (const width of [1280, 1920]) {
  test(
    "One composer restores an unsent issue after switching drawings and canceling a reply at " +
      width,
    async ({ page }) => {
      await page.setViewportSize({ width, height: 720 });
      await signIn(page, sessionUser());
      const other = { ...CARD, id: "g-other", name: "Other drawing" };
      const posts = await serveReview(
        page,
        [said({ note: "Are the inputs symmetric?" })],
        { communityEntries: () => [CARD, other] },
      );
      await page.goto(
        "/review?scope=community&layout=expanded&id=" +
          CARD.id +
          "&message=r-1",
      );
      const composer = page.getByTestId("review-compose");
      const note = composer.getByRole("textbox");
      const visit = (id: string) =>
        page
          .locator('[data-testid=review-work][data-entry="' + id + '"]')
          .click();
      await visit(CARD.id);
      await expect(page.getByTestId("review-comment")).toBeVisible();
      await page.getByAltText("The drawing under review").click();
      await page.getByRole("button", { name: "Comment at M1" }).click();
      const initialHeight = await note.evaluate((el) => el.clientHeight);
      await note.fill("Long observation. ".repeat(20));
      expect(await note.evaluate((el) => el.clientHeight)).toBeGreaterThan(
        initialHeight,
      );
      await note.fill("M1 needs a bulk tie.");
      await composer
        .getByRole("button", { name: "Issue", exact: true })
        .click();
      await page
        .getByTestId("review-feedback")
        .getByRole("button", { name: "Reply" })
        .click();
      await expect(page.locator(".review-note")).toHaveCount(1);
      await expect(note).toHaveValue("");
      await note.fill("Let me check.");
      await visit(other.id);
      await expect(page).toHaveURL(
        (url) =>
          url.searchParams.get("id") === other.id &&
          url.searchParams.get("layout") === "expanded" &&
          !url.searchParams.has("message"),
      );
      await expect(note).toHaveValue("");
      await visit(CARD.id);
      await expect(note).toHaveValue("Let me check.");
      await expect(
        composer.getByRole("link", { name: "Reader" }),
      ).toHaveAttribute("href", "#review-message-r-1");
      await composer.getByRole("button", { name: "Cancel" }).click();
      await expect(note).toHaveValue("M1 needs a bulk tie.");
      await expect(page.getByTestId("review-anchor")).toContainText("M1");
      await expect(
        composer.getByRole("button", { name: "Submit issue" }),
      ).toBeEnabled();
      await page.reload();
      await expect(note).toHaveValue("M1 needs a bulk tie.");
      await page.getByTestId("review-submit-issue").click();
      await expect
        .poll(() => posts)
        .toEqual([
          expect.objectContaining({
            kind: "issue",
            note: "M1 needs a bulk tie.",
            anchor: expect.objectContaining({ instanceId: "M1" }),
          }),
        ]);
    },
  );
}

test("An unconfirmed pass leaves the same user's unsent comment on its original revision", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  let latest = VERSION;
  const posts = await serveReview(page, [], {
    communityEntries: () => [{ ...CARD, previewRevision: latest }],
    refuse: () => ({ status: 503, json: { error: "action-unconfirmed" } }),
  });
  await page.goto("/review?scope=community");
  const note = page.getByTestId("review-compose").getByRole("textbox");
  await note.fill("Is the mirror intentional?");
  await page.getByTestId("review-pass").click();
  await page.getByTestId("review-pass-confirm").click();
  await expect(page.getByTestId("review-pass-confirm")).toHaveText(
    "Retry pass",
  );
  await signIn(page, sessionUser({ id: "second-user" }));
  await page.reload();
  await expect(note).toHaveValue("");
  await expect(page.getByTestId("review-pass-confirm")).toHaveCount(0);
  latest = NEWER;
  await signIn(page, sessionUser());
  await page.goto("/review?scope=community");
  await expect(page.getByTestId("review-pass-confirm")).toHaveText(
    "Retry pass",
  );
  await expect(note).toHaveValue("Is the mirror intentional?");
  await expect(page.getByTestId("review-anchor-old")).toContainText(
    "Written on version 4f1c2d9",
  );
  expect(posts).toEqual([
    { kind: "pass", revision: VERSION, note: "", anchor: null },
  ]);
});

test("A visitor's message link never reveals a blind record or a marker from another entry", async ({
  page,
}) => {
  await signIn(page, null);
  const anchor = {
    kind: "device",
    side: "redraw",
    instanceId: "M1",
    name: "M1",
  };
  await serveReview(page, [
    said({ public: false, note: "Blind reader text", anchor }),
    said({
      entryId: "different",
      id: "r-2",
      note: "Other drawing text",
      anchor,
    }),
  ]);
  await page.goto("/review?scope=community&id=" + ENTRY.id + "&message=r-1");
  await expect(page.getByText("This message is unavailable.")).toBeVisible();
  await expect(page.getByText("Blind reader text")).toHaveCount(0);
  await expect(page.getByText("Other drawing text")).toHaveCount(0);
  await expect(page.locator(".review-pin")).toHaveCount(0);
});

for (const error of [
  "review-version-unconfirmed",
  "action-unconfirmed",
  "action-propagation-pending",
])
  test(
    "A brief " + error + " confirms the comment once without a manual retry",
    async ({ page }) => {
      await signIn(page, sessionUser());
      const keys: string[] = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/reviews/commit"))
          keys.push(request.headers()["idempotency-key"]!);
      });
      const posts = await serveReview(page, [], {
        refuse: () =>
          keys.length === 1 ? { status: 503, json: { error } } : null,
      });
      await page.goto("/review?scope=community");
      const note = page.getByRole("textbox", { name: "Comment text" });
      await note.fill("test");
      await page.getByTestId("review-comment").click();
      await expect(page.getByTestId("review-feedback")).toHaveText(/test/);
      await expect(note).toHaveValue("");
      expect(keys[0]).toBeTruthy();
      expect(keys).toEqual([keys[0], keys[0]]);
      expect(posts).toEqual([posts[0], posts[0]]);
      await expect(page.getByTestId("review-counts")).toHaveText("1 comment");
    },
  );

test("A failed preparation leaves an editable comment and no pending write", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const posts = await serveReview(page, []);
  await page.route(
    "**/reviews/intent",
    (route) =>
      route.fulfill({ status: 503, json: { error: "action-unconfirmed" } }),
    { times: 1 },
  );
  await page.goto("/review?scope=community");
  const note = page.getByRole("textbox", { name: "Comment text" });
  await note.fill("Check the output.");
  await page.getByTestId("review-comment").click();
  await expect(page.getByRole("alert")).toContainText("Not sent");
  await expect(note).toBeEditable();
  await expect(note).toHaveValue("Check the output.");
  expect(posts).toEqual([]);
  await note.fill("Check the output swing.");
  await note.press("Control+Enter");
  await expect(page.getByTestId("review-feedback")).toContainText(
    "Check the output swing.",
  );
  expect(posts).toHaveLength(1);
});

test("A lost comment receipt recovers the same record without posting twice", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const items: Item[] = [];
  await serveReview(page, items);
  const keys: string[] = [];
  await page.route("**/reviews/commit", (route) => {
    keys.push(route.request().headers()["idempotency-key"]!);
    if (keys.length === 1) {
      items.push(said({ ...route.request().postDataJSON(), mine: true }));
      return route.abort();
    }
    return route.fulfill({ json: { review: items[0] } });
  });
  await page.goto("/review?scope=community");
  const note = page.getByRole("textbox", { name: "Comment text" });
  await note.fill("Check gain");
  await note.press("Control+Enter");
  await expect(page.getByTestId("review-counts")).toHaveText("1 comment");
  await expect(note).toHaveValue("");
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
});

for (const status of [200, 503])
  test(
    "After a dropped " +
      status +
      " response body the confirmed version survives a failed refresh",
    async ({ page }) => {
      await signIn(page, sessionUser());
      await page.addInitScript((status) => {
        const fetch = window.fetch;
        let disconnected = false;
        window.fetch = async (...args) => {
          const response = await fetch(...args);
          if (disconnected || !response.url.endsWith("/reviews/commit"))
            return response;
          disconnected = true;
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError("connection closed"));
              },
            }),
            { status },
          );
        };
      }, status);
      await serveReview(page, []);
      const keys: (string | undefined)[] = [];
      await page.route("**/reviews/commit", (route) => {
        keys.push(route.request().headers()["idempotency-key"]);
        return route.fulfill({
          json: { review: said({ note: "Check bias.", mine: true }) },
        });
      });
      await page.route("**/reviews", (route) =>
        keys.length
          ? route.fulfill({ status: 503, json: { error: "unavailable" } })
          : route.fallback(),
      );
      await page.goto("/review?scope=community");
      const note = page.getByRole("textbox", { name: "Comment text" });
      await note.fill("Check bias.");
      await note.press("Control+Enter");
      await expect(
        page.getByRole("button", { name: "Retry feedback" }),
      ).toBeVisible();
      await expect(page.getByTestId("review-compose-status")).toContainText(
        "Comment posted on version 4f1c2d9",
      );
      await expect(note).toHaveValue("");
      expect(keys[0]).toBeTruthy();
      expect(keys).toEqual([keys[0], keys[0]]);
    },
  );

test("The last SPICE marker stays clickable at maximum Feedback width", async ({
  page,
}) => {
  await page.setViewportSize({ width: 901, height: 560 });
  await signIn(page, null);
  await serveLocations(
    page,
    [
      said({
        note: "Check the final device.",
        anchor: {
          kind: "device",
          side: "redraw",
          instanceId: "M1",
          name: "XM1",
        },
      }),
    ],
    {
      canvas: {
        json: {
          netlist: {
            text: "* device metadata\n".repeat(50) + "XM1 out in 0 0 nfet",
            instances: [{ line: 50, instanceId: "M1" }],
          },
        },
      },
    },
  );
  await page.goto("/review?scope=analoggenie");
  const spice = page.getByTestId("netlist-1");
  await expect(spice).toBeVisible();
  await page.getByRole("separator", { name: "Feedback width" }).press("End");
  await spice.hover();
  await spice.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    el.scrollLeft = el.scrollWidth;
  });
  await spice
    .getByRole("button", { name: "Feedback 1" })
    .click({ timeout: 4000 });
  await expect(
    page.getByRole("button", { name: /Check the final device/ }),
  ).toHaveAttribute("aria-pressed", "true");
});

async function expectInsetButton(box: Locator, button: Locator) {
  const bounds = (await box.boundingBox())!;
  const icon = (await button.boundingBox())!;
  expect(icon.y).toBeGreaterThanOrEqual(bounds.y);
  expect(icon.y + icon.height).toBeLessThanOrEqual(bounds.y + bounds.height);
  expect(icon.x).toBeGreaterThan(bounds.x);
  expect(icon.x + icon.width).toBeLessThanOrEqual(bounds.x + bounds.width);
  expect(await button.innerText()).toBe("");
}

test("Comment and Issue stay inside the editor through a retry", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  const posts = await serveReview(page, [], {
    refuse: () => ({ status: 503, json: { error: "action-unconfirmed" } }),
  });
  await page.goto("/review?scope=community");
  const composer = page.getByTestId("review-compose");
  const note = composer.getByRole("textbox");
  await note.fill("Check gate polarity.");
  const issue = composer.getByRole("button", { name: "Issue", exact: true });
  await expectInsetButton(note, issue);
  await expectInsetButton(
    note,
    composer.getByRole("button", { name: "Comment" }),
  );
  await issue.click();
  await expect(note).toBeFocused();
  await expectInsetButton(
    note,
    composer.getByRole("button", { name: "Submit issue" }),
  );
  expect(posts).toHaveLength(0);
  await note.press("Control+Enter");
  const retry = composer.getByRole("button", { name: "Retry issue" });
  await expect(retry).toBeEnabled();
  await expectInsetButton(note, retry);
  await expect(note).toHaveValue("Check gate polarity.");
});

test("Resizing Feedback trades width with both drawings and SPICE, and remembers it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, sessionUser());
  await page.addInitScript(() =>
    localStorage.setItem("icm.review.feedbackFolded", "1"),
  );
  await openLongComparison(page);
  const dock = page.getByRole("complementary", { name: "Feedback" });
  await expect(dock.getByTestId("review-verdict")).toContainText(
    "Written differently",
  );
  const divider = page.getByRole("separator", { name: "Feedback width" });
  const width = async () => (await dock.boundingBox())!.width;
  const picture = page.getByAltText("The drawing under review");
  await expect(picture).toBeVisible();
  const original = await picture.boundingBox();
  const spice = page.getByTestId("netlist-1");
  const before = await width();
  const spiceWidth = (await spice.boundingBox())!.width;
  const grip = (await divider.boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x - 60, grip.y + 40);
  await page.mouse.up();
  expect(await width()).toBeGreaterThan(before + 50);
  expect((await spice.boundingBox())!.width).toBeLessThan(spiceWidth);
  const dragged = await width();
  await divider.press("ArrowLeft");
  const resized = await width();
  expect(resized).toBeGreaterThan(dragged);
  expect((await picture.boundingBox())!.width).toBeLessThan(original!.width);
  await page.reload();
  await expect.poll(width).toBe(resized);
  await divider.press("Enter");
  await expect.poll(width).toBe(before);
  await expect(dock).toBeVisible();
  expect(await picture.boundingBox()).toEqual(original);
});
