import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

import { chooseComponent, openProjectFile } from "./editor-fixtures.js";
import { sessionUser, signIn } from "./gallery-fixtures.js";

test("opens the quick tour from the Analog Canvas menu, navigates actions and resumes after skipping", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await page.getByRole("button", { name: "Analog Canvas menu" }).click();
  await page.getByRole("link", { name: "Quick tour", exact: true }).click();
  await expect(page).toHaveURL(/\/new$/);
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await button("Play").click();
  await button("Pause").click();
  await page.getByRole("button", { name: /2 Agent/ }).click();
  await expect(
    page.getByRole("heading", { name: "Use your local Agent." }),
  ).toBeVisible();
  await button("Next action").click();
  await expect(page.getByText("Edit the load")).toHaveAttribute(
    "aria-current",
    "true",
  );
  for (const name of [
    "Reference designs",
    "Agent setup",
    "Ask the community",
  ]) {
    await button(name).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
  }
  await button("Skip tour").click();
  await page.getByRole("button", { name: /Resume/ }).click();
  await expect(page.getByText("Edit the load")).toHaveAttribute(
    "aria-current",
    "true",
  );
  await page.getByRole("button", { name: /3 Share/ }).click();
  await button("Finish tour").click();
  await expect(
    page.getByRole("link", { name: /Start designing/ }),
  ).toHaveAttribute("href", "/editor");
});

test("a returning visitor sees one What's new dot a page until reading it", async ({
  page,
}) => {
  // Read before the newest day; a first visit would only note that day.
  await page.addInitScript(() => {
    if (!localStorage.getItem("icm.whatsnew.seen"))
      localStorage.setItem("icm.whatsnew.seen", "2026-01-01");
  });
  const dots = page.locator(".whats-new-dot:visible");
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const whatsNew = page.getByRole("link", {
    name: "What's new, unread",
    exact: true,
  });
  await expect(whatsNew).toHaveAttribute("href", "/changelog");
  await expect(dots).toHaveCount(1);
  await expect(whatsNew.locator(".whats-new-dot")).toBeVisible();
  await page.getByRole("button", { name: "Analog Canvas menu" }).click();
  await expect(
    page
      .getByRole("link", { name: /^What's new, unread, / })
      .locator(".whats-new-dot"),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  await whatsNew.click();
  await expect(page.getByRole("heading", { name: "What's new" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: /Take the quick tour/ }),
  ).toHaveAttribute("href", "/new");
  await expect(dots).toHaveCount(0);
  await page.goto("/");
  await expect(
    page.getByRole("link", { name: "What's new", exact: true }),
  ).toBeVisible();
  await expect(dots).toHaveCount(0);

  // The Editor has no What's new link: the brand carries the dot.
  await page.evaluate(() =>
    localStorage.setItem("icm.whatsnew.seen", "2026-01-01"),
  );
  await page.goto("/editor");
  await expect(
    page.getByRole("button", { name: "Analog Canvas menu, What's new unread" }),
  ).toBeVisible();
  await expect(dots).toHaveCount(1);
});

test("reopens the quick tour Projects and compares the same loads in the table and SVG", async ({
  page,
  context,
}) => {
  await page.goto("/new?chapter=2&paused=1");
  await page.getByRole("button", { name: "View runs" }).click();
  const dialog = page.getByRole("dialog");
  const readings = [
    "41.5925 dB",
    "36.4209 MHz",
    "41.5924 dB",
    "20.2812 MHz",
    "70.1984 dB",
    "30.9188 MHz",
  ];
  for (const reading of readings)
    await expect(dialog.getByRole("cell", { name: reading })).toBeVisible();
  const chart = page.waitForEvent("download");
  await dialog.getByRole("link", { name: /Download AC plot/ }).click();
  const svg = await readFile(await (await chart).path(), "utf8");
  for (const reading of readings.slice(0, 4)) expect(svg).toContain(reading);
  await dialog.getByRole("button", { name: "Get projects" }).click();
  const editor = await context.newPage();
  await editor.goto("/editor");
  for (const name of ["5T OTA · 1 pF", "5T OTA · 2 pF", "Miller OTA · 1 pF"]) {
    const download = page.waitForEvent("download");
    await dialog.getByRole("link", { name: new RegExp(name) }).click();
    const file = await download;
    await openProjectFile(
      editor,
      await readFile(await file.path()),
      file.suggestedFilename(),
    );
    await expect(
      editor
        .getByRole("tab", { selected: true })
        .filter({ hasText: name })
        .first(),
    ).toBeVisible();
  }
});

/** Each element's left, right and top edge in the viewport. */
const edges = (elements: Element[]) =>
  elements.map((element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left, right: box.right, top: box.top };
  });

test("keeps editor chrome typography from suppressing SVG italics", async ({
  page,
}) => {
  await page.goto("/editor");

  await chooseComponent(page, "resistor");
  await page
    .getByTestId("schematic-canvas")
    .click({ position: { x: 320, y: 220 } });

  const italicRun = page
    .getByTestId("schematic-canvas")
    .locator('[data-text-run="span"][style*="font-style:italic"]')
    .first();
  await expect(italicRun).toBeVisible();
  await expect(italicRun).toHaveCSS("font-style", "italic");
  expect(
    await italicRun.evaluate((element) =>
      getComputedStyle(element).getPropertyValue("font-synthesis"),
    ),
  ).not.toBe("none");
});

// The GitHub, change log and credit links are App.test's ("links GitHub and
// the change log directly without a Help surface").
test("keeps panel toggles together at full and half width", async ({
  page,
}) => {
  await page.goto("/editor");
  const toolbar = page.getByTestId("draw-toolbar");
  const panels = toolbar.getByRole("group", { name: "Panels", exact: true });
  await expect(panels).toBeVisible();
  expect(
    await panels
      .getByRole("button")
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute("data-testid")),
      ),
  ).toEqual([
    "shelf-toggle",
    "examples-toggle",
    "library-toggle",
    "hierarchy-toggle",
    "objects-layers-toggle",
    "netlist-panel-toggle",
    "testbench-panel-toggle",
  ]);
  for (const width of [1440, 720]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await panels.getByRole("button").evaluateAll(edges);
    expect(bounds[0]!.left).toBeLessThan(24);
    for (let index = 1; index < bounds.length; index++) {
      expect(bounds[index]!.top).toBe(bounds[0]!.top);
      expect(
        bounds[index]!.left - bounds[index - 1]!.right,
      ).toBeLessThanOrEqual(8);
      expect(bounds[index]!.left).toBeGreaterThanOrEqual(
        bounds[index - 1]!.right,
      );
    }
    expect(bounds.at(-1)!.right).toBeLessThan(width);
    const summary = page.getByTestId("annotation-menu").locator("summary");
    const textBox = await page.getByTestId("draw-tool-text").boundingBox();
    const annotationBox = await summary.boundingBox();
    expect(
      annotationBox!.x - (textBox!.x + textBox!.width),
    ).toBeLessThanOrEqual(4);
    await summary.click();
    const palette = page.getByRole("group", { name: "Annotation tools" });
    await expect(palette).toBeVisible();
    const paletteBox = await palette.boundingBox();
    expect(paletteBox!.x).toBeGreaterThanOrEqual(0);
    expect(paletteBox!.x + paletteBox!.width).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden();
    await summary.click();
    await page.getByTestId("draw-tool-wire").click();
    await expect(palette).toBeHidden();
  }
});

test("compacts the editor header at half width and keeps the account role in its menu", async ({
  page,
}) => {
  await page.route("**/api/auth/providers", (route) =>
    route.fulfill({ json: { github: true, google: false, email: false } }),
  );
  await signIn(
    page,
    sessionUser({
      id: "owner-1",
      displayName: "A Very Long Display Name",
      email: "owner@example.com",
      isAdmin: true,
    }),
  );
  await page.setViewportSize({ width: 720, height: 900 });
  await page.goto("/editor");

  await expect(page.locator(".product-brand strong")).toBeHidden();
  await expect(page.getByTestId("header-gallery-link")).toBeVisible();
  await expect(page.locator('.app-chrome a[href="/arena"]')).toHaveCount(0);

  const brand = page.getByRole("button", { name: "Analog Canvas menu" });

  const repo = page.getByRole("link", {
    name: "GitHub repository",
    exact: true,
  });
  await expect(repo).toHaveAttribute(
    "href",
    "https://github.com/cascode-ai/analog-canvas",
  );
  await expect(repo).toHaveAttribute("target", "_blank");
  await expect(page.getByTestId("editor-report-bug")).toBeVisible();
  await expect(page.getByTestId("editor-report-bug-email")).toHaveAttribute(
    "href",
    /^mailto:/,
  );
  await expect(page.getByTestId("publish-gallery-button")).toHaveText(
    "Share to Gallery",
  );
  await brand.click();
  await expect(
    page.getByRole("link", { name: "Contribute on GitHub", exact: true }),
  ).toHaveAttribute(
    "href",
    "https://github.com/cascode-ai/analog-canvas#contributing",
  );
  await expect(
    page.getByRole("link", { name: "Boards", exact: true }),
  ).toHaveAttribute("href", "/boards");
  await page.keyboard.press("Escape");
  await expect(brand).toBeFocused();
  await expect(page.getByTestId("account-name")).toBeVisible();
  await expect(page.getByTestId("account-owner")).toBeHidden();

  // One width per editor-chrome.css band, with three half screens.
  for (const width of [320, 390, 480, 720, 815, 816, 830, 853, 960, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const leftControls = page.locator(
      ".app-brand > :is(.product-brand, .product-routes, .project-menu, .command-menu)",
    );
    const leftBounds = (await leftControls.evaluateAll(edges)).filter(
      ({ right, left }) => right > left,
    );
    expect(leftBounds.length).toBeGreaterThanOrEqual(4);
    expect(leftBounds[0]!.left).toBeLessThan(24);
    for (let index = 1; index < leftBounds.length; index++) {
      expect(leftBounds[index]!.left).toBeGreaterThanOrEqual(
        leftBounds[index - 1]!.right,
      );
      expect(
        Math.abs(leftBounds[index]!.top - leftBounds[0]!.top),
      ).toBeLessThanOrEqual(8);
    }

    // One row down to 816px, the credit shortening to its Z mark; narrower,
    // the credit hides and the menus sit cleanly above the actions.
    const actions = page.locator(".app-chrome-actions");
    await expect(actions).toBeVisible();
    const chromeMain = await page.locator(".app-chrome-main").boundingBox();
    expect(
      chromeMain?.height ?? Number.POSITIVE_INFINITY,
      `at ${width}px`,
    ).toBeLessThanOrEqual(width <= 560 ? 110 : width <= 815 ? 80 : 48);
    // Report bug keeps its words down to phone widths.
    await expect(
      page.getByTestId("editor-report-bug").locator(".bug-report-label"),
    ).toBeVisible({ visible: width > 480 });
    const actionBounds = await actions
      .locator(
        '[data-testid="open-analog-simulation"], [data-testid="open-agent"], [data-testid="publish-gallery-button"]',
      )
      .evaluateAll(edges);
    expect(actionBounds).toHaveLength(3);
    for (let index = 1; index < actionBounds.length; index++) {
      expect(actionBounds[index]!.left).toBeGreaterThanOrEqual(
        actionBounds[index - 1]!.right,
      );
      expect(
        Math.abs(actionBounds[index]!.top - actionBounds[0]!.top),
      ).toBeLessThanOrEqual(4);
    }
    expect(actionBounds.at(-1)!.right).toBeLessThanOrEqual(width);
    await expect(actions.getByTestId("publish-gallery-button")).toBeVisible();
    await expect(actions.getByTestId("open-agent")).toBeVisible();
    // The presenter credit keeps the middle of the row on wide viewports and
    // hides once the header wraps to two rows so the actions stay uncluttered.
    if (width > 815) {
      await expect(
        page.getByRole("link", { name: "TokenZhang", exact: true }),
      ).toBeVisible();
    } else {
      await expect(
        page.getByRole("link", { name: "TokenZhang", exact: true }),
      ).toBeHidden();
    }
    await expect(
      actions.getByRole("link", { name: "TokenZhang", exact: true }),
    ).toHaveCount(0);
    // The round initial opens the account at every width.
    await expect(actions.getByTestId("account-name")).toBeVisible();
    if (width <= 760) {
      await expect(
        actions.getByTestId("open-agent").locator(".app-action-label"),
      ).toBeHidden();
      await expect(
        actions
          .getByTestId("open-analog-simulation")
          .locator(".app-action-label"),
      ).toBeHidden();
    }
  }

  // Beside the drawing, account navigation keeps this window for workspace
  // return; the account page's Owner role is account.test's.
  const name = page.getByTestId("account-name");
  await expect(name).toHaveAttribute("href", "/account");
  await expect(name).not.toHaveAttribute("target", "_blank");
});

// A failed providers or session request falls back to the account menu.
test("keeps the account affordance when auth providers are unavailable", async ({
  page,
}) => {
  await page.route("**/api/auth/providers", (route) =>
    route.fulfill({ status: 503, json: { error: "unavailable" } }),
  );
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({ status: 503, json: { error: "unavailable" } }),
  );
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/editor");

  const fallback = page.locator(".account-menu-fallback");
  await expect(fallback).toBeVisible();
  await expect(fallback.locator("summary")).toContainText("⋯");
  await fallback.locator("summary").click();
  await expect(fallback.locator(".account-popover")).toContainText("Account");
});
