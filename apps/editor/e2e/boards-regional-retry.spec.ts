import { expect, test, type BrowserContext } from "@playwright/test";
import { serializeProject } from "@icm/project-protocol";
import { BOARD_PAGE } from "../../../worker/boards-page";
import { expectStatus } from "./editor-fixtures.js";
import { galleryResistorProject } from "./gallery-fixtures.js";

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

async function serveBoardCircuits(
  context: BrowserContext,
  circuits: readonly { id: string; name: string | null }[],
  withdrawnIds: readonly string[] = [],
): Promise<void> {
  const board = {
    board: { title: "Selection", revision: 1, slots: 10 },
    items: circuits.map(({ id, name }) => ({
      id: `item-${id}`,
      entryId: id,
      addedBy: "Owner",
      addedAt: "2026-01-01T00:00:00Z",
      entry: name
        ? { name, author: "Owner", transistors: 0, previewRevision: "test" }
        : null,
    })),
    events: [],
    viewer: { signedIn: false, canEdit: false },
  };
  await context.route("**/boards", (route) =>
    route.fulfill({ contentType: "text/html", body: BOARD_PAGE }),
  );
  await context.route("**/api/board", (route) =>
    route.fulfill({ json: board }),
  );
  await context.route("**/api/board/preview/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>',
    }),
  );
  for (const circuit of circuits) {
    await context.route(`**/api/gallery/${circuit.id}*`, (route) =>
      circuit.name === null || withdrawnIds.includes(circuit.id)
        ? route.fulfill({ status: 404, json: { error: "not-found" } })
        : route.fulfill({
            json: {
              status: "public",
              entry: { ...circuit, author: "Owner", tags: [] },
              projectText: serializeProject(galleryResistorProject()),
            },
          }),
    );
  }
}

test("opens board circuits in one editor and keeps the first project's undo history", async ({
  context,
  page,
}) => {
  const circuits = [
    { id: "board-first", name: "First board circuit" },
    { id: "board-second", name: "Second board circuit" },
  ] as const;
  await serveBoardCircuits(context, circuits);

  const card = (name: string) =>
    page
      .getByRole("article")
      .filter({ has: page.getByText(name, { exact: true }) });
  await page.goto("/boards");
  const newEditor = context.waitForEvent("page");
  await card(circuits[0]!.name)
    .getByRole("link", { name: /Open in Canvas/ })
    .click();
  const editor = await newEditor;
  await expect(editor).toHaveURL(/\/g\/board-first$/u);
  await expectStatus(editor, `Opened gallery circuit: ${circuits[0]!.name}`);
  await expect(editor.getByRole("tab")).toHaveCount(1);
  const parts = editor.getByTestId("active-instance-count");
  await editor.getByTestId("hit-R1").click();
  await editor.keyboard.press("Delete");
  await expect(parts).toHaveText("1");

  await page.bringToFront();
  await card(circuits[1]!.name).getByTitle("Enlarge").click();
  await page
    .locator(".lightbox")
    .getByRole("link", { name: /Open in Canvas/ })
    .click();
  await expectStatus(editor, `Opened gallery circuit: ${circuits[1]!.name}`);
  expect(context.pages()).toHaveLength(2);
  await expect(editor.getByRole("tab")).toHaveCount(2);
  await expect(parts).toHaveText("2");

  await page.reload();
  await card(circuits[0]!.name)
    .getByRole("link", { name: /Open in Canvas/ })
    .click();
  await expect(parts).toHaveText("1");
  expect(context.pages()).toHaveLength(2);
  await expect(editor.getByRole("tab")).toHaveCount(2);
  await editor.keyboard.press("ControlOrMeta+z");
  await expect(parts).toHaveText("2");
});

test("shows the Gallery missing page and can still open the next public board circuit", async ({
  context,
  page,
}) => {
  const withdrawn = { id: "withdrawn", name: "Recently withdrawn circuit" };
  const available = { id: "available", name: "Public board circuit" };
  const missing = { id: "old-withdrawn", name: null };
  await serveBoardCircuits(
    context,
    [withdrawn, available, missing],
    [withdrawn.id],
  );
  const openCircuit = (label: string) =>
    page
      .getByRole("article")
      .filter({ has: page.getByText(label, { exact: true }) })
      .getByRole("link", { name: /Open in Canvas/ })
      .click();

  await page.goto("/boards");
  const opening = context.waitForEvent("page");
  await openCircuit(withdrawn.name);
  const editor = await opening;
  await expect(editor.getByTestId("gallery-entry-missing")).toBeVisible();
  await expect(editor.getByRole("tab")).toHaveCount(0);

  await page.bringToFront();
  await openCircuit(available.name);
  await expectStatus(editor, `Opened gallery circuit: ${available.name}`);
  await expect(editor.getByRole("tab")).toHaveCount(1);
  expect(context.pages()).toHaveLength(2);

  await page.bringToFront();
  const openingMissing = context.waitForEvent("page");
  await openCircuit(missing.id);
  const missingPage = await openingMissing;
  await expect(missingPage.getByTestId("gallery-entry-missing")).toBeVisible();
  await expect(editor.getByRole("tab")).toHaveCount(1);

  await missingPage.close();
  await editor.goto("/boards");
  await page.bringToFront();
  const reopening = context.waitForEvent("page");
  await openCircuit(available.name);
  const newEditor = await reopening;
  await expectStatus(newEditor, `Opened gallery circuit: ${available.name}`);
  await expect(editor).toHaveURL(/\/boards$/u);
});
