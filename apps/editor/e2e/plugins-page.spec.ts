import { readFileSync } from "node:fs";

import { expect, test } from "@playwright/test";

import { pluginsIndexFixture } from "../src/features/plugins/plugins-index.test-fixture";
import { awaitEditorReady, openMenu } from "./editor-fixtures.js";
import { harnessModuleUrl } from "./helpers/harness-url";

/** The committed copy the site is built from. */
const copy: { plugins: { name: string }[] } = JSON.parse(
  readFileSync(
    new URL("../../../config/plugins-index.json", import.meta.url),
    "utf8",
  ),
);

test("File › Import opens the plugin page, which lists every plugin in the committed copy (#2709)", async ({
  page,
}) => {
  await page.goto("/editor");
  await awaitEditorReady(page);
  // Where the link sits and where it leads in each build is
  // file-command-menu.test.tsx; the browser keeps the header's wiring and
  // the new tab.
  const file = await openMenu(page, "File");
  for (const submenu of ["Export", "Import"]) {
    await file.getByRole("button", { name: submenu, exact: true }).click();
    await expect(
      file
        .getByRole("group", { name: submenu })
        .getByRole("link", { name: /^Plugins for other tools/u }),
    ).toBeVisible();
  }
  const [tab] = await Promise.all([
    page.context().waitForEvent("page"),
    file
      .getByRole("group", { name: "Import" })
      .getByRole("link", { name: /^Plugins for other tools/u })
      .click(),
  ]);
  const plugins = tab.getByTestId("plugins-page");
  await expect(
    plugins.getByRole("heading", { level: 1, name: "Plugins" }),
  ).toBeVisible();
  await expect(
    plugins.getByRole("link", { name: "CONTRIBUTING" }),
  ).toHaveAttribute(
    "href",
    "https://github.com/cascode-ai/analog-canvas-plugins/blob/main/CONTRIBUTING.md",
  );
  await expect(plugins.getByTestId("plugin-card")).toHaveCount(
    copy.plugins.length,
  );
  for (const { name } of copy.plugins)
    await expect(plugins.getByRole("article", { name })).toBeVisible();
});

test("the plugin cards group a fixture index by kind and show its markup as text (#2709)", async ({
  page,
}) => {
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  await page.goto("/plugins");
  await expect(page.getByTestId("plugins-page")).toBeVisible();
  await page.evaluate(
    async ([harness, index]) => {
      const { mountPluginCatalogHarness } = await import(harness);
      const host = document.createElement("div");
      host.id = "fixture-plugins";
      document.body.append(host);
      mountPluginCatalogHarness(host, index);
    },
    [harnessModuleUrl("plugin-catalog-harness"), pluginsIndexFixture] as const,
  );
  const fixture = page.locator("#fixture-plugins");
  await expect(fixture.getByRole("heading", { level: 2 })).toHaveText([
    "EDA tools",
    "Agent Skills and MCP servers",
    "Command-line tools",
  ]);
  await expect(
    fixture.getByRole("region", { name: "EDA tools" }).getByRole("article"),
  ).toHaveCount(2);

  // Card fields are plugin-catalog.test.tsx; here the live page shows the
  // markup as characters and runs none of it.
  const skill = fixture.getByRole("article", { name: "Review Skill" });
  await expect(skill).toContainText(
    'Reviews a drawing <b>before</b> **export**; see [notes](https://example.com) <img src=x onerror="alert(1)">.',
  );
  await expect(fixture.locator("b, strong, img")).toHaveCount(0);
  await expect(skill.getByRole("link", { name: "notes" })).toHaveCount(0);
  expect(dialogs).toEqual([]);
});
