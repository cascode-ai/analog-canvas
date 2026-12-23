import { dedicationFor } from "../src/open-circuit";
// Accounts: what a signed-out visitor sees, the account page and header chip,
// and My submissions (/mine). Signing in, the account page's tabs and
// deleting an account are the account.test.tsx module contracts.

import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./gallery-test.js";
import { awaitEditorReady, openEditor } from "./editor-fixtures.js";
import {
  ENTRY,
  galleryResistorProject,
  mockGallery,
  mockGalleryApi,
  mockPreviews,
  mockProviders,
  sessionUser,
  signIn,
} from "./gallery-fixtures.js";
import { serializeProject } from "@icm/project-protocol";
import { regionalAccounts } from "./regional-auth-fixture";

const ALL_PROVIDERS = { github: true, google: true, email: true };

async function signInRegionalEmail(
  page: Page,
  email: string,
  emailCode: () => string,
) {
  await page.getByTestId("account-signin").locator("summary").click();
  await page.getByTestId("signin-central").first().click();
  await page.getByLabel("邮箱", { exact: true }).fill(email);
  await page.getByRole("button", { name: "发送验证码" }).click();
  await expect.poll(emailCode).toMatch(/^\d{6}$/);
  await page.getByLabel("验证码", { exact: true }).fill(emailCode());
  await page.getByRole("button", { name: "验证并继续" }).click();
}

test("Gallery presentation loads on demand for an administrator in Settings", async ({
  page,
}) => {
  await signIn(page, sessionUser({ isAdmin: true }));
  const responses: string[] = [];
  await page.route("**/api/gallery/presentation", (route) => {
    responses.push(route.request().method());
    return route.fulfill({
      json: {
        entries: [{ ...ENTRY, highlighted: true }],
        homePinnedIds: [],
      },
    });
  });
  await page.goto("/account");
  await expect(page.getByTestId("account-panel-profile")).toBeVisible();
  expect(responses).toEqual([]);

  await page.getByRole("tab", { name: "Settings" }).click();
  const panel = page.getByRole("region", { name: "Gallery presentation" });
  await expect(panel.getByText(ENTRY.name)).toBeVisible();
  await expect(panel.getByText(ENTRY.author, { exact: true })).toBeVisible();
  await expect(
    panel.getByRole("switch", { name: `Pin ${ENTRY.name}` }),
  ).not.toBeChecked();
  await expect(
    panel.getByRole("switch", { name: `Highlight ${ENTRY.name}` }),
  ).toBeChecked();
});

test("Gallery Settings distinguishes a saved Pin from local replication", async ({
  page,
}) => {
  await signIn(page, sessionUser({ isAdmin: true }));
  const pinnedAt = "2026-12-07T04:00:00.000Z";
  let replicaReady = false;
  let writes = 0;
  await page.route("**/api/gallery/presentation", (route) =>
    route.fulfill({
      json: {
        entries: [{ ...ENTRY, ...(replicaReady && { pinnedAt }) }],
        homePinnedIds: replicaReady ? [ENTRY.id] : [],
      },
    }),
  );
  await page.route(`**/api/gallery/${ENTRY.id}/presentation`, (route) => {
    expect(route.request().headers().prefer).toBe("respond-async");
    writes++;
    return route.fulfill({
      status: 202,
      json: {
        id: ENTRY.id,
        status: "public",
        presentation: { pinnedAt },
        propagation: {
          writer: "overseas",
          epoch: "gallery-epoch",
          sequence: 7,
        },
      },
    });
  });
  await page.route(
    `**/api/gallery/${ENTRY.id}/presentation/sync?**`,
    (route) => {
      expect(
        Object.fromEntries(new URL(route.request().url()).searchParams),
      ).toEqual({
        writer: "overseas",
        epoch: "gallery-epoch",
        sequence: "7",
      });
      return route.fulfill({
        json: replicaReady
          ? { state: "synced", pinnedAt, highlighted: false }
          : { state: "syncing" },
      });
    },
  );
  await page.goto("/account?tab=settings");
  const panel = page.getByRole("region", { name: "Gallery presentation" });
  await panel.getByRole("switch", { name: `Pin ${ENTRY.name}` }).click();
  await expect(panel.getByText("Saved. Syncing to this region…")).toBeVisible();
  await expect(panel.getByText("Synced to this region.")).toHaveCount(0);

  replicaReady = true;
  await expect(panel.getByText("Synced to this region.")).toBeVisible();
  expect(writes).toBe(1);
});

test("a member has no Gallery presentation controls in Settings", async ({
  page,
}) => {
  await signIn(page, sessionUser({ role: "moderator" }));
  await page.goto("/account?tab=settings");
  await expect(
    page.getByRole("heading", { name: "Profile", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Gallery presentation" }),
  ).toHaveCount(0);
});

test("Gallery presentation manages seven pins and shares its controls with the card menu", async ({
  page,
  baseURL,
}) => {
  const email = "gallery-admin@example.test";
  const accounts = await regionalAccounts(baseURL!, email);
  try {
    const origin = accounts.origin;
    await page.goto(origin + "/account?tab=settings");
    await signInRegionalEmail(page, email, accounts.emailCode);
    await expect(page).toHaveURL(origin + "/account?tab=settings");

    const names = Array.from(
      { length: 7 },
      (_, index) => `Stage ADC ${index + 1}`,
    );
    const spare = "Spare Ring Oscillator";
    const ids: Record<string, string> = {};
    const { user } = await (
      await page.request.get(origin + "/api/auth/me")
    ).json();
    for (const [index, name] of [...names, "Highlight only", spare].entries()) {
      const publication = {
        name,
        description: name,
        projectText: serializeProject(
          galleryResistorProject(String(index + 1) + "k"),
        ),
      };
      const created = await page.request.post(
        origin + "/api/gallery/submissions",
        {
          headers: { origin },
          data: {
            ...publication,
            dedication: dedicationFor(publication, user.id, "new"),
          },
        },
      );
      expect(created.status()).toBe(201);
      ids[name] = (await created.json()).id;
      if (name === spare) continue;
      const marked = await page.request.patch(
        `${origin}/api/gallery/${ids[name]}/presentation`,
        {
          headers: { origin },
          data:
            name === "Highlight only"
              ? { highlighted: true }
              : { pinned: true },
        },
      );
      expect(marked.status()).toBe(200);
    }

    await page.reload();
    const panel = page.getByRole("region", { name: "Gallery presentation" });
    const pin = (name: string) =>
      panel.getByRole("switch", { name: `Pin ${name}`, exact: true });
    const highlight = (name: string) =>
      panel.getByRole("switch", { name: `Highlight ${name}`, exact: true });
    const row = (name: string) =>
      panel.getByRole("listitem").filter({
        has: page.getByRole("switch", { name: `Pin ${name}`, exact: true }),
      });
    const search = panel.getByRole("searchbox", {
      name: "Search public circuits",
    });

    await expect(panel.getByRole("listitem")).toHaveCount(8);
    await expect(highlight("Highlight only")).toBeChecked();
    await expect(pin("Highlight only")).not.toBeChecked();
    const pinLabels = await panel
      .getByRole("switch", { name: /^Pin Stage ADC/u })
      .evaluateAll((controls) =>
        controls.map((control) => control.getAttribute("aria-label")),
      );
    expect(pinLabels).toEqual(names.toReversed().map((name) => `Pin ${name}`));
    await expect(panel.getByText(/^Homepage #\d+$/u)).toHaveCount(6);
    await expect(row("Stage ADC 7").getByText("Homepage #1")).toBeVisible();
    await expect(row("Stage ADC 1").getByText(/^Homepage #/u)).toHaveCount(0);
    await pin("Stage ADC 7").click();
    await expect(row("Stage ADC 7")).toHaveCount(0);
    await expect(row("Stage ADC 1").getByText("Homepage #6")).toBeVisible();

    // A different client can write while this Settings tab stays open.
    const presentationUrl = `${origin}/api/gallery/${ids[spare]}/presentation`;
    const markElsewhere = (highlighted: boolean) =>
      page.request.patch(presentationUrl, {
        headers: { origin },
        data: { highlighted },
      });
    expect((await markElsewhere(true)).status()).toBe(200);
    await search.fill(spare);
    await search.press("Enter");
    await expect(highlight(spare)).toBeEnabled();
    await expect(highlight(spare)).toBeChecked();
    expect((await markElsewhere(false)).status()).toBe(200);
    await search.press("Enter");
    await expect(highlight(spare)).toBeEnabled();
    await expect(pin(spare)).not.toBeChecked();
    await expect(highlight(spare)).not.toBeChecked();
    await page.route(
      `**/api/gallery/${ids[spare]}/presentation`,
      (route) =>
        route.fulfill({ status: 503, json: { error: "test-unavailable" } }),
      { times: 1 },
    );
    await pin(spare).click();
    await expect(panel.getByRole("alert")).toContainText("Could not update");
    await expect(pin(spare)).not.toBeChecked();

    // The first pin commits, but its reply reaches the browser after newer clicks.
    const reply = Promise.withResolvers<void>();
    await page.route(
      presentationUrl,
      async (route) => {
        const response = await route.fetch();
        await reply.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const unpinned = page.waitForResponse(
      (response) =>
        response.url() === presentationUrl &&
        response.request().postDataJSON()?.pinned === false &&
        response.ok(),
    );
    try {
      await pin(spare).click();
      await expect(pin(spare)).toBeChecked();
      await highlight(spare).click();
      await expect(highlight(spare)).toBeChecked();
      await pin(spare).click();
      await expect(pin(spare)).not.toBeChecked();
    } finally {
      reply.resolve();
    }
    await unpinned;
    await expect(pin(spare)).not.toBeChecked();
    await expect(highlight(spare)).toBeChecked();

    // Lose the reply after the real store commits. The control retries the
    // same command, so the pin keeps its original timestamp.
    const pinCommandKeys: (string | undefined)[] = [];
    let savedPin: string | undefined;
    await page.route(presentationUrl, async (route) => {
      pinCommandKeys.push(route.request().headers()["idempotency-key"]);
      const response = await route.fetch();
      if (pinCommandKeys.length === 1) {
        savedPin = (await response.json()).presentation.pinnedAt;
        await route.abort("connectionreset");
      } else await route.fulfill({ response });
    });
    const pinned = page.waitForResponse(
      (response) =>
        response.url() === presentationUrl &&
        response.request().postDataJSON()?.pinned === true &&
        response.ok(),
    );
    await pin(spare).click();
    const confirmedPin = await pinned;
    expect(pinCommandKeys).toEqual([expect.any(String), pinCommandKeys[0]]);
    const summary = await confirmedPin.json();
    expect(summary.presentation.pinnedAt).toBe(savedPin);
    await page.unroute(presentationUrl);

    await page.reload();
    await expect(pin(spare)).toBeChecked();
    await expect(highlight(spare)).toBeChecked();
    await page.goto(`${origin}/?q=${encodeURIComponent(spare)}`);
    const tile = page.getByTestId(`gallery-tile-${ids[spare]}`);
    await expect(
      tile.getByRole("img", { name: "Pinned", exact: true }),
    ).toBeVisible();
    await expect(tile).toHaveAttribute("data-highlighted", "true");
    const menu = page.getByTestId(`gallery-owner-menu-${ids[spare]}`);

    // An older success from the card may reach the browser after Settings
    // has committed and announced the opposite choice.
    const oldReply = Promise.withResolvers<void>();
    const oldCommit = Promise.withResolvers<void>();
    await page.route(
      presentationUrl,
      async (route) => {
        const response = await route.fetch();
        oldCommit.resolve();
        await oldReply.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const other = await page.context().newPage();
    const nextCardRead = () =>
      page.waitForResponse(`${origin}/api/gallery/${ids[spare]}?summary=1`);
    try {
      await menu.locator("summary").click();
      await menu
        .getByRole("button", { name: "Unhighlight", exact: true })
        .click();
      await oldCommit.promise;
      await other.goto(origin + "/account?tab=settings");
      const otherHighlight = other.getByRole("switch", {
        name: `Highlight ${spare}`,
        exact: true,
      });
      await expect(otherHighlight).toBeEnabled();
      await expect(otherHighlight).not.toBeChecked();
      const current = nextCardRead();
      await otherHighlight.click();
      await current;
      const reconciled = nextCardRead();
      oldReply.resolve();
      await reconciled;
      await expect(tile).toHaveAttribute("data-highlighted", "true");
    } finally {
      oldReply.resolve();
      await other.close();
    }

    await menu.locator("summary").click();
    await menu
      .getByRole("button", { name: "Unhighlight", exact: true })
      .click();
    await expect(tile).not.toHaveAttribute("data-highlighted", "true");
    await expect(
      tile.getByRole("img", { name: "Pinned", exact: true }),
    ).toBeVisible();
    await menu.locator("summary").click();
    const unpinReply = Promise.withResolvers<void>();
    await page.route(
      (url) =>
        url.origin === origin &&
        url.pathname === "/api/gallery" &&
        url.searchParams.get("pinned") === "1",
      (route) =>
        route.fulfill({
          json: { entries: [], nextCursor: null, partialPins: true },
        }),
      { times: 1 },
    );
    await page.route(
      presentationUrl,
      async (route) => {
        const response = await route.fetch();
        await unpinReply.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const cardUnpinned = page.waitForResponse(
      (response) =>
        response.url() === presentationUrl &&
        response.request().postDataJSON()?.pinned === false &&
        response.ok(),
    );
    try {
      await menu.getByRole("button", { name: "Unpin", exact: true }).click();
      await expect(
        tile.getByRole("img", { name: "Pinned", exact: true }),
      ).toHaveCount(0);
      await menu.locator("summary").click();
      await expect(
        menu.getByRole("button", { name: "Pin", exact: true }),
      ).toBeEnabled();
    } finally {
      unpinReply.resolve();
    }
    await cardUnpinned;
    const headNotice = page.getByTestId("gallery-owner-notice");
    await expect(headNotice).toContainText(
      "Could not refresh Gallery presentation.",
    );
    await headNotice.getByRole("button", { name: "Retry" }).click();
    await expect(headNotice).toHaveCount(0);
    await expect(
      tile.getByRole("img", { name: "Pinned", exact: true }),
    ).toHaveCount(0);

    await page.goto(origin + "/account?tab=settings");
    await expect(panel.getByText("Highlight only")).toBeVisible();
    await expect(row(spare)).toHaveCount(0);
    await search.fill(spare);
    await search.press("Enter");
    await expect(pin(spare)).toBeEnabled();
    await expect(pin(spare)).not.toBeChecked();
    await expect(highlight(spare)).not.toBeChecked();

    // This search has already read the public circuit when it is withdrawn.
    const sampled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
      (url) =>
        url.pathname === "/api/gallery" && url.searchParams.get("q") === spare,
      async (route) => {
        const response = await route.fetch();
        sampled.resolve();
        await release.promise;
        await route.fulfill({ response }).catch(() => {});
      },
      { times: 1 },
    );
    try {
      await search.press("Enter");
      await sampled.promise;
      const withdrawn = await page.request.post(
        `${origin}/api/gallery/${ids[spare]}/recycle`,
        { headers: { origin } },
      );
      expect(withdrawn.status()).toBe(200);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(
        panel.getByText("No public circuits match this search."),
      ).toBeVisible();
    } finally {
      release.resolve();
    }
    await expect(
      panel.getByText("No public circuits match this search."),
    ).toBeVisible();
  } finally {
    await accounts.close();
  }
});

test("regional sign-in offers email and changes accounts through sign-out without silently reusing one", async ({
  page,
  baseURL,
}) => {
  const accounts = await regionalAccounts(baseURL!);
  const enterCode = async (email: string, returnPath = "/account") => {
    await page.getByLabel("邮箱", { exact: true }).fill(email);
    await page.getByRole("button", { name: "发送验证码" }).click();
    await expect(page.getByRole("status")).toHaveText("验证码已发送。");
    await page.getByLabel("验证码", { exact: true }).fill(accounts.emailCode());
    await page.getByRole("button", { name: "验证并继续" }).click();
    await expect(page).toHaveURL(accounts.origin + returnPath);
  };
  try {
    await page.goto(accounts.origin + "/account");
    await page.getByTestId("account-signin").locator("summary").click();
    await page.getByTestId("signin-email").click();
    await enterCode("first-choice@example.test");
    await expect(page.getByTestId("account-name")).toHaveText("first-choice");
    // The compatibility chooser remains reachable without a header shortcut.
    await page.goto(
      accounts.origin +
        "/api/auth/regional/start?select=true&return=%2Faccount",
    );
    await expect(
      page.getByRole("link", { name: "Continue with current account" }),
    ).toBeVisible();
    await page.goto(accounts.origin + "/account");
    await expect(page.getByTestId("account-name")).toHaveText("first-choice");
    await page.getByTestId("account-tab-settings").click();
    await page.getByTestId("account-signout").click();
    await expect(page).toHaveURL(accounts.origin + "/");
    await page.getByTestId("account-signin").locator("summary").click();
    await page.getByTestId("signin-email").click();
    await enterCode("second-choice@example.test", "/");
    await expect(page.getByTestId("account-name")).toHaveText("second-choice");
    await page.getByTestId("account-name").click();
    await page.getByTestId("account-tab-settings").click();
    await page.getByTestId("account-signout").click();
    await page.getByTestId("account-signin").locator("summary").click();
    await page.getByTestId("signin-email").click();
    await expect(page.getByLabel("邮箱", { exact: true })).toBeVisible();
    await expect(page).not.toHaveURL(accounts.origin + "/account");
  } finally {
    await accounts.close();
  }
});

test("an existing account survives failed provider discovery and keeps deletion disabled", async ({
  page,
}) => {
  await mockGallery(page, []);
  await signIn(page, sessionUser({ displayName: "Existing member" }));
  await page.route("**/api/auth/providers", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<html>Sign-in settings unavailable</html>",
    }),
  );
  await page.route("**/api/gallery/mine**", (route) =>
    route.fulfill({ json: { entries: [] } }),
  );
  await page.route("**/api/projects", (route) =>
    route.fulfill({ json: { projects: [] } }),
  );
  let deletions = 0;
  await page.route("**/api/auth/account/delete", (route) => {
    deletions++;
    return route.fulfill({ status: 500 });
  });
  await page.goto("/account?tab=projects");
  await expect(page.getByTestId("account-tab-projects")).toBeVisible();
  await expect(page.getByTestId("account-name")).toHaveText("Existing member");
  await expect(page.getByTestId("account-signed-out")).toHaveCount(0);
  await page.getByTestId("account-tab-settings").click();
  await expect(page.getByTestId("account-delete")).toBeDisabled();
  await expect(
    page.getByText(
      "Account deletion is temporarily unavailable. Reload to try again.",
    ),
  ).toBeVisible();
  await expect(page.getByTestId("account-delete-dialog")).toHaveCount(0);
  expect(deletions).toBe(0);
});

test("regional AI switching preserves the administrator's source session and returns through the real account UI", async ({
  page,
  baseURL,
}) => {
  const email = "regional-admin@example.test";
  const accounts = await regionalAccounts(baseURL!, email);
  try {
    await page.goto(accounts.origin + "/account");
    await signInRegionalEmail(page, email, accounts.emailCode);
    await expect(page).toHaveURL(accounts.origin + "/account");
    await page.getByTestId("account-tab-ai").click();
    const sourceCookies = (await page.context().cookies()).filter(
      (cookie) => cookie.name === "icm_session",
    );
    expect(sourceCookies).toHaveLength(1);
    await page.getByTestId("ai-account-switch-ai-designer-1").click();
    await expect(page.getByTestId("account-switch-back")).toContainText(
      "regional-admin",
    );
    await expect(page.getByTestId("account-tab-ai")).toHaveCount(0);
    await page.getByTestId("account-switch-back").click();
    await expect(page.getByTestId("account-menu-name")).toHaveText(
      "regional-admin",
    );
    await expect(page.getByTestId("account-switch-back")).toHaveCount(0);
    expect(
      (await page.context().cookies()).filter(
        (cookie) => cookie.name === "icm_session",
      ),
    ).toEqual(sourceCookies);
    await expect(page.getByTestId("account-tab-ai")).toBeVisible();
    await page.getByTestId("account-tab-settings").click();
    await expect(page.getByTestId("account-delete")).toBeDisabled();
    await expect(
      page.getByText("Account deletion is unavailable in the domestic trial."),
    ).toBeVisible();
  } finally {
    await accounts.close();
  }
});

test("central sign-in returns to the editor with its unsaved circuit and real regional identity", async ({
  page,
  baseURL,
}) => {
  const accounts = await regionalAccounts(baseURL!);
  try {
    await openEditor(page, accounts.origin + "/editor");
    await page.getByTestId("tab-project-file").setInputFiles({
      name: "draft.icproj.json",
      mimeType: "application/json",
      buffer: Buffer.from(
        serializeProject({
          ...galleryResistorProject("13k"),
          id: "regional-draft",
          name: "Regional draft",
        }),
      ),
    });
    const draft = page.getByRole("tab", { name: /Regional draft/ });
    await expect(draft).toHaveAttribute("aria-selected", "true");
    await draft.dblclick();
    await page
      .getByRole("textbox", { name: "Project name", exact: true })
      .fill("Unsaved regional circuit");
    await page
      .getByRole("textbox", { name: "Project name", exact: true })
      .press("Enter");
    await expect(
      page.getByLabel("Unsaved", { exact: true }).first(),
    ).toBeVisible();
    page.on("dialog", (dialog) => void dialog.accept());
    await page.getByTestId("account-signin").locator("summary").click();
    await page.getByTestId("signin-central").click();
    await page
      .getByLabel("邮箱", { exact: true })
      .fill("regional-browser@example.test");
    await page.getByRole("button", { name: "发送验证码" }).click();
    await expect.poll(accounts.emailCode).toMatch(/^\d{6}$/);
    await page.getByLabel("验证码", { exact: true }).fill(accounts.emailCode());
    await page.getByRole("button", { name: "验证并继续" }).click();
    await expect(page).toHaveURL(accounts.origin + "/editor");
    await awaitEditorReady(page);
    await expect(page.getByTestId("account-name")).toContainText(
      "regional-browser",
    );
    await expect(
      page.getByRole("tab", { name: /Unsaved regional circuit/ }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("hit-R2")).toBeVisible();
    await page.getByTestId("account-name").click();
    await page.getByTestId("account-tab-settings").click();
    await page.getByTestId("account-rename").click();
    await page
      .getByLabel("Display name", { exact: true })
      .fill("Domestic browser");
    await page
      .getByTestId("account-panel-settings")
      .getByRole("button", { name: "Save", exact: true })
      .click();
    await expect(page.getByTestId("account-menu-name")).toHaveText(
      "Domestic browser",
    );
    await page.getByTestId("gallery-editor-switch").click();
    await awaitEditorReady(page);
    await expect(
      page.getByRole("tab", { name: /Unsaved regional circuit/ }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("hit-R2")).toBeVisible();
    const saved = await page.request.post(accounts.origin + "/api/projects", {
      headers: { origin: accounts.origin },
      data: {
        name: "Original deep link",
        projectText: serializeProject({
          ...galleryResistorProject("7k"),
          name: "Original deep link",
        }),
      },
    });
    expect(saved.ok()).toBe(true);
    const { project: linkedProject } = await saved.json();
    await page.goto(accounts.origin + "/editor?project=" + linkedProject.id);
    await awaitEditorReady(page);
    await expect(
      page.getByRole("tab", { name: /Original deep link/ }),
    ).toHaveAttribute("aria-selected", "true");
    await page.getByRole("tab", { name: /Unsaved regional circuit/ }).click();
    await page
      .getByRole("button", {
        name: "Close tab Original deep link",
        exact: true,
      })
      .click();
    await expect(
      page.getByRole("tab", { name: /Original deep link/ }),
    ).toHaveCount(0);
    const galleryUrl = accounts.origin + "/api/gallery?tag=amplifier";
    expect((await page.request.get(galleryUrl)).status()).toBe(200);
    accounts.expireLease();
    // The next visit checks the still-valid authority grant and resumes the draft.
    expect((await page.request.get(galleryUrl)).status()).toBe(200);
    await page.goto(accounts.origin + "/editor?resume=1");
    await awaitEditorReady(page);
    await expect(page).toHaveURL(accounts.origin + "/editor?resume=1");
    await expect(page.getByTestId("account-name")).toContainText(
      "Domestic browser",
    );
    await expect(
      page.getByRole("tab", { name: /Unsaved regional circuit/ }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("hit-R2")).toBeVisible();
    const logout = await page.request.post(
      accounts.origin + "/api/auth/logout",
      { headers: { origin: accounts.origin } },
    );
    expect(logout.ok()).toBe(true);
    await page.goto(accounts.origin + "/editor?project=" + linkedProject.id);
    await awaitEditorReady(page);
    await expect(
      page.getByRole("tab", { name: /Original deep link/ }),
    ).toHaveCount(0);
    await page.getByTestId("account-signin").locator("summary").click();
    await page.getByTestId("signin-central").click();
    await expect(
      page.getByRole("tab", { name: /Original deep link/ }),
    ).toHaveAttribute("aria-selected", "true");
  } finally {
    await accounts.close();
  }
});

for (const signedIn of [true, false]) {
  test(`the editor preloads a ${signedIn ? "signed-in" : "signed-out"} account and reuses it in the menu`, async ({
    page,
  }) => {
    const editorCode = Promise.withResolvers<void>();
    const providersResponse = Promise.withResolvers<void>();
    let editorRequested = false;
    const reads = { providers: 0, session: 0 };
    await page.route(
      /\/(?:assets\/App-[^/]+\.js|src\/app\/App\.tsx)(?:\?.*)?$/u,
      async (route) => {
        editorRequested = true;
        await editorCode.promise;
        await route.continue();
      },
    );
    await page.route("**/api/auth/providers", async (route) => {
      reads.providers += 1;
      await providersResponse.promise;
      await route.fulfill({ json: ALL_PROVIDERS });
    });
    await page.route("**/api/auth/me", (route) => {
      reads.session += 1;
      return route.fulfill({
        json: { user: signedIn ? sessionUser({ displayName: "Ada" }) : null },
      });
    });

    try {
      await page.goto("/editor", { waitUntil: "commit" });
      await expect.poll(() => editorRequested).toBe(true);
      await expect.poll(() => reads).toEqual({ providers: 1, session: 1 });
      await expect(page.getByTestId("schematic-canvas")).toHaveCount(0);
      if (signedIn) {
        // A completed preload must still be reused by the later menu.
        const response = page.waitForResponse("**/api/auth/providers");
        providersResponse.resolve();
        await response;
      } else {
        // A menu that mounts first must share the still-pending preload.
        editorCode.resolve();
        await awaitEditorReady(page);
        expect(reads).toEqual({ providers: 1, session: 1 });
      }
    } finally {
      providersResponse.resolve();
      editorCode.resolve();
    }
    await awaitEditorReady(page);
    if (signedIn) {
      await expect(page.getByTestId("account-name")).toHaveText("Ada");
    } else {
      await expect(page.getByTestId("account-signin")).toBeVisible();
      await page.getByTestId("account-signin").locator("summary").click();
      await expect(page.getByTestId("signin-github")).toBeVisible();
      await expect(page.getByTestId("signin-google")).toBeVisible();
    }
    expect(reads).toEqual({ providers: 1, session: 1 });
  });
}

test("signed out, the wall and the editor's Gallery panel show every circuit", async ({
  page,
}) => {
  // Anyone reads the Gallery; only writing to it asks who reads.
  await mockProviders(page, ALL_PROVIDERS);
  await signIn(page, null);
  await mockGallery(page, [ENTRY]);
  await page.goto("/");
  await expect(page.getByTestId(`gallery-tile-${ENTRY.id}`)).toContainText(
    ENTRY.name,
  );
  await expect(page.getByTestId("gallery-order-menu")).toBeVisible();
  await expect(page.getByTestId("gallery-footnote")).toBeVisible();

  await openEditor(page);
  await page.getByTestId("examples-toggle").click();
  const panel = page.getByTestId("examples-panel");
  await expect(panel.getByTestId(`gallery-example-${ENTRY.id}`)).toBeVisible();
  await expect(panel.getByTestId("examples-panel-search")).toBeVisible();
});

test("the Gallery omits both Discord links when the host removes the invite", async ({
  page,
}) => {
  await mockGallery(page, [ENTRY]);
  await page.addInitScript(() => {
    document.addEventListener(
      "readystatechange",
      () =>
        document.querySelector('meta[name="canvas-discord-invite"]')?.remove(),
      { once: true },
    );
  });
  await page.goto("/");
  await expect(page.getByTestId(`gallery-tile-${ENTRY.id}`)).toBeVisible();
  await expect(page.getByRole("link", { name: /Discord/ })).toHaveCount(0);
});

const discordInvite = "https://discord.gg/JbqbMqq4eb";

const discordChannel = /^https:\/\/discord\.com\/channels\/\d+\/\d+$/;

test("Discord links open the invite once, then #circuits, and keep the Gallery open", async ({
  page,
  context,
}) => {
  await mockProviders(page, ALL_PROVIDERS);
  await signIn(page, null);
  await mockGallery(page, [ENTRY]);
  await context.route(/^https:\/\/discord\.(gg|com)\//, (route) =>
    route.fulfill({ contentType: "text/html", body: "On Discord" }),
  );
  await page.goto("/");
  const original = page.url();
  const discord = page.getByRole("link", { name: "Discord", exact: true });
  const ask = page.getByRole("link", { name: /Ask in #circuits/ });
  async function opens(link: Locator, address: string | RegExp) {
    await expect(link).toHaveAttribute("target", "_blank");
    const [tab] = await Promise.all([
      context.waitForEvent("page"),
      link.click(),
    ]);
    await expect(tab).toHaveURL(address);
    await expect(tab.getByText("On Discord")).toBeVisible();
    expect(await tab.evaluate(() => window.opener === null)).toBe(true);
    expect(await tab.evaluate(() => document.referrer)).toBe("");
    await tab.close();
  }
  await expect(ask).toHaveAttribute("href", discordInvite);
  await opens(discord, discordInvite);
  await opens(ask, discordChannel);
  await opens(discord, discordChannel);
  await expect(page).toHaveURL(original);
  await expect(page.getByTestId(`gallery-tile-${ENTRY.id}`)).toBeVisible();

  // A later visit goes straight in from every page; Join keeps the invite.
  await page.reload();
  await opens(discord, discordChannel);
  await page.getByTestId("gallery-view-shelf").click();
  await expect(discord).toBeVisible();
  await page.goto("/mine");
  await expect(
    page.getByRole("link", { name: "GitHub repository", exact: true }),
  ).toBeVisible();
  await expect(discord).toHaveAttribute("href", discordChannel);
  await page.getByRole("button", { name: /^Analog Canvas menu/ }).click();
  await expect(
    page.getByRole("link", { name: "Discord · ask in #circuits" }),
  ).toHaveAttribute("href", discordChannel);
  await page.goto("/changelog");
  await expect(
    page.getByRole("link", { name: /Questions about a circuit/ }),
  ).toHaveAttribute("href", discordChannel);
  await page.goto("/new");
  await expect(discord).toHaveAttribute("href", discordChannel);
  await page.getByRole("button", { name: /Ask the community/ }).click();
  await expect(
    page.getByRole("dialog").getByRole("link", { name: /Join Discord/ }),
  ).toHaveAttribute("href", discordInvite);
});

test("the first desktop visit offers a Discord question once, even if ignored", async ({
  page,
}) => {
  await mockGallery(page, [ENTRY]);
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto("/");
  const tile = page.getByTestId(`gallery-tile-${ENTRY.id}`);
  await expect(tile).toBeVisible();
  const ask = page.getByRole("link", { name: /Ask in #circuits/ });
  await expect(ask).toBeVisible();
  await expect(ask).toHaveAttribute("href", discordInvite);
  const top = (await tile.boundingBox())!.y;
  await page.setViewportSize({ width: 639, height: 720 });
  await expect(ask).toBeHidden();
  await page.setViewportSize({ width: 1024, height: 720 });
  await expect(ask).toBeVisible();
  await page.reload();
  await expect(tile).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Discord", exact: true }),
  ).toBeVisible();
  await expect(ask).toHaveCount(0);
  expect((await tile.boundingBox())!.y).toBe(top);
});

test("a visit with no room for the Discord question leaves it for a later visit", async ({
  page,
}) => {
  await mockGallery(page, [ENTRY]);
  // `?short-gap`: the gap between the tabs and the order controls is too
  // short for the question, whatever this machine's fonts.
  await page.addInitScript(() => {
    if (!new URLSearchParams(location.search).has("short-gap")) return;
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = ".gallery-discord-space { max-width: 120px; }";
      document.head.append(style);
    });
  });
  const tile = page.getByTestId(`gallery-tile-${ENTRY.id}`);
  const ask = page.getByRole("link", { name: /Ask in #circuits/ });
  await page.setViewportSize({ width: 600, height: 720 });
  await page.goto("/");
  await expect(tile).toBeVisible();
  await expect(ask).toHaveCount(0);
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto("/?short-gap");
  await expect(tile).toBeVisible();
  await expect(ask).toHaveCount(0);
  // Half a screen has room for it.
  await page.setViewportSize({ width: 870, height: 720 });
  await page.goto("/");
  await expect(ask).toBeVisible();
  await page.reload();
  await expect(tile).toBeVisible();
  await expect(ask).toHaveCount(0);
});

test("a Discord question once shown outlasts a wall reload in a short gap", async ({
  page,
}) => {
  await mockGallery(page, [ENTRY]);
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto("/");
  const ask = page.getByRole("link", { name: /Ask in #circuits/ });
  await expect(ask).toBeVisible();
  const short = await page.addStyleTag({
    content: ".gallery-discord-space { max-width: 120px; }",
  });
  await expect(ask).toBeHidden();
  await page.getByTestId("gallery-order-button").click();
  await Promise.all([
    page.waitForResponse((response) =>
      new URL(response.url()).pathname.startsWith("/api/gallery"),
    ),
    page.getByTestId("gallery-order-newest").click(),
  ]);
  await expect(page.locator(".gallery-wall")).not.toHaveAttribute(
    "aria-busy",
    "true",
  );
  await short.evaluate((style) => (style as Element).remove());
  await expect(ask).toBeVisible();
});

test("a Gallery opened in a background tab asks once the tab is shown", async ({
  page,
}) => {
  await mockGallery(page, [ENTRY]);
  await page.addInitScript(() => {
    let hidden = true;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (hidden ? "hidden" : "visible"),
    });
    Object.assign(window, {
      showTab() {
        hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
      },
    });
  });
  const visited = () =>
    page.evaluate(() => localStorage.getItem("icm.gallery.discord.visited"));
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto("/");
  await expect(page.getByTestId(`gallery-tile-${ENTRY.id}`)).toBeVisible();
  const ask = page.getByRole("link", { name: /Ask in #circuits/ });
  await expect(ask).toHaveCount(0);
  expect(await visited()).toBeNull();
  await page.evaluate(() =>
    (window as unknown as { showTab(): void }).showTab(),
  );
  await expect(ask).toBeVisible();
  expect(await visited()).toBe("1");
});

test("dismissing the Discord question by keyboard returns focus to the permanent link", async ({
  page,
}) => {
  await mockGallery(page, [ENTRY]);
  await page.goto("/");
  const ask = page.getByRole("link", { name: /Ask in #circuits/ });
  await ask.press("Tab");
  await expect(
    page.getByRole("button", { name: "Dismiss Discord invitation" }),
  ).toBeFocused();
  await page.keyboard.press("Space");
  await expect(ask).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "Discord", exact: true }),
  ).toBeFocused();
});

test.describe("Discord on a phone", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });

  test("the whole link stays within the header without a second invitation", async ({
    page,
  }) => {
    await mockProviders(page, ALL_PROVIDERS);
    await signIn(page, null);
    await mockGallery(page, [ENTRY]);
    await page.goto("/");
    const discord = page.getByRole("link", { name: "Discord", exact: true });
    await expect(page.getByTestId("account-signin")).toBeVisible();
    await expect(discord).toBeVisible();
    await expect(page.getByText(/Ask in #circuits/)).toHaveCount(0);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(discord).toBeInViewport({ ratio: 1 });
      const box = (await discord.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(32);
      expect(box.y + box.height).toBeLessThanOrEqual(
        (await page.getByTestId("gallery-view-gallery").boundingBox())!.y,
      );
    }

    await page.keyboard.press("Escape");
    await page.getByTestId("gallery-editor-switch").click();
    await expect(page.getByTestId("phone-editor-notice")).toBeVisible();
    await expect(page.getByText("Editor", { exact: true })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await page.getByTestId("header-gallery-link").click();
    await expect(page.getByTestId("gallery-view-gallery")).toBeVisible();

    await signIn(
      page,
      sessionUser({
        switchedFrom: { displayName: "Alexandra Montgomery-Williams" },
      }),
    );
    await page.reload();
    await expect(page.getByTestId("account-switch-back")).toBeInViewport({
      ratio: 1,
    });
    await expect(page.getByTestId("gallery-editor-switch")).toBeInViewport({
      ratio: 1,
    });
    await expect(discord).toBeInViewport({ ratio: 1 });
  });
});

test("Discord leaves the brand clear of Editor beside a wide switch-back name", async ({
  page,
}) => {
  await signIn(
    page,
    sessionUser({
      displayName: "Claude Opus 5.5",
      switchedFrom: { displayName: "电路".repeat(20) },
    }),
  );
  await mockGallery(page, [ENTRY]);
  await page.setViewportSize({ width: 1121, height: 720 });
  await page.goto("/");
  await expect(page.getByTestId("account-switch-back")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Discord", exact: true }),
  ).toBeInViewport({ ratio: 1 });
  const mark = (await page
    .locator(".product-brand .app-brand-mark")
    .boundingBox())!;
  const editor = (await page
    .getByTestId("gallery-editor-switch")
    .boundingBox())!;
  expect(mark.x + mark.width).toBeLessThanOrEqual(editor.x);
  const share = (await page
    .getByRole("button", { name: "Share to Gallery", exact: true })
    .boundingBox())!;
  const account = (await page.getByTestId("account-name").boundingBox())!;
  expect(share.x + share.width).toBeLessThanOrEqual(account.x);
});

test("the account mark sits on the header line, carries the name, and the credit never runs under it", async ({
  page,
}) => {
  await mockProviders(page, { github: true, google: false, email: false });
  let user = sessionUser({ displayName: "Zhishuai Zhang" });
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({ json: { user } }),
  );
  await mockGalleryApi(page, { tags: [] }, (_url, route) =>
    route.fulfill({ json: { entries: [], nextCursor: null } }),
  );

  await page.setViewportSize({ width: 760, height: 720 });
  await page.goto("/");
  const mark = page.getByTestId("account-name");
  await expect(mark).toBeVisible();

  // The header shows the round initial alone; the name stays the link's
  // accessible name and its tooltip, at any length.
  await expect(mark).toHaveAccessibleName("Zhishuai Zhang");
  await expect(mark).toHaveAttribute("title", /^Zhishuai Zhang · /);
  const markBox = (await mark.boundingBox())!;
  expect(markBox.width).toBe(markBox.height);

  // From half a screen down to 692px the header keeps one row: the credit
  // stays without the visitor counts. Narrower, the credit hides so the
  // controls stay on one uncluttered row.
  // Report bug keeps its words above 650px.
  const share = page.getByRole("button", {
    name: "Share to Gallery",
    exact: true,
  });
  const whatsNew = page.getByRole("link", { name: "What's new", exact: true });
  await expect(whatsNew).toHaveAttribute("href", "/changelog");
  const credit = page.locator(".gallery-credit-group");
  for (const width of [561, 651, 660, 691, 692, 760, 853]) {
    await page.setViewportSize({ width, height: 720 });
    const [shareBox, accountBox, bugBox, whatsNewBox, chromeBox] =
      await Promise.all([
        share.boundingBox(),
        mark.boundingBox(),
        page.getByTestId("gallery-report-bug").boundingBox(),
        whatsNew.boundingBox(),
        page.locator(".gallery-chrome").boundingBox(),
      ]);
    const middle = (box: typeof shareBox) => box!.y + box!.height / 2;
    for (const box of [accountBox, bugBox, whatsNewBox])
      expect(Math.abs(middle(box) - middle(shareBox))).toBeLessThanOrEqual(1);
    expect(
      accountBox!.x + accountBox!.width,
      `at ${width}px`,
    ).toBeLessThanOrEqual(width + 0.5);
    const chromeOverflow = await page
      .locator(".gallery-chrome")
      .evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(chromeOverflow, `at ${width}px`).toBeLessThanOrEqual(0);
    if (width <= 691) {
      await expect(credit).toBeHidden();
      expect(Math.round(chromeBox!.height), `at ${width}px`).toBe(44);
    } else {
      const creditBox = await credit.boundingBox();
      expect(
        Math.abs(middle(creditBox) - middle(shareBox)),
        `at ${width}px`,
      ).toBeLessThanOrEqual(1);
      await expect(
        credit.getByRole("link", { name: "TokenZhang", exact: true }),
      ).toBeVisible();
      await expect(page.getByTestId("gallery-analytics")).toBeHidden();
    }
    await expect(
      page.getByTestId("gallery-report-bug").locator(".bug-report-label"),
    ).toBeVisible({ visible: width > 650 });
  }

  // On a phone, an opened popover clears the two-row header (anchor positioning
  // must not be overridden by a lower fallback top).
  await page.setViewportSize({ width: 480, height: 720 });
  await share.click();
  const [phoneChrome, sharePanel] = await Promise.all([
    page.locator(".gallery-chrome").boundingBox(),
    page.locator(".gallery-chrome .product-panel:visible").boundingBox(),
  ]);
  expect(sharePanel!.y).toBeGreaterThanOrEqual(
    phoneChrome!.y + phoneChrome!.height,
  );
  await page.keyboard.press("Escape");

  // The Owner's header holds a badge too.
  user = { ...user, isAdmin: true };
  await page.reload();

  await expect(page.getByTestId("account-name")).toBeVisible();
  // Visitor counts load only on the production host; give the link the words
  // it renders there, as long as they can grow.
  await page.getByTestId("gallery-analytics").evaluate((link) => {
    link.textContent = "9,999,999 visitors · 99,999,999 views";
  });

  // From half screen to full width, with the owner's mark and menu on the
  // right, the middle shows each item whole or not at all, on one line, and
  // never under another control.
  for (const width of [
    700, 760, 830, 880, 930, 1000, 1100, 1180, 1250, 1300, 1400,
  ]) {
    await page.setViewportSize({ width, height: 720 });
    const layout = await page.evaluate(() => {
      const group = document
        .querySelector(".gallery-credit-group")!
        .getBoundingClientRect();
      const sides = [
        ...document.querySelectorAll(
          ".gallery-chrome .app-brand, .gallery-actions > *, .account-menu > *",
        ),
      ].map((element) => element.getBoundingClientRect());
      const overlaps: string[] = [];
      const partly: string[] = [];
      const middles: number[] = [];
      for (const element of document.querySelectorAll(
        ".gallery-credit-group .tokenzhang-link, .gallery-credit-group .gallery-analytics-link",
      )) {
        const box = element.getBoundingClientRect();
        const left = Math.max(box.left, group.left);
        const right = Math.min(box.right, group.right);
        const top = Math.max(box.top, group.top);
        const bottom = Math.min(box.bottom, group.bottom);
        if (right - left <= 0 || bottom - top <= 0) continue;
        middles.push((box.top + box.bottom) / 2);
        if (right - left < box.width - 0.5 || bottom - top < box.height - 0.5)
          partly.push(element.className);
        if (
          sides.some(
            (side) =>
              side.width > 0 &&
              left < side.right - 0.5 &&
              side.left < right - 0.5 &&
              top < side.bottom &&
              side.top < bottom,
          )
        )
          overlaps.push(element.className);
      }
      const oneLine = Math.max(...middles) - Math.min(...middles) <= 2;
      return { overlaps, partly, oneLine };
    });
    expect(layout, `at ${width}px`).toEqual({
      overlaps: [],
      partly: [],
      oneLine: true,
    });
  }
});

test("the Owner switches to an AI account, renames, is asked the name before deleting, and signs out", async ({
  page,
}) => {
  await mockGallery(page, [ENTRY]);
  await page.route("**/api/gallery/presentation", (route) =>
    route.fulfill({ json: { entries: [], homePinnedIds: [] } }),
  );
  await page.route("**/api/gallery/mine", (route) =>
    route.fulfill({ json: { entries: [] } }),
  );
  await mockProviders(page, ALL_PROVIDERS);
  await page.route("**/api/auth/ai-accounts", (route) =>
    route.fulfill({
      json: {
        accounts: [
          { id: "ai-1", seat: "ai-designer-1", displayName: "Claude Opus 5.5" },
          { id: "ai-2", seat: "ai-designer-2", displayName: "GPT-6 Astra" },
        ],
      },
    }),
  );
  const switches: unknown[] = [];
  await page.route("**/api/auth/ai-accounts/switch", (route) => {
    switches.push(route.request().postDataJSON());
    return route.fulfill({ json: { switched: true } });
  });
  let user: Record<string, unknown> | null = sessionUser({
    displayName: "tz",
    isAdmin: true,
  });
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({ json: { user } }),
  );
  const renames: string[] = [];
  await page.route("**/api/auth/profile", (route) => {
    const displayName = String(route.request().postDataJSON().displayName);
    renames.push(displayName);
    user = { ...user!, displayName };
    return route.fulfill({ json: { user } });
  });
  let loggedOut = 0;
  await page.route("**/api/auth/logout", (route) => {
    loggedOut += 1;
    if (loggedOut === 1)
      return route.fulfill({
        status: 503,
        json: { error: "session-region-unavailable" },
      });
    user = null;
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto("/");
  const name = page.getByTestId("account-name");
  await expect(name).toHaveText("tz");
  await name.click();
  await expect(page).toHaveURL(/\/account$/u);
  // The Owner's AI accounts, each a click away from this browser.
  await page.getByTestId("account-tab-ai").click();
  await expect(page.getByTestId("ai-account-ai-designer-2")).toContainText(
    "GPT-6 Astra",
  );
  await page.getByTestId("ai-account-switch-ai-designer-1").click();
  await expect(page).toHaveURL(/\/account$/u);
  expect(switches).toEqual([{ userId: "ai-1" }]);
  await page.getByTestId("account-tab-settings").click();
  await page.getByTestId("account-rename").click();
  await page.getByTestId("account-rename-input").fill("Token Zhang");
  await page.getByTestId("account-rename-input").press("Enter");
  await expect(page.getByTestId("account-menu-name")).toHaveText("Token Zhang");
  // The header reads the new name too.
  await expect(name).toHaveText("Token Zhang");
  expect(renames).toEqual(["Token Zhang"]);

  // Deleting asks for the name before it can go ahead; Cancel leaves it.
  await page.getByTestId("account-delete").click();
  const confirm = page.getByTestId("account-delete-confirm");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("account-delete-typed").fill("Token");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("account-delete-typed").fill("Token Zhang");
  await expect(confirm).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("account-delete-dialog")).toHaveCount(0);

  await page.getByTestId("account-signout").click();
  await expect(page.getByRole("alert")).toContainText(
    "Sign-out could not be confirmed",
  );
  await expect(page).toHaveURL(/\/account\?tab=settings$/u);
  await page.getByTestId("account-signout").click();
  await expect(page).toHaveURL(/\/$/u);
  await expect(page.getByTestId("account-signin")).toBeVisible();
  expect(loggedOut).toBe(2);
});

test("a reader copies a circuit's SPICE netlist from its ⋯ (#2758)", async ({
  page,
}) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, sessionUser({ id: "member-1", displayName: "Member" }));
  const extracts = { ...ENTRY, ownerUserId: "member-2", netlistable: true };
  const blocked = {
    ...extracts,
    id: "g-blocked",
    name: "Blocked Amp",
  };
  const drawing = {
    ...ENTRY,
    id: "g-drawing",
    name: "A drawing",
    ownerUserId: "member-2",
  };
  await mockGallery(page, [extracts, blocked, drawing]);
  await mockPreviews(page);
  const asked: string[] = [];
  await page.route(
    (url) => url.searchParams.get("netlist") === "spice",
    (route) => {
      const url = new URL(route.request().url());
      asked.push(`${url.pathname}${url.search}`);
      return route.fulfill({
        json: url.pathname.endsWith(blocked.id)
          ? { netlist: { format: "spice", blocked: ["unresolved symbol"] } }
          : { netlist: { format: "spice", text: "* Ring Oscillator\n.end\n" } },
      });
    },
  );
  const menu = (entry: { id: string; name: string }) =>
    page
      .getByTestId(`gallery-reader-menu-${entry.id}`)
      .getByLabel(`More for ${entry.name}`);
  // Windows' clipboard ends its lines with CR LF.
  const clipboard = () =>
    page.evaluate(async () =>
      (await navigator.clipboard.readText()).replace(/\r\n/gu, "\n"),
    );

  await page.goto("/");
  await menu(extracts).click();
  const copyNetlist = page.getByTestId(`gallery-copy-netlist-${extracts.id}`);
  await expect(copyNetlist).toHaveText("Copy SPICE netlist");
  await copyNetlist.click();
  await expect(copyNetlist).toHaveText("Copied");
  // It reads the netlist alone, never the whole circuit.
  expect(asked).toEqual([
    `/api/gallery/${extracts.id}?summary=1&netlist=spice`,
  ]);
  expect(await clipboard()).toBe("* Ring Oscillator\n.end\n");
  // Then the menu closes by itself.
  await expect(copyNetlist).toBeHidden();

  // A netlist the server will not give says so and copies nothing.
  await menu(blocked).click();
  await page.getByTestId(`gallery-copy-netlist-${blocked.id}`).click();
  await expect(
    page.getByTestId(`gallery-copy-netlist-${blocked.id}`),
  ).toHaveText("Could not copy");
  expect(await clipboard()).toBe("* Ring Oscillator\n.end\n");
  await page.keyboard.press("Escape");

  // A circuit the card does not mark Netlist offers none.
  await expect(menu(drawing)).toHaveCount(0);
  await expect(
    page.getByTestId(`gallery-copy-netlist-${drawing.id}`),
  ).toHaveCount(0);
});

test("a member withdraws their own entry from its tile, then restores or deletes it in My submissions", async ({
  page,
}) => {
  await signIn(page, sessionUser({ id: "member-1", displayName: "Member" }));
  const mine = { ...ENTRY, ownerUserId: "member-1" };
  const theirs = {
    ...ENTRY,
    id: "g-other",
    name: "Someone else's",
    netlistable: true,
    ownerUserId: "member-2",
  };
  await mockGallery(page, [mine, theirs]);
  await mockPreviews(page);
  let status: "public" | "recycled" | null = "public";
  const calls: string[] = [];
  await page.route("**/api/gallery/mine", (route) =>
    route.fulfill({
      json: {
        entries: [
          {
            id: "mine-1",
            name: "Rejected Filter",
            createdAt: "2026-08-22T09:00:00.000Z",
            status: "rejected",
            rejectReason: "Label the ports",
          },
          ...(status
            ? [
                {
                  id: mine.id,
                  name: mine.name,
                  createdAt: mine.createdAt,
                  status,
                  rejectReason: null,
                },
              ]
            : []),
        ],
      },
    }),
  );
  for (const [action, next] of [
    ["recycle", "recycled"],
    ["restore", "public"],
  ] as const)
    await page.route(`**/api/gallery/${mine.id}/${action}`, (route) => {
      calls.push(action);
      status = next;
      return route.fulfill({ json: { id: mine.id, status: next } });
    });
  await page.route(`**/api/gallery/${mine.id}`, (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    calls.push("DELETE");
    status = null;
    return route.fulfill({ json: { id: mine.id, deleted: true } });
  });
  await page.route(`**/api/gallery/${mine.id}/versions`, (route) =>
    route.fulfill({
      json: {
        versions: [
          {
            versionId: "v-1",
            versionNo: 1,
            name: "Live Amp v1",
            author: "Member",
            tags: [],
            createdAt: "2026-08-21T08:00:00.000Z",
          },
        ],
      },
    }),
  );

  await page.goto("/");
  // Only their own tile carries the author's menu, and no Owner's actions.
  await expect(page.getByTestId(`gallery-tile-${theirs.id}`)).toBeVisible();
  await expect(
    page.getByTestId(`gallery-author-menu-${theirs.id}`),
  ).toHaveCount(0);
  // A netlist remains available, behind a ⋯ that a pointer
  // or the keyboard on the tile brings up.
  const more = page
    .getByTestId(`gallery-reader-menu-${theirs.id}`)
    .getByLabel(`More for ${theirs.name}`);
  await page.mouse.move(0, 0);
  await expect(more).toHaveCSS("opacity", "0");
  await page.getByTestId(`gallery-tile-${theirs.id}`).focus();
  await expect(more).toHaveCSS("opacity", "1");
  await page.getByTestId(`gallery-tile-${theirs.id}`).blur();
  await expect(more).toHaveCSS("opacity", "0");
  await page.getByTestId(`gallery-tile-${theirs.id}`).hover();
  await expect(more).toHaveCSS("opacity", "1");
  await more.click();
  await expect(
    page.getByTestId(`gallery-copy-netlist-${theirs.id}`),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId(`gallery-owner-reject-${mine.id}`)).toHaveCount(
    0,
  );
  await page
    .getByTestId(`gallery-author-menu-${mine.id}`)
    .getByLabel(`Manage ${mine.name}`)
    .click();
  // Withdrawing is undone from My submissions, so it asks nothing more.
  await page.getByTestId(`gallery-author-withdraw-${mine.id}`).click();
  await expect(page.getByTestId(`gallery-tile-${mine.id}`)).toHaveCount(0);
  await expect(page.getByTestId(`gallery-tile-${theirs.id}`)).toBeVisible();
  await expect(page.getByTestId("gallery-owner-notice")).toContainText(
    "Restore it in your account, under Profile › Manage",
  );

  await page.goto("/mine");
  // The standard chrome is present, not a bare paragraph.
  await expect(
    page.getByRole("button", { name: "Analog Canvas menu" }),
  ).toBeVisible();
  await expect(page.getByTestId("gallery-editor-switch")).toBeVisible();
  // A rejected circuit says why, and only the Owner can bring it back.
  await expect(page.getByTestId("mine-reason-mine-1")).toContainText(
    "Label the ports",
  );
  await expect(page.getByTestId("mine-withdraw-mine-1")).toHaveCount(0);
  await expect(page.getByTestId("mine-card-mine-1")).toContainText(
    "remains hidden until the Owner restores it",
  );
  // Restore republishes a voluntary withdrawal.
  const card = page.getByTestId(`mine-card-${mine.id}`);
  const shown = page.getByTestId(`mine-status-${mine.id}`);
  await expect(shown).toHaveText("Withdrawn");
  await page.getByTestId(`mine-restore-${mine.id}`).click();
  await expect(shown).toHaveText("Published");
  // The drawing itself opens the circuit; there is no separate link.
  await expect(card.locator(".entry-card-open")).toHaveAttribute(
    "href",
    `/g/${mine.id}`,
  );
  await expect(card).not.toContainText("Open in editor");
  await page.getByTestId(`mine-history-${mine.id}`).click();
  await expect(page.getByTestId("version-1")).toContainText("Live Amp v1");
  // The dialog keeps its overlay styling on the Gallery's own route.
  await expect(page.locator(".version-history-backdrop")).toHaveCSS(
    "position",
    "fixed",
  );
  await expect(page.getByTestId("version-history-dialog")).toHaveCSS(
    "display",
    "flex",
  );
  await expect(page.getByTestId("version-1")).toHaveCSS("display", "grid");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("version-history-dialog")).toHaveCount(0);

  // A published circuit is withdrawn first; only then can it be deleted,
  // and that click is the decision.
  await expect(page.getByTestId(`mine-delete-${mine.id}`)).toHaveCount(0);
  await page.getByTestId(`mine-withdraw-${mine.id}`).click();
  await expect(page.getByTestId("mine-notice")).toContainText("Withdrew");
  await page.getByTestId(`mine-delete-${mine.id}`).click();
  await expect(page.getByTestId("mine-notice")).toContainText("Deleted");
  await expect(page.getByTestId(`mine-delete-${mine.id}`)).toHaveCount(0);
  expect(calls).toEqual(["recycle", "restore", "recycle", "DELETE"]);
});

test("a window back from its account and Privacy at plain /editor keeps its tabs, and a Cloud Project deleted there turns unsaved (#1599)", async ({
  page,
  context,
}) => {
  const project = { ...galleryResistorProject("7k"), name: "Cloud circuit" };
  const summary = {
    id: "account-cloud",
    name: project.name,
    revision: 1,
    schemaVersion: project.schemaVersion,
    updatedAt: "2026-10-10T00:00:00Z",
  };
  let deleted = false;
  let reads = 0;
  await mockProviders(context, { github: true, google: false, email: false });
  await signIn(
    context,
    sessionUser({ id: "account-owner", displayName: "Owner", email: null }),
  );
  await context.route("**/api/projects", (route) => {
    reads++;
    return route.fulfill({ json: { projects: deleted ? [] : [summary] } });
  });
  await context.route("**/api/projects/account-cloud", (route) => {
    if (route.request().method() === "DELETE") {
      deleted = true;
      return route.fulfill({ json: { projects: [] } });
    }
    return route.fulfill({
      json: { project: { ...summary, projectText: serializeProject(project) } },
    });
  });
  await context.route("**/api/gallery/mine**", (route) =>
    route.fulfill({ json: { entries: [] } }),
  );
  // The account page's Cloud Projects tile opens the editor at ?project=.
  await openEditor(page, "/editor?project=account-cloud");
  const cloudTab = page.getByRole("tab", { name: /Cloud circuit$/ });
  await expect(cloudTab).toHaveAttribute("aria-selected", "true");
  await page.getByTestId("tab-project-file").setInputFiles({
    name: "draft.icproj.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      serializeProject({
        ...galleryResistorProject("13k"),
        id: "local-draft",
        name: "Local draft",
      }),
    ),
  });
  const draftTab = page.getByRole("tab", { name: /Local draft/ });
  await expect(draftTab).toHaveAttribute("aria-selected", "true");
  await draftTab.dblclick();
  const name = page.getByRole("textbox", { name: "Project name", exact: true });
  await name.fill("Local draft edited");
  await name.press("Enter");
  await expect(draftTab.getByLabel("Unsaved")).toBeVisible();
  const names = await page
    .getByTestId("project-tabs")
    .getByRole("tab")
    .allTextContents();
  page.on("dialog", (dialog) => void dialog.accept());

  // Out through the account and What's new, back by its plain /editor,
  // in this same window.
  await page.getByTestId("account-name").click();
  await expect(page.getByTestId("account-page")).toBeVisible();
  expect(context.pages()).toHaveLength(1);
  await page.getByRole("button", { name: "Analog Canvas menu" }).click();
  await page.getByRole("link", { name: /^What's new/ }).click();
  // The account page has the same switch: leave only once What's new is open.
  await expect(page).toHaveURL(/\/changelog$/u);
  await page.getByTestId("gallery-editor-switch").click();
  await awaitEditorReady(page);
  await expect(page).toHaveURL(/\/editor$/);
  await expect(page.getByTestId("project-tabs").getByRole("tab")).toHaveText(
    names,
  );
  await expect(draftTab).toHaveAttribute("aria-selected", "true");
  await expect(draftTab.getByLabel("Unsaved")).toBeVisible();
  await expect(page.getByTestId("hit-R2")).toBeVisible();
  await expect(cloudTab.getByLabel("Unsaved")).toHaveCount(0);

  // The account's projects survive a visit to Settings without a new read.
  await page.getByTestId("account-name").click();
  await page.getByTestId("account-tab-projects").click();
  const tile = page.getByTestId("shelf-tile-account-cloud");
  await expect(tile).toBeVisible();
  const readsBefore = reads;
  await page.getByTestId("account-tab-settings").click();
  await expect(page.getByTestId("account-panel-settings")).toBeVisible();
  await page.getByTestId("account-tab-projects").click();
  await expect(tile).toBeVisible();
  expect(reads).toBe(readsBefore);
  // Deleting the Cloud Project on the account page leaves its tab unsaved.
  await page.getByTestId("shelf-delete-account-cloud").click();
  await page
    .getByRole("button", { name: "Really delete", exact: true })
    .click();
  await expect(tile).toHaveCount(0);
  await page.getByTestId("gallery-editor-switch").click();
  await awaitEditorReady(page);
  await expect(page).toHaveURL(/\/editor\?resume=1$/);
  await expect(cloudTab.getByLabel("Unsaved")).toBeVisible();
});

test("account settings saves the public portfolio without sending account credentials in the profile", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await page.route("**/api/auth/portfolio", async (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({
        json: { username: "demo", visible: true, version: 0 },
      });
    const data = route.request().postDataJSON();
    expect(data).toEqual({
      account: sessionUser().id,
      username: "new-handle",
      visible: false,
      version: 0,
      bio: "Public bio",
      website: "",
      github: "",
      affiliation: "",
    });
    await route.fulfill({ json: data });
  });
  await page.goto("/account?tab=settings");
  const choice = page.getByLabel("Show my public profile");
  await expect(choice).toBeChecked();
  // Views are public facts about public circuits: there is no setting.
  await expect(page.getByLabel("Show traffic statistics")).toHaveCount(0);
  await choice.uncheck();
  await page.getByLabel("Public username").fill("new-handle");
  await page.getByLabel("Bio", { exact: true }).fill("Public bio");
  await page.getByRole("button", { name: "Save portfolio" }).click();
  await expect(page.getByRole("link", { name: "@new-handle" })).toHaveAttribute(
    "href",
    "/@new-handle",
  );
});

test("the account opens on its own profile, which manages its submissions there and at its public address and asks for a chosen handle", async ({
  page,
}) => {
  await signIn(page, sessionUser());
  await mockPreviews(page);
  const handle = "maker-1a2b3c4d";
  const sessions: (string | undefined)[] = [];
  let providers = 0;
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/auth/me")
      sessions.push(request.headers()["x-canvas-account"]);
    if (path === "/api/auth/providers") providers++;
  });
  await page.route("**/api/auth/portfolio", (route) =>
    route.fulfill({ json: { username: handle, visible: true, version: 0 } }),
  );
  await page.route(`**/api/gallery/portfolio/${handle}?*`, (route) =>
    route.fulfill({
      json: {
        username: handle,
        displayName: "Ada",
        mine: true,
        insights: true,
        pins: [],
        entries: [{ ...ENTRY, author: "Ada", canPin: true }],
        counts: { circuits: 1, reuses: 0, fixes: 0, reviews: 0 },
      },
    }),
  );
  await page.route("**/api/gallery/mine", (route) =>
    route.fulfill({ json: { entries: [] } }),
  );
  await page.goto("/account?tab=circuits");
  const panel = page.getByTestId("account-panel-profile");
  await expect(panel.getByRole("heading", { name: "Ada" })).toBeVisible();
  expect(sessions).toEqual(["refresh"]);
  expect(providers).toBe(1);
  // The profile keeps one contribution section and avoids zero-value badges.
  await expect(
    panel
      .getByRole("navigation", { name: "Profile sections" })
      .getByRole("button"),
  ).toHaveText(["Circuits 1", "Contributions", "Insights", "Manage"]);
  // The author's own cards do not repeat the author's name.
  await expect(panel.locator(".portfolio-work")).toContainText(ENTRY.name);
  await expect(
    panel.getByRole("button", { name: "Show circuits by Ada" }),
  ).toHaveCount(0);
  await expect(
    panel.getByRole("link", { name: "Public view ↗" }),
  ).toHaveAttribute("href", "/@" + handle);
  // Its owner sees the allocated handle, with the link to copy beside it.
  await expect(panel.locator(".portfolio-handle")).toHaveText("@" + handle);
  await expect(
    panel.getByRole("button", { name: "Copy profile link" }),
  ).toBeVisible();
  await panel.getByRole("button", { name: "Manage" }).click();
  await expect(panel.getByTestId("mine-content")).toBeVisible();
  await expect(page).toHaveURL(/\/account\?tab=circuits#manage$/);
  await panel.getByRole("button", { name: "Choose your own handle" }).click();
  await expect(page.getByTestId("account-panel-settings")).toBeVisible();
  await expect(page).toHaveURL(/\/account\?tab=settings$/);
  // The public address offers its owner the same Manage section.
  await page.goto("/@" + handle + "#manage");
  await expect(page.getByTestId("mine-content")).toBeVisible();
  // A visitor sees neither the allocated handle nor a link to copy.
  await page.unroute(`**/api/gallery/portfolio/${handle}?*`);
  await page.route(`**/api/gallery/portfolio/${handle}?*`, (route) =>
    route.fulfill({
      json: {
        username: handle,
        displayName: "Ada",
        mine: false,
        insights: true,
        pins: [],
        entries: [{ ...ENTRY, author: "Ada", canPin: false }],
        counts: { circuits: 1, reuses: 0, fixes: 0, reviews: 0 },
      },
    }),
  );
  await page.goto("/@" + handle);
  await expect(page.getByRole("heading", { name: "Ada" })).toBeVisible();
  await expect(page.locator(".portfolio-handle")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Copy profile link" }),
  ).toHaveCount(0);
});
test("signed-out tile copies the latest public link without opening the circuit", async ({
  page,
}) => {
  await mockGallery(page, [ENTRY]);
  await mockPreviews(page);
  await page.route("**/g/g-ring/social.png", (route) =>
    route.fulfill({
      contentType: "image/png",
      headers: { "access-control-allow-origin": "*" },
      body: Buffer.alloc(1),
    }),
  );
  await page.addInitScript(() => {
    class TestClipboardItem {
      readonly types: string[];
      readonly data: Record<string, Blob | Promise<Blob>>;
      constructor(data: Record<string, Blob | Promise<Blob>>) {
        this.data = data;
        this.types = Object.keys(data);
      }
    }
    Object.defineProperty(window, "ClipboardItem", {
      configurable: true,
      value: TestClipboardItem,
    });
    Object.defineProperty(navigator, "clipboard", {
      value: {
        write: async (items: TestClipboardItem[]) => {
          document.title = JSON.stringify({
            types: items[0]!.types,
            plain: await (await items[0]!.data["text/plain"]!).text(),
          });
        },
      },
    });
  });
  await page.goto("/?utm_source=ignored#private");
  const tile = page.getByTestId("gallery-tile-g-ring");
  const copy = page.getByRole("button", { name: "Share circuit", exact: true });
  await tile.focus();
  await expect(copy).toBeVisible();
  const before = await tile.boundingBox();
  const requests: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/gallery/g-ring?")) requests.push(r.url());
  });
  for (
    let i = 0;
    i < 12 && !(await copy.evaluate((el) => el === document.activeElement));
    i++
  )
    await page.keyboard.press("Tab");
  await expect(copy).toBeFocused();
  await expect(copy).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status")).toHaveText(
    "Copied text, link and image",
  );
  await expect(copy).toBeFocused();
  expect(await tile.boundingBox()).toEqual(before);
  expect(requests).toEqual([]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.evaluate(() =>
    Object.defineProperty(navigator.clipboard, "write", {
      value: async () => {
        throw new Error("denied");
      },
    }),
  );
  await copy.click();
  await expect(
    page.getByRole("textbox", { name: "Public circuit link" }),
  ).toHaveValue("https://analog-canvas.tokenzhang.com/g/g-ring");
  await expect(
    page.getByText(/could not write the rich share package/),
  ).toBeVisible();
});
test("a reading card copies one rich share package with public credit", async ({
  page,
}) => {
  const name = "Ω [Amp](bad) @everyone";
  await page.route("**/api/gallery/bylines?*", (route) =>
    route.fulfill({
      json: { cards: [{ id: ENTRY.id, author: "Credited", fixers: [] }] },
    }),
  );
  await mockGallery(page, [{ ...ENTRY, name }]);
  await mockPreviews(page);
  await page.route("**/g/g-ring/social.png", (route) =>
    route.fulfill({
      contentType: "image/png",
      headers: { "access-control-allow-origin": "*" },
      body: Buffer.alloc(1),
    }),
  );
  await page.addInitScript(() => {
    class TestClipboardItem {
      readonly types: string[];
      readonly data: Record<string, Blob | Promise<Blob>>;
      constructor(data: Record<string, Blob | Promise<Blob>>) {
        this.data = data;
        this.types = Object.keys(data);
      }
    }
    Object.defineProperty(window, "ClipboardItem", {
      configurable: true,
      value: TestClipboardItem,
    });
    Object.defineProperty(navigator, "clipboard", {
      value: {
        write: async (items: TestClipboardItem[]) => {
          document.title = JSON.stringify({
            types: items[0]!.types,
            plain: await (await items[0]!.data["text/plain"]!).text(),
          });
        },
      },
    });
  });
  await page.goto("/");
  await page.getByTestId("gallery-tile-g-ring").click();
  const card = page.getByTestId("gallery-reading-g-ring");
  const url = "https://analog-canvas.tokenzhang.com/g/g-ring";
  const share = card.getByRole("button", {
    name: "Share circuit",
    exact: true,
  });
  await share.click();
  await expect(page).toHaveTitle(/types/u);
  const copied = JSON.parse(await page.title()) as {
    types: string[];
    plain: string;
  };
  expect(copied.types).toEqual(["text/plain", "text/html", "image/png"]);
  expect(copied.plain).toContain(name + " — Credited");
  expect(copied.plain).toContain(url);
  await expect(card.getByRole("dialog")).toHaveCount(0);
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "write", {
      value: async () => {
        throw new Error("denied");
      },
    });
  });
  await share.click();
  await expect(card.getByLabel("Public circuit link")).toHaveValue(url);
  await expect(
    card.getByRole("dialog", { name: "Share circuit" }),
  ).toBeVisible();
});
