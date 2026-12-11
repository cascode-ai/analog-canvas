// Moderation: rejecting and withdrawing entries, the recycle bin, moderation
// collections and pending visual reviews. A member's own withdrawal is in
// gallery-account.spec.ts; the page holding no maintenance forms is the
// ModerationContent module test.

import type { Locator } from "@playwright/test";
import { expect, test } from "./gallery-test.js";
import {
  ENTRY,
  mockGallery,
  mockGalleryApi,
  mockPreviews,
  mockProviders,
  sessionUser,
  signIn,
} from "./gallery-fixtures.js";

const OWNER = sessionUser({
  id: "owner-1",
  displayName: "Owner",
  email: "owner@example.com",
  isAdmin: true,
});

for (const width of [1280, 390]) {
  test(`an administrator pins and highlights a test card independently at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 850 });
    await signIn(page, OWNER);
    const sample = {
      ...ENTRY,
      name: "4-Bit Fully Differential Flash ADC with Resistive Averaging and StrongARM Comparators",
      netlistable: true,
      ownerUserId: "sample-author",
    };
    const flash = { ...ENTRY, id: "flash", name: "Test Flash ADC" };
    let pinnedAt: string | null = null;
    let highlighted = false;
    const listed = () => [
      flash,
      { ...sample, highlighted, ...(pinnedAt ? { pinnedAt } : {}) },
    ];
    await mockPreviews(page);
    // The list keeps its order; the pinned circuits come on their own.
    await mockGalleryApi(page, { tags: [] }, (url, route) =>
      route.fulfill({
        json: {
          entries: url.searchParams.has("pinned")
            ? listed().filter((entry) => "pinnedAt" in entry)
            : listed(),
          nextCursor: null,
        },
      }),
    );
    await page.route(
      `**/api/gallery/${sample.id}/presentation`,
      async (route) => {
        expect(route.request().method()).toBe("PATCH");
        // One key a request: {"pinned": true} or {"highlighted": false}.
        const change = route.request().postDataJSON() as {
          pinned?: boolean;
          highlighted?: boolean;
        };
        expect(Object.keys(change)).toHaveLength(1);
        if (change.pinned !== undefined)
          pinnedAt = change.pinned ? "2026-12-05T10:00:00.000Z" : null;
        else if (change.highlighted !== undefined)
          highlighted = change.highlighted;
        else throw new Error("Unexpected presentation field");
        await route.fulfill({ json: { id: sample.id, status: "public" } });
      },
    );
    await page.goto("/");
    const tile = page.getByTestId(`gallery-tile-${sample.id}`);
    const bookmark = tile.getByRole("img", { name: "Pinned" });
    const menu = page.getByTestId(`gallery-owner-menu-${sample.id}`);
    const act = async (label: string) => {
      await menu.locator("summary").click();
      await menu.getByRole("button", { name: label, exact: true }).click();
    };
    const firstCard = page.locator(".masonry-item .gallery-tile").first();
    await expect(firstCard).toContainText(flash.name);
    await expect(tile.locator("img")).toBeVisible();
    if (width === 1280) {
      // An open Gallery can outlive the action chunk from its deployment.
      await page.route(
        /\/assets\/gallery-presentation-request-[\w-]+\.js$/u,
        (route) => route.abort(),
        { times: 1 },
      );
      await act("Highlight");
      await expect(
        page.getByText(
          "Gallery presentation could not load. Refresh the page and try again.",
        ),
      ).toBeVisible();
      expect(highlighted).toBe(false);
      await menu.locator("summary").click();
      await expect(
        menu.getByRole("button", { name: "Highlight", exact: true }),
      ).toBeEnabled();
      await page.reload();
      await expect(tile.locator("img")).toBeVisible();
    }
    // Neither mark moves, resizes or repaints anything else: the card, where
    // its drawing sits and its title stay as they were.
    const layout = () =>
      tile.evaluate((card) => {
        const box = card.getBoundingClientRect();
        const image = card.querySelector("img")!.getBoundingClientRect();
        return [
          box.width,
          box.height,
          image.left - box.left,
          image.top - box.top,
          image.width,
          image.height,
        ].map((value) => Math.round(value * 10) / 10);
      });
    const paint = () =>
      tile.evaluate((card) => {
        const title = getComputedStyle(
          card.querySelector(".gallery-tile-name")!,
        );
        return [
          getComputedStyle(card).backgroundColor,
          title.color,
          title.backgroundColor,
        ];
      });
    // The foil edge is drawn by the card's wrap, outside and under the card.
    const foil = () =>
      tile.evaluate((card) => {
        const edge = getComputedStyle(card.parentElement!, "::before");
        return /^(none|normal)$/u.test(edge.content)
          ? "none"
          : edge.backgroundImage;
      });
    const foiled = /^conic-gradient\(/u;
    const initial = await layout();
    const plain = await paint();
    expect(await foil()).toBe("none");
    await act("Highlight");
    // A foil edge around the card, and nothing more.
    await expect.poll(foil).toMatch(foiled);
    await expect(tile).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
    expect(await paint()).toEqual(plain);
    await expect(firstCard).toContainText(flash.name);
    expect(await layout()).toEqual(initial);
    await act("Pin");
    // It leads the wall under a bookmark that says so only on hover, its card
    // a pale-blue mount around the drawing's white paper.
    await expect(firstCard).toContainText(sample.name);
    await expect(bookmark).toBeVisible();
    await expect(bookmark).toHaveAttribute("title", "Pinned");
    await expect(bookmark).toHaveCSS("background-color", "rgb(35, 131, 226)");
    await expect(tile).not.toContainText("Pinned");
    await expect(tile).toHaveCSS("background-color", "rgb(231, 243, 252)");
    const paper = tile.locator(".gallery-tile-preview");
    await expect(paper).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(paper).toHaveCSS(
      "border-top-color",
      "rgba(35, 131, 226, 0.16)",
    );
    expect((await paint()).slice(1)).toEqual(plain.slice(1));
    expect(await layout()).toEqual(initial);
    await page.reload();
    await expect(firstCard).toContainText(sample.name);
    await expect.poll(foil).toMatch(foiled);
    await act("Unhighlight");
    // The mount's own edge, with no pointer over the card.
    await page.mouse.move(0, 0);
    await expect.poll(foil).toBe("none");
    await expect(tile).toHaveCSS(
      "border-top-color",
      "rgba(35, 131, 226, 0.32)",
    );
    await expect(bookmark).toBeVisible();
    expect(await layout()).toEqual(initial);
    await act("Highlight");
    await act("Unpin");
    await expect(firstCard).toContainText(flash.name);
    await expect(bookmark).toHaveCount(0);
    await expect.poll(foil).toMatch(foiled);
    expect(await paint()).toEqual(plain);
    expect(await layout()).toEqual(initial);
    await signIn(page, sessionUser({ id: sample.ownerUserId }));
    await page.reload();
    const authorMenu = page.getByTestId(`gallery-author-menu-${sample.id}`);
    await authorMenu.locator("summary").click();
    await expect(
      authorMenu.getByRole("button", { name: /pin|highlight|verify/i }),
    ).toHaveCount(0);
  });
}

test("an administrator verifies a circuit, activating the default Verified tier and progressive 3-tier expansion (#2914)", async ({
  page,
}) => {
  await signIn(page, OWNER);
  let verified = false;
  const bandgap = {
    ...ENTRY,
    id: "bandgap-v1",
    name: "Brokaw Bandgap Reference",
    netlistable: true,
    ownerUserId: "sample-author",
  };
  const cascode = {
    ...ENTRY,
    id: "cascode-n1",
    name: "Folded Cascode OTA",
    netlistable: true,
    ownerUserId: "sample-author",
  };
  const diagram = {
    ...ENTRY,
    id: "diagram-d1",
    name: "PLL Block Diagram",
    netlistable: false,
    ownerUserId: "sample-author",
  };

  await mockPreviews(page);
  await mockGalleryApi(page, { tags: [] }, (url, route) => {
    const all = [
      { ...bandgap, ...(verified ? { verified: true } : {}) },
      cascode,
      diagram,
    ];
    if (url.searchParams.has("pinned")) {
      return route.fulfill({ json: { entries: [], nextCursor: null } });
    }
    const rawTier = url.searchParams.get("tier") ?? "all";
    const effectiveTier =
      rawTier === "auto" ? (verified ? "verified" : "all") : rawTier;
    const entries =
      effectiveTier === "verified"
        ? all.filter((item) => "verified" in item && item.verified)
        : effectiveTier === "netlist"
          ? all.filter(
              (item) =>
                ("verified" in item && item.verified) || item.netlistable,
            )
          : all;
    return route.fulfill({
      json: {
        entries,
        nextCursor: null,
        total: entries.length,
        effectiveTier,
        filterCounts: {
          attention: 0,
          netlistable: 2,
          withoutNetlist: 1,
          liked: 0,
          verified: verified ? 1 : 0,
          netlistTier: 2,
          allTiers: 3,
          totalVerified: verified ? 1 : 0,
        },
      },
    });
  });

  const patches: unknown[] = [];
  await page.route(
    `**/api/gallery/${bandgap.id}/presentation`,
    async (route) => {
      expect(route.request().method()).toBe("PATCH");
      const change = route.request().postDataJSON() as { verified?: boolean };
      patches.push(change);
      verified = change.verified === true;
      await route.fulfill({
        json: {
          id: bandgap.id,
          status: "public",
          presentation: { verified },
        },
      });
    },
  );

  await page.goto("/");
  // With 0 verified circuits, tier chrome stays hidden and all 3 circuits show.
  await expect(page.getByTestId(`gallery-tile-${bandgap.id}`)).toBeVisible();
  await expect(page.getByTestId(`gallery-tile-${cascode.id}`)).toBeVisible();
  await expect(page.getByTestId(`gallery-tile-${diagram.id}`)).toBeVisible();
  await expect(page.getByTestId("gallery-tier-bar")).toHaveCount(0);

  // Administrator clicks Verify in the tile menu.
  const menu = page.getByTestId(`gallery-owner-menu-${bandgap.id}`);
  await menu.locator("summary").click();
  await menu.getByRole("button", { name: "Verify", exact: true }).click();
  await expect.poll(() => patches.length).toBe(1);
  expect(patches[0]).toEqual({ verified: true });

  // Default tier=auto now resolves to Verified: badge appears on tile & reading card,
  // 3-tier bar shows Verified active, and only the verified circuit is visible.
  const bandgapTile = page.getByTestId(`gallery-tile-${bandgap.id}`);
  await expect(bandgapTile.getByTestId("gallery-verified-badge")).toBeVisible();
  await expect(page.getByTestId("gallery-tier-bar")).toBeVisible();
  await expect(page.getByTestId("gallery-tier-verified")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByTestId(`gallery-tile-${cascode.id}`)).toHaveCount(0);
  await expect(page.getByTestId(`gallery-tile-${diagram.id}`)).toHaveCount(0);

  // Opening the reading card also shows the Verified badge.
  await bandgapTile.click();
  const reading = page.getByTestId(`gallery-reading-${bandgap.id}`);
  await expect(reading.getByTestId("gallery-verified-badge")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(reading).toHaveCount(0);

  // Progressive footer expand to Tier 2 (+ Netlist-ready)
  const expandNext = page.getByTestId("gallery-tier-expand-next");
  await expect(expandNext).toContainText("Show +1 netlist-ready circuit");
  await expandNext.click();
  await expect(page).toHaveURL(/tier=netlist/);
  await expect(page.getByTestId("gallery-tier-netlist")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByTestId(`gallery-tile-${cascode.id}`)).toBeVisible();
  await expect(page.getByTestId(`gallery-tile-${diagram.id}`)).toHaveCount(0);

  // Progressive footer expand to Tier 3 (All circuits)
  await expect(expandNext).toContainText("Show +1 draft or diagram");
  await expandNext.click();
  await expect(page).toHaveURL(/tier=all/);
  await expect(page.getByTestId("gallery-tier-all")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByTestId(`gallery-tile-${diagram.id}`)).toBeVisible();
  await expect(page.getByTestId("gallery-tier-expand")).toHaveCount(0);
});

test("an administrator hides a wrong card reading by name and shows it again", async ({
  page,
}) => {
  await signIn(page, OWNER);
  const readings = [
    { label: "Sample rate", value: "10 MHz" },
    { label: "Resolution", value: "2 nd-order" },
  ];
  let hidden: string[] = [];
  const answered = () => {
    const kept = readings.filter(({ label }) => !hidden.includes(label));
    return {
      ...ENTRY,
      likes: 0,
      card: {
        source: "author",
        metrics: kept.map(({ label, value }) => `${label} ${value}`),
        conditions: [],
      },
      cardReadings: kept,
      ...(hidden.length ? { hiddenReadings: hidden } : {}),
    };
  };
  await mockPreviews(page);
  await mockGalleryApi(page, { tags: [] }, (url, route) =>
    route.fulfill({
      json: {
        entries: url.searchParams.has("pinned") ? [] : [answered()],
        nextCursor: null,
      },
    }),
  );
  const bodies: unknown[] = [];
  await page.route(`**/api/gallery/${ENTRY.id}/presentation`, async (route) => {
    const body = route.request().postDataJSON() as { hiddenReadings: string[] };
    bodies.push(body);
    hidden = body.hiddenReadings;
    await route.fulfill({ json: { id: ENTRY.id, status: "public" } });
  });
  await page.route(
    (url) =>
      url.pathname === `/api/gallery/${ENTRY.id}` &&
      url.searchParams.get("summary") === "1",
    (route) => route.fulfill({ json: { entry: answered() } }),
  );
  await page.goto("/");
  const tile = page.getByTestId(`gallery-tile-${ENTRY.id}`);
  const menu = page.getByTestId(`gallery-owner-menu-${ENTRY.id}`);
  const dialog = page.getByTestId("gallery-readings-dialog");
  await expect(tile).toContainText("Resolution 2 nd-order");
  const before = await tile.boundingBox();
  const openReadings = async () => {
    await menu.locator("summary").click();
    await menu.getByRole("button", { name: "Readings…" }).click();
    await expect(dialog).toBeVisible();
  };

  // The dialog leaves the card for the window; Esc, Cancel or the backdrop
  // close it without a request.
  await openReadings();
  expect(await inWindow(dialog)).toBe(true);
  expect((await dialog.boundingBox())!.width).toBeGreaterThan(before!.width);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await openReadings();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await openReadings();
  await page.mouse.click(4, 4);
  await expect(dialog).toHaveCount(0);
  expect(bodies).toEqual([]);

  await openReadings();
  await dialog
    .getByRole("checkbox", { name: "Resolution 2 nd-order" })
    .uncheck();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  expect(bodies).toEqual([{ hiddenReadings: ["Resolution"] }]);
  await expect(tile).toContainText("Sample rate 10 MHz");
  await expect(tile).not.toContainText("Resolution");
  expect((await tile.boundingBox())?.width).toBe(before?.width);

  // The hidden reading is still listed, unticked, to show again; on a short
  // phone the dialog scrolls to its buttons.
  await page.setViewportSize({ width: 390, height: 360 });
  await openReadings();
  expect(await inWindow(dialog)).toBe(true);
  const resolution = dialog.getByRole("checkbox", { name: "Resolution" });
  await expect(resolution).not.toBeChecked();
  await resolution.check();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  expect(bodies.at(-1)).toEqual({ hiddenReadings: [] });
  await expect(tile).toContainText("Resolution 2 nd-order");

  // From an opened card it stacks over the card, and Esc closes it alone.
  await page.setViewportSize({ width: 1280, height: 800 });
  await tile.click();
  const reading = page.getByTestId(`gallery-reading-${ENTRY.id}`);
  await expect(reading).toBeVisible();
  const readingMenu = reading.getByTestId(`gallery-owner-menu-${ENTRY.id}`);
  await readingMenu.locator("summary").click();
  await readingMenu.getByRole("button", { name: "Readings…" }).click();
  await expect(dialog).toBeVisible();
  expect(await inWindow(dialog)).toBe(true);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(reading).toBeVisible();
  await readingMenu.locator("summary").click();
  await readingMenu.getByRole("button", { name: "Readings…" }).click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(reading).toBeVisible();
  expect(bodies).toHaveLength(2);
});

/** Whether the element lies wholly inside the window and on top there. */
function inWindow(element: Locator): Promise<boolean> {
  return element.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const top = document.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + 8,
    );
    return (
      rect.left >= 0 &&
      rect.top >= 0 &&
      rect.right <= innerWidth &&
      rect.bottom <= innerHeight &&
      node.contains(top)
    );
  });
}

test("a short card's menu receives pointer actions above the following cards", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await signIn(page, OWNER);
  const entries = Array.from({ length: 12 }, (_, i) => ({
    ...ENTRY,
    id: "short-" + i,
    name: "Test " + i,
    previewWidth: 1000,
    previewHeight: 55,
  }));
  let pinnedAt: string | null = null;
  const listed = () =>
    entries.map((entry) =>
      entry.id === "short-2" && pinnedAt ? { ...entry, pinnedAt } : entry,
    );
  await mockGalleryApi(page, { tags: [] }, (url, route) =>
    route.fulfill({
      json: {
        entries: url.searchParams.has("pinned")
          ? listed().filter((entry) => "pinnedAt" in entry)
          : listed(),
        nextCursor: null,
      },
    }),
  );
  await page.route("**/api/gallery/short-2/presentation", (route) => {
    pinnedAt = route.request().postDataJSON().pinned
      ? "2026-12-05T10:00:00.000Z"
      : null;
    return route.fulfill({ json: { id: "short-2", status: "public" } });
  });
  await page.route("**/preview.svg*", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 55"><path d="M0 27h1000" stroke="black"/></svg>',
    }),
  );
  await page.goto("/");
  const menu = page.getByTestId("gallery-owner-menu-short-2");
  const shortTile = page.getByTestId("gallery-tile-short-2");
  await shortTile
    .locator("img")
    .evaluate((img) => (img as HTMLImageElement).decode());
  // The card's height and where its drawing sits in it.
  const layout = () =>
    shortTile.evaluate((card) => {
      const box = card.getBoundingClientRect();
      const image = card.querySelector("img")!.getBoundingClientRect();
      return [box.height, image.left - box.left, image.top - box.top].map(
        (value) => Math.round(value * 10) / 10,
      );
    });
  const original = await layout();
  await menu.locator("summary").click();
  for (const name of ["Pin", "Highlight"])
    await menu
      .getByRole("button", { name, exact: true })
      .click({ trial: true, timeout: 3000 });
  await menu.getByRole("button", { name: "Pin", exact: true }).click();
  // The bookmark hangs over the card's edge; the drawing stays put.
  await expect(shortTile.getByRole("img", { name: "Pinned" })).toBeVisible();
  expect(await layout()).toEqual(original);
});

test("retries an uncertain rejection after reload without sending a second notification command", async ({
  page,
}) => {
  await signIn(page, OWNER);
  await mockGallery(page, [ENTRY]);
  await mockPreviews(page);
  const commands: { key: string | undefined; body: unknown }[] = [];
  await page.route(`**/api/gallery/${ENTRY.id}/reject`, async (route) => {
    commands.push({
      key: route.request().headers()["idempotency-key"],
      body: route.request().postDataJSON(),
    });
    await route.fulfill(
      commands.length === 1
        ? { status: 503, json: { error: "peer-unavailable" } }
        : { json: { id: ENTRY.id, status: "rejected", emailed: true } },
    );
  });
  await page.goto("/");
  const reject = async () => {
    await page.getByTestId(`gallery-owner-reject-${ENTRY.id}`).click();
    await page.getByTestId("gallery-owner-reject-note").fill("Label the ports");
    await page.getByTestId("gallery-owner-reject-confirm").click();
  };
  await reject();
  await expect(page.getByTestId("gallery-owner-notice")).toContainText(
    "Could not reject",
  );
  await page.reload();
  await reject();
  await expect(page.getByTestId(`gallery-tile-${ENTRY.id}`)).toHaveCount(0);
  expect(commands).toHaveLength(2);
  expect(commands[0]?.key).toBeTruthy();
  expect(commands[1]).toEqual(commands[0]);
});

test("the Owner withdraws an entry from its tile menu and rejects another with an author-visible reason", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 500 });
  let sessionRequests = 0;
  await mockProviders(page, { github: true, google: false, email: false });
  await page.route("**/api/auth/me", (route) => {
    sessionRequests += 1;
    return route.fulfill({ json: { user: OWNER } });
  });
  const other = { ...ENTRY, id: "g-other", name: "Other circuit" };
  await mockGallery(page, [ENTRY, other]);
  await mockPreviews(page);
  const calls: string[] = [];
  let rejectReason = "";
  let rejectNotify: boolean | undefined;
  await page.route("**/api/gallery/*/{recycle,reject}", async (route) => {
    const [, , , id, action] = new URL(route.request().url()).pathname.split(
      "/",
    );
    calls.push(`${action} ${id}`);
    if (action === "reject") {
      const body = route.request().postDataJSON() as {
        reason: string;
        notify?: boolean;
      };
      rejectReason = body.reason;
      rejectNotify = body.notify;
      return route.fulfill({
        json: { id, status: "rejected", emailed: body.notify === true },
      });
    }
    await route.fulfill({ json: { id } });
  });

  await page.goto("/");
  const menu = page.getByTestId(`gallery-owner-menu-${ENTRY.id}`);
  await expect(menu).toBeVisible();
  expect(sessionRequests).toBe(1);
  // On a phone the menu stays inside the window.
  await menu.locator("summary").click();
  await expect
    .poll(async () =>
      menu.locator(".gallery-owner-popover").evaluate((popover) => {
        const rect = popover.getBoundingClientRect();
        return (
          rect.left >= 0 &&
          rect.right <= innerWidth &&
          rect.top >= 0 &&
          rect.bottom <= innerHeight
        );
      }),
    )
    .toBe(true);
  await expect(
    page.getByTestId(`gallery-owner-edit-${ENTRY.id}`),
  ).toHaveAttribute("href", `/g/${ENTRY.id}`);
  // Withdrawing is undone from the recycle bin, so it asks nothing more.
  await page.getByTestId(`gallery-owner-withdraw-${ENTRY.id}`).click();
  await expect(page.getByTestId(`gallery-tile-${ENTRY.id}`)).toHaveCount(0);
  await expect(page.getByTestId("gallery-owner-notice")).toContainText(
    "recycle bin",
  );

  // Rejection is a direct card action, beside the management menu.
  await page.setViewportSize({ width: 1280, height: 720 });
  const rejectDialog = page.getByTestId("gallery-owner-reject-dialog");
  await page.getByTestId(`gallery-owner-reject-${other.id}`).click();
  expect(await inWindow(rejectDialog)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(rejectDialog).toHaveCount(0);
  await page.getByTestId(`gallery-owner-reject-${other.id}`).click();
  const confirm = page.getByTestId("gallery-owner-reject-confirm");
  const note = page.getByTestId("gallery-owner-reject-note");
  await expect(confirm).toBeDisabled();
  for (const reason of [
    "too ugly",
    "circuit incorrect",
    "too simple",
    "duplicate",
  ]) {
    await expect(
      page.getByTestId(
        `gallery-owner-reject-option-${reason.replace(/\s/gu, "-")}`,
      ),
    ).toBeVisible();
  }
  // A free-form other reason is independently sufficient.
  await note.fill("Other reason");
  await expect(confirm).toBeEnabled();
  await note.fill("");
  await expect(confirm).toBeDisabled();

  await page.getByTestId("gallery-owner-reject-option-too-ugly").check();
  await page
    .getByTestId("gallery-owner-reject-option-circuit-incorrect")
    .check();
  await expect(confirm).toBeEnabled();
  await note.fill("Label the ports and remove the loose wire.");
  await confirm.click();

  await expect(page.getByTestId(`gallery-tile-${other.id}`)).toHaveCount(0);
  // The author is emailed the reason unless the box is cleared.
  await expect(page.getByTestId("gallery-owner-notice")).toContainText(
    "its author was emailed the reason",
  );
  expect(rejectNotify).toBe(true);
  expect(rejectReason).toBe(
    "too ugly; circuit incorrect — Note: Label the ports and remove the loose wire.",
  );
  expect(calls).toEqual([`recycle ${ENTRY.id}`, `reject ${other.id}`]);
});

test("the Owner restores, recycles or deletes rejected and binned work in one click each", async ({
  page,
}) => {
  await signIn(page, OWNER);
  let rejected = [
    {
      id: "rejected-restore",
      name: "Corrected Amp",
      rejectReason: "Remove the loose wire",
      reviewedAt: "2026-08-22T09:00:00.000Z",
    },
    {
      id: "rejected-delete",
      name: "Spam",
      rejectReason: "Not a circuit",
      reviewedAt: "2026-08-22T08:00:00.000Z",
    },
    {
      id: "rejected-gone",
      name: "More spam",
      rejectReason: "Not a circuit",
      reviewedAt: "2026-08-22T07:00:00.000Z",
    },
  ];
  let recycled = [
    { id: "bin-1", name: "Old Sketch", recycledAt: "2026-08-22T08:00:00.000Z" },
  ];
  const calls: string[] = [];
  await page.route("**/api/auth/users/moderators", (route) =>
    route.fulfill({ json: { moderators: [] } }),
  );
  await page.route("**/api/gallery/rejected", (route) =>
    route.fulfill({ json: { entries: rejected } }),
  );
  await page.route("**/api/gallery/recycled", (route) =>
    route.fulfill({ json: { entries: recycled } }),
  );
  await page.route(
    /\/api\/gallery\/[\w-]+(\/(restore|recycle))?$/u,
    (route) => {
      if (route.request().method() === "GET") return route.fallback();
      const [, , , id, action] = new URL(route.request().url()).pathname.split(
        "/",
      );
      calls.push(`${action ?? route.request().method()} ${id}`);
      rejected = rejected.filter((entry) => entry.id !== id);
      if (action === "recycle")
        recycled = [
          { id: id!, name: "Spam", recycledAt: "2026-08-22T10:00:00.000Z" },
        ];
      else recycled = recycled.filter((entry) => entry.id !== id);
      return route.fulfill({ json: { id, status: action ?? "deleted" } });
    },
  );

  await page.goto("/moderation");
  // The bin restores what was recycled.
  await expect(page.getByTestId("bin-card-bin-1")).toBeVisible();
  await page.getByTestId("bin-restore-bin-1").click();
  await expect(page.getByTestId("bin-empty")).toBeVisible();

  await expect(
    page.getByTestId("rejected-card-rejected-restore"),
  ).toContainText("Remove the loose wire");
  await expect(
    page.getByTestId("rejected-open-rejected-restore"),
  ).toHaveAttribute("href", "/g/rejected-restore");
  await page.getByTestId("rejected-restore-rejected-restore").click();
  await expect(page.getByTestId("rejected-card-rejected-restore")).toHaveCount(
    0,
  );

  // The server deletes only from the bin, so Delete on a rejected circuit
  // moves it there and deletes it, in the one click.
  await page.getByTestId("rejected-delete-rejected-gone").click();
  await expect(page.getByTestId("rejected-card-rejected-gone")).toHaveCount(0);
  await expect(page.getByTestId("bin-card-rejected-gone")).toHaveCount(0);

  await page.getByTestId("rejected-recycle-rejected-delete").click();
  await expect(page.getByTestId("rejected-empty")).toBeVisible();
  await expect(page.getByTestId("bin-card-rejected-delete")).toBeVisible();

  // Deleting from the bin asks nothing more: the click is the decision.
  await page.getByTestId("bin-delete-rejected-delete").click();
  await expect(page.getByTestId("bin-empty")).toBeVisible();
  expect(calls).toEqual([
    "restore bin-1",
    "restore rejected-restore",
    "recycle rejected-gone",
    "DELETE rejected-gone",
    "recycle rejected-delete",
    "DELETE rejected-delete",
  ]);
});

test("moderation uses full-width responsive masonry and keyboard-accessible card actions", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await signIn(page, OWNER);
  const entries = Array.from({ length: 12 }, (_, index) => ({
    ...ENTRY,
    id: `review-${index}`,
    name: `Amplifier ${index}`,
    rejectReason:
      index % 2
        ? "Check the output connection."
        : "Two overlapping transistors near the output. Verify the intended topology before restoring this circuit.",
    previewWidth: 400,
    previewHeight: index % 3 ? 240 : 400,
  }));
  await page.route("**/api/auth/users/moderators", (route) =>
    route.fulfill({ json: { moderators: [] } }),
  );
  await page.route("**/api/gallery/rejected", (route) =>
    route.fulfill({ json: { entries } }),
  );
  await page.route("**/api/gallery/recycled", (route) =>
    route.fulfill({ json: { entries: [] } }),
  );
  await page.route("**/preview.svg*", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 240"><path d="M20 120h80l20 -25 30 50 30 -50 30 50 20 -25h140" stroke="black" fill="none"/></svg>',
    }),
  );
  await page.goto("/moderation");
  const cards = page.locator('[data-testid^="rejected-card-"]');
  await expect(cards).toHaveCount(12);
  const masonry = page.getByLabel("Rejected circuits");
  await expect
    .poll(async () => (await masonry.boundingBox())!.width)
    .toBeGreaterThan(1500);
  const columns = () =>
    cards.evaluateAll(
      (nodes) =>
        new Set(nodes.map((node) => Math.round(node.getBoundingClientRect().x)))
          .size,
    );
  await expect.poll(columns).toBe(5);
  await expect(page.getByText("Edit and replace", { exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByTestId("rejected-open-review-0")).toHaveAttribute(
    "href",
    "/g/review-0",
  );
  // Every action is a button in view, in one row, reached with Tab.
  const actions = ["restore", "recycle", "delete"].map((action) =>
    page.getByTestId(`rejected-${action}-review-0`),
  );
  await actions[0]!.focus();
  for (const next of actions.slice(1)) {
    await page.keyboard.press("Tab");
    await expect(next).toBeFocused();
  }
  const tops = await Promise.all(
    actions.map(async (action) => (await action.boundingBox())!.y),
  );
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(columns).toBe(1);
  const last = await actions[2]!.boundingBox();
  expect(last!.x + last!.width).toBeLessThanOrEqual(390);
  await expect
    .poll(() =>
      page
        .locator(".review-shell")
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    )
    .toBe(true);
});

test("moderation keeps failed actions visible and retries collection loading", async ({
  page,
}) => {
  await signIn(page, OWNER);
  let loadFailed = true;
  let restoreFailed = true;
  let restored = false;
  await page.route("**/api/auth/users/moderators", (route) =>
    route.fulfill({ json: { moderators: [] } }),
  );
  await page.route("**/api/gallery/rejected", (route) =>
    loadFailed
      ? route.fulfill({ status: 503, json: {} })
      : route.fulfill({
          json: { entries: restored ? [] : [{ ...ENTRY, id: "retry-entry" }] },
        }),
  );
  await page.route("**/api/gallery/recycled", (route) =>
    route.fulfill({ json: { entries: [] } }),
  );
  await page.route("**/api/gallery/retry-entry/restore", (route) => {
    if (restoreFailed) return route.fulfill({ status: 503, json: {} });
    restored = true;
    return route.fulfill({ json: { id: "retry-entry", status: "public" } });
  });
  await page.goto("/moderation");
  await expect(page.getByRole("alert")).toContainText(
    "Could not load rejected entries",
  );
  await expect(page.getByTestId("rejected-empty")).toHaveCount(0);
  loadFailed = false;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  const card = page.getByTestId("rejected-card-retry-entry");
  await expect(card).toBeVisible();
  await page.getByTestId("rejected-restore-retry-entry").click();
  await expect(card.getByRole("alert")).toContainText("Please try again");
  restoreFailed = false;
  await page.getByTestId("rejected-restore-retry-entry").click();
  await expect(page.getByTestId("rejected-empty")).toBeVisible();
});

test("admins can appoint and revoke moderators from the moderation panel", async ({
  page,
}) => {
  await signIn(page, OWNER);
  let moderators: {
    email: string;
    displayName: string;
    providers: string[];
  }[] = [];
  await page.route("**/api/gallery/rejected", (route) =>
    route.fulfill({ json: { entries: [] } }),
  );
  await page.route("**/api/gallery/recycled", (route) =>
    route.fulfill({ json: { entries: [] } }),
  );
  await page.route("**/api/auth/users/moderators", (route) =>
    route.fulfill({ json: { moderators } }),
  );
  await page.route("**/api/auth/users/role", (route) => {
    const body = route.request().postDataJSON() as {
      email: string;
      role: "moderator" | "user";
    };
    if (body.email === "missing@example.com") {
      return route.fulfill({ status: 404, json: { error: "no-such-user" } });
    }
    if (body.role === "moderator") {
      moderators = [
        {
          email: body.email,
          displayName: "Tom Cajot",
          providers: ["google"],
        },
      ];
    } else {
      moderators = moderators.filter((row) => row.email !== body.email);
    }
    return route.fulfill({ json: { updated: 1, role: body.role } });
  });

  await page.goto("/moderation");
  await expect(page.getByTestId("moderator-empty")).toBeVisible();

  await page.getByTestId("moderator-email-input").fill("missing@example.com");
  await page.getByTestId("moderator-add").click();
  await expect(page.getByTestId("moderator-error")).toContainText(
    "No account found with that verified email",
  );

  await page.getByTestId("moderator-email-input").fill("tomcajot@gmail.com");
  await page.getByTestId("moderator-add").click();
  await expect(page.getByTestId("moderator-notice")).toContainText(
    "tomcajot@gmail.com is now a moderator.",
  );
  await expect(
    page.getByTestId("moderator-row-tomcajot@gmail.com"),
  ).toContainText("Tom Cajot");

  await page.getByTestId("moderator-revoke-tomcajot@gmail.com").click();
  await expect(page.getByTestId("moderator-notice")).toContainText(
    "Removed moderator access for tomcajot@gmail.com.",
  );
  await expect(page.getByTestId("moderator-empty")).toBeVisible();
});

test("authors can filter pending visual reviews and resolve their own drawing", async ({
  page,
}) => {
  await signIn(page, sessionUser({ id: "maker-1", displayName: "Maker" }));
  let entry = {
    ...ENTRY,
    id: "review-me",
    ownerUserId: "maker-1",
    tags: ["amplifier"],
    curationRevision: 1,
    attention: {
      status: "needs-attention",
      issues: [
        {
          kind: "suspected-disconnection",
          detail: "Output wire has a visible gap near OUT.",
        },
        { kind: "global-vdd", detail: ".global VDD in the netlist" },
      ],
    },
    assessedPreviewRevision: ENTRY.previewRevision,
  };
  await mockPreviews(page);
  const tags = [{ tag: "amplifier", count: 1 }];
  await mockGalleryApi(page, { tags }, async (url, route) => {
    const included =
      url.searchParams.get("attention") !== "1" ||
      entry.attention.status === "needs-attention";
    return route.fulfill({
      json: {
        entries: included ? [entry] : [],
        nextCursor: null,
        total: included ? 1 : 0,
      },
    });
  });
  await page.route(
    (url) => url.pathname === "/api/gallery/review-me/curation",
    (route) => {
      const body = route.request().postDataJSON();
      expect(body.expectedCurationRevision).toBe(1);
      expect(body.expectedPreviewRevision).toBe(ENTRY.previewRevision);
      entry = { ...entry, attention: body.attention, curationRevision: 2 };
      return route.fulfill({ json: { entry } });
    },
  );
  await page.goto("/");
  await expect(page.getByText("Categories", { exact: true })).toHaveCount(0);
  await expect(
    page.getByTestId("gallery-tile-tag-review-me-amplifier"),
  ).toBeVisible();
  // The tile looks as it does to everyone; its review opens from its menu.
  await expect(page.getByTestId("gallery-attention-review-me")).toHaveCount(0);
  await page.getByTestId("gallery-filter-attention").click();
  await expect(page).toHaveURL(/attention=1/);
  const openReview = async () => {
    await page
      .getByTestId("gallery-author-menu-review-me")
      .locator("summary")
      .click();
    await page.getByTestId("gallery-author-review-review-me").click();
  };
  await openReview();
  // Each finding is listed under its reason.
  const review = page.getByTestId("gallery-attention-review-me");
  await expect(review).toContainText("Needs attention");
  await expect(review).toContainText(
    "Wiring break · Output wire has a visible gap",
  );
  await expect(review).toContainText("Global VDD · .global VDD");
  await review.getByRole("button", { name: "Mark resolved" }).click();
  await expect(page.getByTestId("gallery-tile-review-me")).toHaveCount(0);
  await expect(review).toContainText("Reviewed · resolved");
  await page.keyboard.press("Escape");
  await expect(review).toHaveCount(0);
  await page.getByTestId("gallery-filter-attention").click();
  await openReview();
  await expect(review).toContainText("Reviewed · resolved");
});
