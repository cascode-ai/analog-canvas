import { expect, test } from "@playwright/test";
import { BOARD_PAGE } from "../../../worker/boards-page";

test("keeps a Board retry after reload but sends a newly chosen circuit as a new command", async ({
  page,
}) => {
  const state = {
    board: {
      id: "SelectionBoard0000000000",
      title: "Selection",
      revision: 1,
      slots: 10,
      createdBy: "Owner",
      createdAt: "2026-01-01T00:00:00Z",
      lockedAt: null,
    },
    items: [],
    events: [],
    viewer: {
      accountId: "owner-1",
      signedIn: true,
      canEdit: true,
      name: "Owner",
    },
  };
  const calls: {
    key: string | undefined;
    body: { changes: { entry: string }[] };
  }[] = [];
  await page.route("**/boards", (route) =>
    route.fulfill({ contentType: "text/html", body: BOARD_PAGE }),
  );
  await page.route("**/api/board", (route) => route.fulfill({ json: state }));
  await page.route("**/api/board/changes", async (route) => {
    calls.push({
      key: route.request().headers()["idempotency-key"],
      body: route.request().postDataJSON(),
    });
    state.board.revision = 2;
    await route.fulfill(
      calls.length < 3
        ? { status: 503, json: { error: "unconfirmed" } }
        : { json: state },
    );
  });
  await page.goto("/boards");
  const add = async (entry: string) => {
    await page.locator("#add-entries").fill(entry);
    await page.locator("#add-go").click();
  };
  await add("first-circuit");
  await expect(page.locator("#status")).toHaveText("unconfirmed");
  await page.reload();
  await add("first-circuit");
  await expect(page.locator("#status")).toHaveText("unconfirmed");
  await add("second-circuit");
  await expect(page.locator("#status")).toContainText("Added");
  expect(calls).toHaveLength(3);
  expect(calls[0]?.key).toBeTruthy();
  expect(calls[1]).toEqual(calls[0]);
  expect(calls[2]?.body.changes).toEqual([
    { kind: "add", entry: "second-circuit", note: "" },
  ]);
  expect(calls[2]?.key).not.toBe(calls[0]?.key);
});

test("filters by ten-transistor groups and keeps Reviewed after reload", async ({
  page,
}) => {
  const state = {
    board: { title: "Selection", revision: 1, slots: 10 },
    items: [9, 10, 19, 20, 110, null].map((transistors, index) => ({
      id: `item-${index}`,
      entryId: `entry-${index}`,
      addedBy: "Owner",
      addedAt: "2026-01-01T00:00:00Z",
      reviewed: false,
      entry: {
        name: `Circuit ${transistors ?? "unknown"}`,
        author: "Owner",
        transistors,
        levels: "single",
        previewRevision: "test",
      },
    })),
    events: [],
    viewer: {
      accountId: "owner-1",
      signedIn: true,
      canEdit: true,
      name: "Owner",
    },
  };
  await page.route("**/boards", (route) =>
    route.fulfill({ contentType: "text/html", body: BOARD_PAGE }),
  );
  await page.route("**/api/board", (route) => route.fulfill({ json: state }));
  await page.route("**/api/board/changes", async (route) => {
    const { changes } = route.request().postDataJSON();
    expect(changes).toEqual([
      { kind: "review", itemId: "item-1", reviewed: !state.items[1]!.reviewed },
    ]);
    state.items[1]!.reviewed = changes[0].reviewed;
    state.board.revision += 1;
    await route.fulfill({ json: state });
  });

  await page.goto("/boards");
  const bands = page.locator("section").filter({
    has: page.getByRole("heading", { name: "Transistors", exact: true }),
  });
  await expect(bands.getByRole("button")).toHaveCount(5);
  await expect(bands.getByRole("button").first()).toHaveAttribute(
    "title",
    "0–9: 1 entry",
  );
  await expect(bands.getByRole("button").nth(3)).toHaveAttribute(
    "title",
    "110–119: 1 entry",
  );
  await bands.getByTitle("10–19: 2 entries").click();
  await expect(page.getByRole("article")).toHaveCount(2);

  const card = page.getByRole("article").filter({
    has: page.getByText("Circuit 10", { exact: true }),
  });
  const reviewed = card.getByRole("button", { name: "Reviewed", exact: true });
  await expect(reviewed).toHaveAttribute("aria-pressed", "false");
  await reviewed.click();
  await expect(reviewed).toHaveAttribute("aria-pressed", "true");
  await expect(reviewed).toBeFocused();

  await page.reload();
  await expect(reviewed).toHaveAttribute("aria-pressed", "true");
  await reviewed.press("Space");
  await expect(reviewed).toHaveAttribute("aria-pressed", "false");

  state.viewer.canEdit = false;
  await page.reload();
  await expect(reviewed).toBeDisabled();
});
