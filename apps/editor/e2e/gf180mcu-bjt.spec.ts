import { parseProject, serializeProject } from "@icm/project-protocol";
import { test, expect } from "@playwright/test";
import {
  downloadBytes,
  openEditor,
  openProjectFile,
  showNetlistPanel,
} from "./editor-fixtures.js";
import {
  openSelectionShelf,
  placeComponent,
} from "./manual-editor-fixtures.js";

const narrow = "npn_00p54x02p00";
const wide = "npn_05p00x05p00";

test("GF180 bipolar model choices persist explicit selection, global change, undo and reset", async ({
  page,
}) => {
  await openEditor(page);
  const panel = await showNetlistPanel(page);
  await panel.getByLabel("Netlist process").selectOption("gf180mcu");
  const npn = panel.getByLabel(/^NPN netlist target$/i);
  const pnp = panel.getByLabel(/^PNP netlist target$/i);
  await expect(npn).toHaveValue(narrow);
  await expect(pnp).toHaveValue("pnp_05p00x00p42");
  const gf180Options = async (field: typeof npn) =>
    field
      .locator("option")
      .evaluateAll((options) =>
        options
          .map((option) => (option as HTMLOptionElement).value)
          .filter((value) => /^(npn|pnp)_\d{2}p\d{2}x/u.test(value)),
      );
  expect((await gf180Options(npn)).sort()).toEqual([
    narrow,
    "npn_00p54x04p00",
    "npn_00p54x08p00",
    "npn_00p54x16p00",
    wide,
    "npn_10p00x10p00",
  ]);
  expect((await gf180Options(pnp)).sort()).toEqual([
    "pnp_05p00x00p42",
    "pnp_05p00x05p00",
    "pnp_10p00x00p42",
    "pnp_10p00x10p00",
  ]);
  await page.getByTestId("netlist-panel-toggle").click();
  await placeComponent(page, "npn", { x: 310, y: 220 });
  await placeComponent(page, "npn", { x: 480, y: 220 });
  await page.getByTestId("hit-Q2").click();
  await openSelectionShelf(page);
  const target = page.getByRole("combobox", {
    name: "Target netlist options",
    exact: true,
  });
  await target.selectOption(narrow);
  await expect(target).toHaveValue(narrow);
  await expect(page.getByLabel("Substrate Net", { exact: true })).toBeVisible();

  await showNetlistPanel(page);
  const snapshot = async () =>
    parseProject(
      (await downloadBytes(page, "File", "Export Project File…")).toString(),
    );
  const expectModels = async (
    follower: string,
    override: string,
    follows: boolean,
  ) => {
    const project = await snapshot();
    const document = project.documents.find(
      (item) => item.id === project.topDocumentId,
    )!;
    const entries = ["Q1", "Q2"].map((reference) => {
      const instance = document.instances.find(
        (item) => item.reference === reference,
      )!;
      const binding = instance.netlist?.binding;
      const definition =
        binding?.kind === "external-subcircuit" &&
        project.externalSubcircuitDefinitions.find(
          (item) => item.id === binding.definitionId,
        );
      return [
        definition && definition.name,
        instance.netlist?.followGlobal === true,
      ];
    });
    expect(entries).toEqual([
      [follower, true],
      [override, follows],
    ]);
  };
  await npn.selectOption(wide);
  await expectModels(wide, narrow, false);
  await page.keyboard.press("Control+z");
  await expect(npn).toHaveValue(narrow);
  await expectModels(narrow, narrow, false);
  await npn.selectOption(wide);
  await panel.getByRole("button", { name: "Follow global" }).click();
  await panel.getByRole("button", { name: "All NPN", exact: true }).click();
  await expectModels(wide, wide, true);
  await openProjectFile(
    page,
    serializeProject(await snapshot()),
    "gf180-bipolar.icproj.json",
  );
  await expectModels(wide, wide, true);
});
