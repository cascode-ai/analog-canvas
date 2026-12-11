// Review's public feedback (#2871): anyone reads it, browsing judges
// nothing, and a comment, an issue and a pass each post once, numbered and
// placed on the version they were written on.

import type { Page } from "@playwright/test";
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
) {
  const posts: Item[] = [];
  await page.route("**/preview.svg*", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: PREVIEW }),
  );
  await page.route("**/api/gallery/review/*/queue", (route) =>
    route.fulfill({
      json: {
        entries: route.request().url().includes("/community/") ? [CARD] : [],
      },
    }),
  );
  await page.route(
    (url) =>
      url.pathname === `/api/gallery/${ENTRY.id}` &&
      url.searchParams.has("netlist"),
    (route) =>
      route.fulfill({
        json: { netlist: { text: "* Ring\nM1 out in 0 0 nmos\n.end\n" } },
      }),
  );
  await page.route(`**/api/gallery/${ENTRY.id}/reviews`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { revision: VERSION, items, fixes: [] } })
      : route.fulfill({ status: 405, json: { error: "method-not-allowed" } }),
  );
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
  const posts = await serveReview(page, []);
  await page.goto("/review?scope=community&refs=0");
  await expect(page.locator(".review-feed")).toHaveText(
    "No feedback on this version yet.",
  );
  await expect(page.getByTestId("review-counts")).toHaveCount(0);

  // The keys only browse.
  for (const key of ["ArrowRight", "ArrowLeft", "r", "Enter"])
    await page.keyboard.press(key);
  expect(posts).toEqual([]);

  // One sentence is a comment on the whole drawing.
  await page.locator(".review-note").fill("Is the tail current set by M1?");
  await page.getByTestId("review-comment").click();
  // Posted, it is chosen in the list, numbered; the composer empties.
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
  await expect(page.getByRole("alert")).toContainText(
    "Not sent: the drawing changed.",
  );
  await expect(page.getByTestId("review-anchor-old")).toHaveText(
    "Written on version 4f1c2d9; the drawing is now version 9a8b7c6.",
  );
  await expect(page.locator(".review-note")).toHaveValue("M1 looks floating.");
  await expect(page.getByTestId("review-anchor")).toContainText("M1");
  // Sent again, it goes to the version now shown.
  stale = false;
  await page.getByTestId("review-submit-issue").click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1]).toMatchObject({ kind: "issue", revision: NEWER });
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
