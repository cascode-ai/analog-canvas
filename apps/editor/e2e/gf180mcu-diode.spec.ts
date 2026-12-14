import { expect, test } from "@playwright/test";
import { parseProject } from "@icm/project-protocol";
import {
  clickCommand,
  copyNetlistText,
  downloadBytes,
  openEditor,
  openProjectFile,
  setComponentCodeField,
  showNetlistPanel,
} from "./editor-fixtures.js";
import { drawWire } from "./canvas-fixtures.js";
import {
  placeComponent,
  openSelectionShelf,
} from "./manual-editor-fixtures.js";

test("GF180 diode global selection updates inheriting instances and retains explicit choices on reopen", async ({
  page,
}) => {
  await openEditor(page);
  const panel = await showNetlistPanel(page);
  await panel.getByLabel("Netlist process").selectOption("gf180mcu");
  const process = panel.getByLabel("Netlist process");
  const changeGlobal = async (target: string) => {
    await clickCommand(page, "Netlist", "Netlist Settings…");
    const editor = page.getByLabel("Netlist configuration JSON");
    const config = JSON.parse(await editor.inputValue());
    config.profiles.gf180mcu.devices.diode.target = target;
    await editor.fill(JSON.stringify(config));
    await page.getByTestId("netlist-panel-toggle").click();
    await expect(process).toBeVisible();
  };
  await placeComponent(page, "diode", { x: 380, y: 155 });
  await placeComponent(page, "diode", { x: 380, y: 280 });
  await placeComponent(page, "schottky-diode", { x: 380, y: 405 });
  await drawWire(page, "D1-A", "D2-A");
  await drawWire(page, "D2-A", "D3-A");
  await drawWire(page, "D1-K", "D2-K");
  await drawWire(page, "D2-K", "D3-K");
  await page.getByTestId("hit-D2").click();
  await openSelectionShelf(page);
  await setComponentCodeField(page, "parameters.area", "4p");
  const model = page.getByRole("combobox", {
    name: "Target netlist options",
    exact: true,
  });
  await model.selectOption("diode_nd2ps_03v3");
  const saved = () => downloadBytes(page, "File", "Export Project File…");
  const expectModels = async (targets: string[]) => {
    const project = parseProject((await saved()).toString());
    const masters = new Map(
      project.externalSubcircuitDefinitions.map((d) => [d.id, d.name]),
    );
    expect(
      project.documents[0]!.instances.map((item) => {
        const binding = item.netlist?.binding;
        return binding?.kind === "external-subcircuit"
          ? masters.get(binding.definitionId)
          : undefined;
      }),
    ).toEqual(targets);
    return project;
  };
  const nominal = ["diode_nd2ps_03v3", "diode_nd2ps_03v3", "sc_diode"];
  const changed = ["diode_pd2nw_06v0", "diode_nd2ps_03v3", "sc_diode"];
  await changeGlobal("diode_pd2nw_06v0");
  const switched = await expectModels(changed);
  expect(switched.documents[0]?.instances[0]?.netlist?.followGlobal).toBe(true);
  expect(switched.documents[0]?.instances[1]?.netlist).toMatchObject({
    parameters: { area: "4p" },
  });
  expect(
    switched.documents[0]?.instances[1]?.netlist?.followGlobal,
  ).toBeUndefined();
  await page.keyboard.press("Control+z");
  await expectModels(nominal);
  await changeGlobal("diode_pd2nw_06v0");
  await openProjectFile(page, await saved(), "gf180-diodes.icm");
  await expectModels(changed);
  await page.getByTestId("hit-D2").click();
  await openSelectionShelf(page);
  await model.selectOption("@global");
  await expectModels(["diode_pd2nw_06v0", "diode_pd2nw_06v0", "sc_diode"]);
  for (const format of ["spice", "spectre"] as const) {
    const deck = await copyNetlistText(page, format);
    for (const [index, master] of [
      "diode_pd2nw_06v0",
      "diode_pd2nw_06v0",
      "sc_diode",
    ].entries())
      expect(deck).toMatch(
        new RegExp("^D" + (index + 1) + " .* " + master + " area=", "m"),
      );
  }
});
