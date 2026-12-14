import capacitorConditions from "../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/capacitors/conditions.json" with { type: "json" };
import { writeFile } from "node:fs/promises";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { openSelectionShelf } from "./manual-editor-fixtures.js";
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

test("GF180MCU exposes every MOS name and keeps an explicit high-voltage choice until reset", async ({
  page,
}) => {
  await openEditor(page);
  let panel = await showNetlistPanel(page);
  await panel.getByLabel("Netlist process").selectOption("gf180mcu");
  await page.getByTestId("netlist-panel-toggle").click();
  await placeComponentAt(page, "nmos", { x: 320, y: 280 });
  await placeComponentAt(page, "pmos", { x: 490, y: 280 });

  for (const [reference, masters] of [
    [
      "M1",
      [
        "nfet_03v3",
        "nfet_03v3_dss",
        "nfet_05v0",
        "nfet_06v0",
        "nfet_06v0_dss",
        "nfet_06v0_nvt",
        "nfet_10v0_asym",
      ],
    ],
    [
      "M2",
      [
        "pfet_03v3",
        "pfet_03v3_dss",
        "pfet_05v0",
        "pfet_06v0",
        "pfet_06v0_dss",
        "pfet_10v0_asym",
      ],
    ],
  ] as const) {
    await page.getByTestId("hit-" + reference).click();
    await openSelectionShelf(page);
    const model = page
      .getByRole("region", { name: "Canvas property code" })
      .getByRole("combobox", { name: "Target netlist options", exact: true });
    for (const master of masters)
      await expect(model.locator('option[value="' + master + '"]')).toHaveCount(
        1,
      );
    if (reference === "M2") {
      await model.selectOption("pfet_10v0_asym");
      await expect(model).toHaveValue("pfet_10v0_asym");
    }
  }

  panel = await showNetlistPanel(page);
  const process = panel.getByLabel("Netlist process");
  const read = async () =>
    parseProject(
      (await downloadBytes(page, "File", "Export Project File…")).toString(),
    );
  await process.selectOption("sg13g2");
  const changed = await read();
  const [inherited, explicit] = changed.documents[0]!.instances;
  expect(inherited?.netlist).toMatchObject({
    followGlobal: true,
    parameters: { l: "130n" },
  });
  expect(explicit?.netlist?.followGlobal).toBeUndefined();
  expect(explicit?.netlist?.parameters).toMatchObject({ w: "18u", l: "1.2u" });
  await page.keyboard.press("Control+z");
  await expect(process).toHaveValue("gf180mcu");
  await expect(page.getByTestId("hit-M2")).toBeVisible();
  await openProjectFile(page, serializeProject(await read()));
  panel = await showNetlistPanel(page);
  const reset = panel.getByRole("button", {
    name: "Follow global",
    exact: true,
  });
  await reset.click();
  await panel.getByRole("button", { name: "All PMOS" }).click();
  expect((await read()).documents[0]!.instances[1]?.netlist).toMatchObject({
    followGlobal: true,
    parameters: { w: "4u", l: "0.6u" },
  });
});

test("GF180 capacitor choices, inheritance, reset and reopen preserve exact masters", async ({
  page,
}) => {
  await openEditor(page);
  const panel = await showNetlistPanel(page);
  await panel.getByLabel("Netlist process").selectOption("gf180mcu");
  const target = panel.getByLabel("C netlist target");
  const baseline = "cap_mim_1f5ff";
  const changed = "cap_pmos_06v0_b";
  const pinned = "cap_mim_2f0_m5m6_noshield";
  await target.selectOption(baseline);
  await page.getByTestId("netlist-panel-toggle").click();

  const placeCapacitor = async (x: number, model: string) => {
    await clickCommand(page, "Edit", "Insert component… (I)");
    const picker = page.getByRole("dialog", { name: "Insert Component" });
    await picker.getByLabel("Component search").fill("capacitor");
    const select = picker.getByRole("combobox", { name: "Model", exact: true });
    const options = await select
      .locator("option")
      .evaluateAll((nodes) =>
        nodes.map((option) => (option as HTMLOptionElement).value),
      );
    expect(options.filter((value) => value.startsWith("cap_")).sort()).toEqual(
      Object.values(capacitorConditions.masters).flat().sort(),
    );
    await select.selectOption(model);
    await expect(
      picker.getByLabel("Model C_LENGTH", { exact: true }),
    ).toHaveValue("10u");
    await expect(
      picker.getByLabel("Model C_WIDTH", { exact: true }),
    ).toHaveValue("10u");
    if (model === pinned)
      await picker.getByLabel("Model C_WIDTH", { exact: true }).fill("7u");
    await picker.getByRole("button", { name: "Place with model" }).click();
    await page
      .getByTestId("schematic-canvas")
      .click({ position: { x, y: 250 } });
    await page.keyboard.press("Escape");
  };
  await placeCapacitor(300, "@global");
  await placeCapacitor(480, pinned);
  await placeComponentAt(page, "ground", { x: 300, y: 440 });
  const ground = await page
    .getByTestId(/^terminal-.*-0$/)
    .getAttribute("data-testid");
  await drawWire(page, "C1-1", "C2-1");
  await labelLastWire(page, "plate");
  await drawWire(page, "C1-2", "C2-2");
  await drawWire(page, "C1-2", ground!.slice("terminal-".length));

  const save = () => downloadBytes(page, "File", "Export Project File…");
  const bindings = async () => {
    const project = parseProject((await save()).toString());
    return project.documents[0]!.instances.filter(
      (part) => part.symbolId === "capacitor",
    ).map((part) => [part.reference, part.netlist] as const);
  };
  await showNetlistPanel(page);
  await target.selectOption(changed);
  let parts = Object.fromEntries(await bindings());
  expect(parts.C1).toMatchObject({
    followGlobal: true,
    parameters: { c_length: "10u" },
  });
  expect(parts.C2?.followGlobal).toBeUndefined();
  expect(parts.C2?.parameters.c_width).toBe("7u");
  expect(await copyNetlistText(page, "spice")).toMatch(
    /plate VSS cap_pmos_06v0_b c_length=10u c_width=10u/iu,
  );
  await page.getByTestId("draw-tool-undo").click();
  await expect(target).toHaveValue(baseline);
  await target.selectOption(changed);
  await panel.getByRole("button", { name: "Follow global" }).click();
  await panel.getByRole("button", { name: "All CAPACITOR" }).click();
  parts = Object.fromEntries(await bindings());
  expect(parts.C2).toMatchObject({
    followGlobal: true,
    parameters: { c_width: "7u" },
  });
  await page.getByTestId("draw-tool-undo").click();

  await openProjectFile(page, await save(), "gf180-capacitors.icm");
  for (const format of ["spice", "spectre"] as const) {
    const deck = (await copyNetlistText(page, format)).replace(/[()]/gu, "");
    expect(deck).toMatch(
      /plate VSS cap_pmos_06v0_b c_length=10u c_width=10u/iu,
    );
    expect(deck).toMatch(
      /plate VSS cap_mim_2f0_m5m6_noshield c_length=10u c_width=7u/iu,
    );
  }
});

test("opens and places a shipped GF180 device with the package host blocked", async ({
  page,
}) => {
  const models: string[] = [];
  const worker = /(?:ngspice|sg13g2)\.worker|\.(?:spice|osdi|wasm)(?:[?]|$)/u;
  page.on("request", (req) => {
    if (worker.test(req.url())) models.push(req.url());
  });
  await page.route(
    /^https:\/\/(?:[^/]+\.)?(?:github\.com|githubusercontent\.com)\//u,
    (route) => route.abort(),
  );
  await openEditor(page);
  const panel = await showNetlistPanel(page);
  await panel.getByLabel("Netlist process").selectOption("gf180mcu");
  await page.getByTestId("netlist-panel-toggle").click();
  await place(page, "nmos", "nfet_03v3", 310, 395, ["W", "8u"]);
  expect(models).toEqual([]);
});
