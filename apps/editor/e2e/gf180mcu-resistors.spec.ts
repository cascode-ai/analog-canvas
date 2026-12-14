import { test, expect, type Page } from "@playwright/test";
import {
  clickCommand,
  copyNetlistText,
  downloadBytes,
  openEditor,
  openProjectFile,
  placeComponentAt,
  showNetlistPanel,
  setComponentCodeField,
} from "./editor-fixtures.js";
import { openSelectionShelf } from "./manual-editor-fixtures.js";
import { drawWire } from "./canvas-fixtures.js";

async function placeModel(
  page: Page,
  model: string,
  x: number,
  field?: [string, string],
) {
  await clickCommand(page, "Edit", "Insert component… (I)");
  const picker = page.getByRole("dialog", { name: "Insert Component" });
  await picker.getByLabel("Component search").fill("resistor");
  await picker
    .getByRole("combobox", { name: "Model", exact: true })
    .selectOption(model);
  if (field)
    await picker
      .getByLabel("Model " + field[0], { exact: true })
      .fill(field[1]);
  await picker.getByRole("button", { name: "Place with model" }).click();
  await page.getByTestId("schematic-canvas").click({ position: { x, y: 240 } });
  await page.keyboard.press("Escape");
}

test("places the GF180 well resistor and an explicit intact eFuse, then reopens both calls", async ({
  page,
}) => {
  await openEditor(page);
  const panel = await showNetlistPanel(page);
  await panel.getByLabel("Netlist process").selectOption("gf180mcu");
  await page.getByTestId("netlist-panel-toggle").click();
  await placeComponentAt(page, "ground", { x: 300, y: 440 });
  await placeComponentAt(page, "vdd-port", { x: 310, y: 90 });
  await placeModel(page, "pplus_u", 300, ["R_LENGTH", "18u"]);
  await placeModel(page, "efuse", 490);
  await page.getByTestId("hit-R2").click();
  await openSelectionShelf(page);
  await setComponentCodeField(page, "parameters.pblow", "0");
  await page.keyboard.press("Escape");
  const ground = await page
    .getByTestId(/^terminal-.*-0$/)
    .first()
    .getAttribute("data-testid");
  const vdd = await page
    .getByTestId(/^terminal-.*-P$/)
    .first()
    .getAttribute("data-testid");
  await drawWire(page, "R1-2", "R2-2");
  await drawWire(page, "R1-2", ground!.slice("terminal-".length));
  await drawWire(page, "R1-1", "R2-1");
  await drawWire(page, "R1-1", vdd!.slice("terminal-".length));

  const saved = await downloadBytes(page, "File", "Export Project File…");
  await openProjectFile(page, saved, "gf180-resistors.icm");
  await expect(page.getByTestId("hit-R1")).toBeVisible();
  await expect(page.getByTestId("hit-R2")).toBeVisible();
  for (const format of ["spice", "spectre"] as const) {
    const deck = (await copyNetlistText(page, format)).replace(/[()]/gu, "");
    expect(deck).toMatch(/VDD VSS VDD pplus_u r_length=18u r_width=2u/iu);
    expect(deck).toMatch(/VDD VSS efuse pblow=0/iu);
  }
});
