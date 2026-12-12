import { expect, test } from "./gallery-test.js";
import {
  ENTRY,
  mockPreviews,
  sessionUser,
  signIn,
} from "./gallery-fixtures.js";

const card = {
  ...ENTRY,
  components: 3,
  reviews: 1,
  issues: 1,
  comments: 0,
  passes: 0,
  tags: [],
  likes: 0,
  likedByViewer: false,
  mine: null,
};

test("Review keeps an unresolved issue visible and reports a failed resolution", async ({
  page,
}) => {
  await signIn(page, sessionUser({ isOwner: true }));
  await mockPreviews(page);
  await page.route("**/api/gallery/review/*/queue", (route) =>
    route.fulfill({
      json: {
        entries: route.request().url().includes("/community/") ? [card] : [],
      },
    }),
  );
  const review = {
    id: "review-one",
    entryId: ENTRY.id,
    revision: ENTRY.previewRevision,
    current: true,
    kind: "issue",
    number: 1,
    public: true,
    reviewer: "Reviewer",
    mine: false,
    flags: ["wiring"],
    note: "Broken connection",
    anchor: null,
    at: "2026-11-14T00:00:00Z",
    resolved: false,
  };
  await page.route(`**/api/gallery/${ENTRY.id}/reviews`, (route) =>
    route.fulfill({
      json: { revision: ENTRY.previewRevision, items: [review], fixes: [] },
    }),
  );
  const keys: string[] = [];
  let refuse = true;
  await page.route(`**/api/gallery/${ENTRY.id}/reviews/review-one`, (route) => {
    keys.push(route.request().headers()["idempotency-key"]!);
    if (keys.length === 2)
      return route.fulfill({
        status: 503,
        json: { error: "action-propagation-pending" },
      });
    if (refuse)
      return route.fulfill({
        status: 503,
        json: { error: "action-unconfirmed" },
      });
    review.resolved = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/review?scope=community&refs=0");
  const resolve = page.getByRole("button", { name: "Resolve", exact: true });
  await resolve.click();
  await expect(page.getByRole("alert")).toContainText("not confirmed");
  await resolve.click();
  await expect(page.getByRole("alert")).toContainText("saved");
  await expect(resolve).toBeVisible();
  refuse = false;
  await resolve.click();
  await expect(resolve).toHaveCount(0);
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0], keys[0]]);
  await expect(page.getByRole("alert")).toHaveCount(0);
  // Resolved, it leaves the open count.
  await expect(page.getByTestId("review-feedback")).toContainText("resolved");
  await expect(page.getByTestId("review-counts")).toHaveCount(0);
});

test("Review retains its intent across a truncated reply and an older entry after reload", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await mockPreviews(page);
  await page.route("**/api/gallery/review/*/queue", (route) =>
    route.fulfill({
      json: {
        entries: route.request().url().includes("/community/")
          ? [{ ...card, reviews: 0, issues: 0 }]
          : [],
      },
    }),
  );
  const key = "cn_55555555-5555-4555-8555-555555555555";
  let prepared = 0;
  await page.route(`**/api/gallery/${ENTRY.id}/reviews/intent`, (route) => {
    prepared++;
    return route.fulfill({
      json: {
        key:
          prepared === 1
            ? key
            : "overseas_77777777-7777-4777-8777-777777777777",
      },
    });
  });
  const keys: (string | undefined)[] = [];
  let legacyMutations = 0;
  await page.route(`**/api/gallery/${ENTRY.id}/reviews`, (route) => {
    if (route.request().method() !== "GET") legacyMutations++;
    return route.fulfill({
      json: { revision: ENTRY.previewRevision, items: [], fixes: [] },
    });
  });
  await page.route(`**/api/gallery/${ENTRY.id}/reviews/commit`, (route) => {
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length === 2)
      return route.fulfill({ status: 404, json: { error: "not-found" } });
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: '{"review":',
    });
  });
  const comment = async () => {
    await page.locator(".review-note").fill("The output has no load.");
    await page.getByTestId("review-comment").click();
  };
  await page.goto("/review?scope=community&refs=0");
  await comment();
  await expect(page.getByTestId("review-compose-status")).toHaveText(
    "Awaiting confirmation. Retry to confirm this feedback.",
  );
  await expect(page.locator(".review-note")).toHaveValue(
    "The output has no load.",
  );
  await expect(page.getByTestId("review-counts")).toHaveCount(0);
  await expect(page.getByTestId("review-feedback")).toHaveCount(0);
  expect(keys).toEqual([key]);
  await page.reload();
  await expect(page.locator(".review-note")).toHaveValue(
    "The output has no load.",
  );
  await page.getByTestId("review-comment").click();
  await expect.poll(() => keys.length).toBe(2);
  expect(keys).toEqual([key, key]);
  await expect(page.getByTestId("review-compose-status")).toHaveText(
    "Awaiting confirmation. Retry to confirm this feedback.",
  );
  await page.getByTestId("review-comment").click();
  await expect.poll(() => keys.length).toBe(3);
  expect(keys).toEqual([key, key, key]);
  expect(prepared).toBe(1);
  expect(legacyMutations).toBe(0);
});
