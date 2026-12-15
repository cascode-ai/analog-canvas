import { expect, test } from "@playwright/test";
import { awaitEditorReady, openMenu } from "./editor-fixtures.js";

test("look up released device evidence from the editor and a signed-out link", async ({
  page,
}) => {
  await page.goto("/editor");
  await awaitEditorReady(page);
  const file = await openMenu(page, "File");
  await file.getByRole("button", { name: "Export", exact: true }).click();
  const [tab] = await Promise.all([
    page.waitForEvent("popup"),
    file.getByRole("link", { name: "Device capabilities" }).click(),
  ]);
  const search = tab.getByRole("searchbox", { name: "Find a device" });
  await search.fill("NTAP1");
  await tab.getByText("ntap1", { exact: true }).click();
  await expect(
    tab.getByText("Xdefault a ret ntap1", { exact: true }),
  ).toBeVisible();
  await expect(
    tab.getByText(/Other combinations remain unverified/),
  ).toBeVisible();
  await search.fill("sg13_hv_svaricap");
  await tab.getByText("sg13_hv_svaricap", { exact: true }).click();
  await expect(tab.getByText(/osdi\/mosvar.osdi/)).toBeVisible();
  await search.fill("no-such-device");
  await expect(tab.getByText("No matching devices.")).toBeVisible();
  await page.goto("/devices?master=nplus_u_m1");
  await expect(
    page.getByText("internal helper", { exact: true }),
  ).toBeVisible();
});

test("a direct device link selects its exact master until the reader starts searching", async ({
  page,
}) => {
  await page.goto("/devices?master=NFET_05v0");
  await expect(page.getByText("nfet_05v0", { exact: true })).toBeVisible();
  await expect(page.getByText("1 master", { exact: true })).toBeVisible();
  await page.getByRole("searchbox", { name: "Find a device" }).fill("nfet_05v");
  await expect(
    page.getByText("sky130_fd_pr__nfet_05v0_nvt", { exact: true }),
  ).toBeVisible();
});

test("shows prepared poly, restricted MOS and both center-tap frequencies", async ({
  page,
}) => {
  await page.goto("/devices?master=sky130_fd_pr__res_generic_po");
  await page.getByText("sky130_fd_pr__res_generic_po", { exact: true }).click();
  await expect(page.getByText(/Host -0.00019585062240663902 A/)).toBeVisible();
  await page.getByText("Reproduce sky130_fd_pr__res_generic_po-base").click();
  await expect(
    page.getByText(/Independent sky130_fd_pr__res_generic_po-base/),
  ).toBeVisible();
  await page.goto("/devices?master=sky130_fd_pr__nfet_20v0");
  await page.getByText("sky130_fd_pr__nfet_20v0", { exact: true }).click();
  await expect(
    page.getByText(/Prepare · host and browser WASM · tt/).first(),
  ).toBeVisible();
  await expect(page.getByText(/Prepare refused/)).toHaveCount(0);
  await page.goto("/devices?master=sky130_fd_pr__ind_03_90");
  await page.getByText("sky130_fd_pr__ind_03_90", { exact: true }).click();
  await expect(page.getByText(/ac lin 1 1000000 1000000 ·/)).toBeVisible();
  await expect(page.getByText(/ac lin 1 100000000 100000000 ·/)).toBeVisible();
});
test("device action opens an explicit placement preview in a separate editor", async ({
  page,
}) => {
  const master = "sky130_fd_pr__ind_03_90";
  await page.goto("/devices?master=" + master);
  await page.getByText(master, { exact: true }).click();
  const [editor] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("link", { name: "Place in new circuit" }).click(),
  ]);
  await awaitEditorReady(editor);
  await expect(
    editor
      .getByRole("dialog", { name: "Insert Component" })
      .getByRole("option", { selected: true }),
  ).toContainText(master);
  await editor.keyboard.press("Escape");
  await expect(editor.locator('[data-canvas-hit-kind="instance"]')).toHaveCount(
    0,
  );
});
