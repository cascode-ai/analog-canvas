import { writeFile } from "node:fs/promises";
import { test, expect, type Page } from "@playwright/test";
import {
  clickCommand,
  copyNetlistText,
  downloadBytes,
  openEditor,
  openProjectFile,
  placeComponentAt,
  showNetlistPanel,
} from "./editor-fixtures.js";
import { clickRoute, drawWire, routeIdOf } from "./canvas-fixtures.js";

async function place(
  page: Page,
  symbol: string,
  model: string,
  x: number,
  y: number,
  field?: [string, string],
) {
  await clickCommand(page, "Edit", "Insert component… (I)");
  const dialog = page.getByRole("dialog", { name: "Insert Component" });
  await dialog.getByLabel("Component search").fill(symbol);
  const dropdown = dialog.getByRole("combobox", { name: "Model", exact: true });
  await expect(dropdown.locator("option:checked")).toContainText(model);
  if (field)
    await dialog
      .getByLabel("Model " + field[0], { exact: true })
      .fill(field[1]);
  await dialog.getByRole("button", { name: "Place with model" }).click();
  await page.getByTestId("schematic-canvas").click({ position: { x, y } });
  await page.keyboard.press("Escape");
}

async function labelLastWire(page: Page, text: string) {
  const route = page.getByTestId(/^route-hit-/).last();
  await clickRoute(page, await routeIdOf(route));
  await page.keyboard.press("l");
  const editor = page.getByTestId("net-label-editor");
  await editor.getByRole("textbox", { name: "Canvas text editor" }).fill(text);
  await editor.getByRole("button", { name: "Apply text changes" }).click();
  await page.keyboard.press("Escape");
}

test("GF180MCU inverter retains the loaded calls through GUI placement, wiring, copy and reopen", async ({
  page,
}, info) => {
  await openEditor(page);
  const panel = await showNetlistPanel(page);
  await panel.getByLabel("Netlist process").selectOption("gf180mcu");
  await page.getByTestId("netlist-panel-toggle").click();
  await placeComponentAt(page, "ground", { x: 310, y: 525 });
  await placeComponentAt(page, "vdd-port", { x: 310, y: 55 });
  await place(page, "nmos", "nfet_03v3", 310, 395);
  await place(page, "pmos", "pfet_03v3", 310, 180, ["W", "8u"]);
  await place(page, "resistor", "ppolyf_u_1k", 580, 360, ["R_LENGTH", "50u"]);
  const ground = await page
    .getByTestId(/^terminal-.*-0$/)
    .first()
    .getAttribute("data-testid");
  const vdd = await page
    .getByTestId(/^terminal-.*-P$/)
    .first()
    .getAttribute("data-testid");
  await drawWire(page, "M1-G", "M2-G");
  await labelLastWire(page, "vin");
  await drawWire(page, "M1-D", "M2-D");
  await drawWire(page, "M2-D", "R1-1");
  await labelLastWire(page, "out");
  await drawWire(page, "M1-S", "R1-2");
  await drawWire(page, "M1-S", ground!.slice("terminal-".length));
  await drawWire(page, "M2-S", vdd!.slice("terminal-".length));
  const saved = await downloadBytes(page, "File", "Export Project File…");
  await writeFile(info.outputPath("gf180mcu.icm"), saved);
  await openProjectFile(page, saved, "gf180mcu.icm");
  await expect(page.getByTestId("hit-R1")).toBeVisible();
  for (const format of ["spice", "spectre"] as const) {
    const text = (await copyNetlistText(page, format)).replace(/[()]/gu, "");
    expect(text).toMatch(/out vin VSS VSS nfet_03v3 w=4u l=0.6u/i);
    expect(text).toMatch(/out vin VDD VDD pfet_03v3 w=8u l=0.6u/i);
    expect(text).toMatch(/out VSS VSS ppolyf_u_1k r_length=50u r_width=2u/i);
  }
});
