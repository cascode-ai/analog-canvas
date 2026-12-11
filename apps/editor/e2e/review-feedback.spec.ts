// Review's public feedback (#2871): anyone reads it, browsing judges
// nothing, and a comment, an issue and a pass each post once, numbered and
// placed on the version they were written on.

import type { Locator, Page } from "@playwright/test";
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
  likes: 0,
  likedByViewer: false,
  mine: null,
};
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

/**
 * One community drawing and its feedback. Posts land through the regional
 * commit, numbered as the server numbers them; `refuse` answers instead.
 */
async function serveReview(
  page: Page,
  items: Item[],
  refuse?: () => { status: number; json: object } | null,
  otherWorks: (typeof CARD)[] = [],
) {
  const posts: Item[] = [];
  await page.route("**/preview.svg*", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: PREVIEW }),
  );
  await page.route("**/api/gallery/review/*/queue", (route) =>
    route.fulfill({
      json: {
        entries: route.request().url().includes("/community/")
          ? [CARD, ...otherWorks]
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
    "Earlier versions · 1",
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
  // Nothing to write with, and nothing written.
  await expect(page.getByTestId("review-signed-out")).toBeVisible();
  await expect(page.getByTestId("review-compose")).toHaveCount(0);
  await expect(page.getByTestId("review-pass")).toHaveCount(0);
  expect(writes).toEqual([]);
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
  const posts = await serveReview(page, [], undefined, others);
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

  // A double click creates one whole-drawing comment.
  await page.locator(".review-note").fill("Is the tail current set by M1?");
  await page.getByTestId("review-comment").dblclick();
  await expect(counts).toHaveText("1 comment");
  const posted = page.locator(".review-fb.on");
  await expect(posted).toContainText("1Comment");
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
  await expect(page.getByTestId("review-anchor")).toContainText("M1");
  await page.locator(".review-note").fill("M1 has no bulk connection.");
  await page.getByTestId("review-submit-issue").click();
  await expect(posted).toContainText("2IssueM1");
  expect(posts[1]).toMatchObject({
    kind: "issue",
    anchor: { kind: "device", side: "redraw", instanceId: "M1" },
  });
  await expect(page.getByTestId("review-counts")).toHaveText(
    "1 open issue · 1 comment",
  );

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
  const posts = await serveReview(page, [], () => ({
    status: 503,
    json: { error: "regional-unavailable" },
  }));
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
  const posts = await serveReview(page, [], () =>
    stale
      ? { status: 409, json: { error: "stale", previewRevision: NEWER } }
      : null,
  );
  await page.goto("/review?scope=community&refs=0");
  await page.getByAltText("The drawing under review").first().click();
  await page.locator(".review-note").fill("M1 looks floating.");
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
  const posts = await serveReview(page, [], () =>
    afterStale
      ? { status: 503, json: { error: "regional-unavailable" } }
      : { status: 409, json: { error: "stale", previewRevision: NEWER } },
  );
  await page.goto("/review?scope=community&refs=0");
  const note = page.locator(".review-note");
  const drawing = page.getByAltText("The drawing under review");
  await drawing.click();
  await note.fill("Check the output wiring.");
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
  await drawReviewBox(page, drawing, 0.15, 0.2);
  await expectReviewBox(drawing, marker, 0.15, 0.2);
  await expect(page.getByTestId("review-submit-issue")).toBeDisabled();
  await page.getByRole("button", { name: "I checked version 9a8b7c6" }).click();
  afterStale = true;
  await page.getByTestId("review-submit-issue").click();
  await expect(page.getByTestId("review-submit-issue")).toHaveText(
    "Retry issue",
  );
  expect(posts[1]).toMatchObject({
    revision: NEWER,
    anchor: { kind: "box", side: "redraw" },
    note: "Check the output wiring.",
  });

  await page.route("**/api/gallery/review/community/queue", (route) =>
    route.fulfill({ json: { entries: [{ ...CARD, previewRevision: NEWER }] } }),
  );
  await page.reload();
  await expect(drawing).toHaveAttribute("src", new RegExp(NEWER));
  await expectReviewBox(drawing, marker, 0.15, 0.2);
  await expect(note).toHaveValue("Check the output wiring.");
  await expect(page.getByTestId("review-anchor-old")).toContainText(
    "Written on version 4f1c2d9; the drawing is now version 9a8b7c6.",
  );
  await expect(page.getByTestId("review-submit-issue")).toHaveText(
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
    if (attempts.length < 3)
      return route.fulfill({
        status: 503,
        json: { error: "action-unconfirmed" },
      });
    items.push(committed);
    return route.fulfill({ json: { review: committed } });
  });
  await page.goto("/review?scope=community&refs=0");
  await page.getByAltText("The drawing under review").click();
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
  expect(attempts).toHaveLength(3);
  expect(attempts[0]?.key).toBeTruthy();
  expect(attempts[1]?.key).not.toBe(attempts[0]?.key);
  expect(attempts[2]).toEqual(attempts[0]);
  await expect(page.getByTestId("review-counts")).toHaveCount(0);
  await expect(page.getByTestId("review-earlier")).toContainText(
    "Earlier versions · 1",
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
  failReadBack = false;
  await page.reload();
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
  await page.getByTestId("review-submit-issue").click();
  await expect(page.getByTestId("review-compose-status")).toContainText(
    "Issue posted",
  );
  await expect(card.locator(".is-comment")).toHaveText("2");
  await expect(card.getByTitle("Passes of this version")).toBeVisible();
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

test("The page never scrolls at 1280×720, 1440×900 and 1920×1080, and folding a column widens the drawing", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await serveReview(page, [said({ note: "Why is M1 this wide?" })]);
  for (const [width, height] of [
    [1280, 720],
    [1440, 900],
    [1920, 1080],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.goto("/review?scope=community&refs=0");
    await expect(page.getByTestId("review-counts")).toHaveText("1 comment");
    expect(
      await page.evaluate(() => {
        const root = document.scrollingElement!;
        return [
          root.scrollHeight - window.innerHeight,
          root.scrollWidth - window.innerWidth,
        ];
      }),
      `${width}×${height}`,
    ).toEqual([0, 0]);
  }
  const frame = page.locator(".review-cols");
  const width = async () => (await frame.boundingBox())?.width ?? 0;
  const open = await width();
  await page.getByTestId("review-side-fold").click();
  await expect.poll(width).toBeGreaterThan(open);
  const rightFolded = await width();
  await page.getByTestId("review-sidebar-fold").click();
  await expect.poll(width).toBeGreaterThan(rightFolded);
});

test("A linked drawing shows before its list, slow and failed lists say so, and quick clicks end on the last drawing", async ({
  page,
}) => {
  await signIn(page, null);
  const names = { "g-one": "One", "g-two": "Two", "g-three": "Three" };
  type Id = keyof typeof names;
  // The drawings chosen first answer last.
  const late: Record<Id, number> = {
    "g-one": 800,
    "g-two": 1500,
    "g-three": 0,
  };
  const idOf = (url: URL) =>
    /^\/api\/gallery\/(g-one|g-two|g-three)(?:\/reviews)?$/.exec(
      url.pathname,
    )?.[1] as Id | undefined;
  let answering = 0;
  const answer = async (id: Id, reply: () => Promise<void>) => {
    answering++;
    await new Promise((done) => setTimeout(done, late[id]));
    await reply().catch(() => undefined);
    answering--;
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
        entries: (Object.keys(names) as Id[]).map((id) => ({
          ...CARD,
          id,
          name: names[id],
          previewRevision: `${id}-v`,
        })),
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
            entry: {
              name: names[id],
              author: "tz",
              previewRevision: `${id}-v`,
              componentCount: 2,
            },
          },
        });
      if (url.pathname.endsWith("/reviews"))
        return answer(id, () =>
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
      return answer(id, () =>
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
  await page.getByTestId("review-lists-toggle").click();
  await expect(page.getByTestId("review-scope-amsnet")).toContainText("…");
  await expect(page.getByTestId("review-scope-analoggenie")).toContainText("!");
  await page.getByTestId("review-lists-toggle").click();
  release();
  const work = (id: Id) =>
    page.locator(`[data-testid=review-work][data-entry=${id}]`);
  await expect(work("g-three")).toBeVisible();

  // Three quick clicks; the earlier ones' late answers change nothing.
  await work("g-two").click();
  await work("g-one").click();
  await work("g-three").click();
  await expect.poll(() => answering).toBe(0);
  await expect(page.locator(".review-item")).toHaveAttribute(
    "data-entry",
    "g-three",
  );
  await expect(page.getByTestId("review-head")).toContainText("Three");
  await expect(
    page.getByAltText("The drawing under review").first(),
  ).toHaveAttribute("src", /\/g-three\//);
  await expect(page.locator(".review-netlists")).toContainText("* Three");
  await expect(page.locator(".review-feed")).toContainText("About Three.");
  await expect(page.locator(".review-feed")).not.toContainText(
    /About (One|Two)\./,
  );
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

test("Original and Canvas boxes stay on their own pictures after zooming and reopening feedback", async ({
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

  await drawReviewBox(page, canvas, 0.12, 0.62);
  await note.fill("The lower wiring crosses without a junction.");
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
    await page.getByTestId("review-side-fold").click();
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
    .getByText(/Earlier versions/)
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
