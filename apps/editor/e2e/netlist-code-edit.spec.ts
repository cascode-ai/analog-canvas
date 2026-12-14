import { test, expect, type Locator, type Page } from "@playwright/test";
import { createEmptyProject, createRoutePath } from "@icm/model";
import {
  clickCommand,
  downloadBytes,
  expectStatus,
  exportedProject,
  openProjectFile,
  renameProject,
  parseSavedProject,
  openEditor,
  openMenu,
  openProject,
  readDocumentStyleCode,
  showNetlistPanel,
} from "./editor-fixtures.js";
import { clickRoute, placedInstance } from "./canvas-fixtures.js";
import { openSelectionShelf } from "./manual-editor-fixtures.js";
import { lineEndKey } from "./helpers/keys";

function fixture() {
  const project = createEmptyProject("netlist-edit", "Editable netlist");
  const document = project.documents[0]!;
  // This imported fixture represents a drawing saved before the new-label
  // defaults existed. Tests that exercise the new defaults start in the
  // Editor instead of importing this compatibility fixture.
  delete document.presentation.labelSubscriptAfterFirst;
  delete document.presentation.labelSubscriptItalic;
  for (const [index, id] of ["R1", "R2"].entries()) {
    document.instances.push({
      ...placedInstance(id, "resistor", 200 + index * 160, 200),
      reference: id,
      netlist: {
        binding: { kind: "primitive", deviceClass: "resistor" },
        parameters: { value: "10k" },
      },
    });
    document.annotations.push({
      id: `label-${id}`,
      kind: "instance-label",
      binding: { kind: "instance-reference", instanceId: id },
      anchor: {
        kind: "object",
        objectId: id,
        localOffset: { x: 0, y: -30 },
        fallbackPosition: { x: 200 + index * 160, y: 170 },
      },
      alignment: "middle",
      rotation: 0,
      locked: false,
    });
  }
  for (const pinName of ["1", "2"])
    document.nets.push({
      id: `net-${pinName}`,
      terminals: ["R1", "R2"].map((instanceId) => ({ instanceId, pinName })),
    });
  return project;
}
function mosFixture(supplies: readonly string[] = ["AVDD", "DVDD"]) {
  const project = createEmptyProject("bulk-netlist", "MOS body netlist", "dut");
  const document = project.documents[0]!;
  document.netlist!.name = "dut";
  document.instances.push({
    ...placedInstance("M1", "pmos", 300, 200),
    symbolVariantId: "textbook-3terminal",
    reference: "M1",
    netlist: {
      binding: { kind: "model", deviceClass: "mos", name: "mosmod" },
      parameters: { w: "1u", l: "150n" },
    },
  });
  for (const [index, pinName] of ["D", "G", "S"].entries()) {
    const port = "port-" + pinName;
    document.instances.push(
      placedInstance(port, "port", 480, 130 + index * 60),
    );
    document.nets.push({
      id: pinName,
      terminals: [
        { instanceId: "M1", pinName },
        { instanceId: port, pinName: "P" },
      ],
    });
    document.netlist!.terminals.push({
      id: pinName,
      name: pinName,
      netId: pinName,
      direction: "passive",
      interfaceInstanceIds: [port],
    });
  }
  for (const [index, name] of supplies.entries()) {
    const netId = "net-" + name;
    document.instances.push(
      placedInstance(name, "vdd-port", 200 + index * 280, 60),
    );
    document.nets.push({
      id: netId,
      terminals: [{ instanceId: name, pinName: "P" }],
    });
    document.connectivityEvidence.push({
      id: "claim-" + name,
      kind: "name-claim",
      netId,
      name,
      scope: "global",
      powerDomain: "vdd",
      owner: { kind: "power-marker", objectId: name },
    });
  }
  if (supplies.includes("AVDD"))
    document.mosBulkDefaults = { pmosNetId: "net-AVDD" };
  return project;
}

const label = (page: Page) =>
  page.locator('[data-layer="annotations"] [data-object-id="label-R1"]');
const netlistAlert = (page: Page) =>
  page.getByRole("region", { name: "Live netlist" }).getByRole("alert");

/** Open the editor, wait until it is ready, then open this Project. */
async function openEditorOn(page: Page, project: object) {
  await openProject(page, project);
}

test("cross-probes individual node tokens in both dialects without changing the Project", async ({
  page,
}) => {
  const project = fixture();
  for (const [pinName, y] of [
    ["1", 100],
    ["2", 300],
  ] as const) {
    const netId = `net-${pinName}`;
    project.documents[0]!.routes.push(
      createRoutePath({
        id: `route-${pinName}`,
        netId,
        start: { kind: "terminal", instanceId: "R1", pinName },
        end: { kind: "terminal", instanceId: "R2", pinName },
        bends: [
          { x: 200, y },
          { x: 360, y },
        ],
        modes: ["manual", "manual", "manual"],
      }),
    );
  }
  await openEditorOn(page, project);
  const toggle = page.getByTestId("netlist-panel-toggle");
  if ((await toggle.getAttribute("aria-pressed")) === "true")
    await toggle.click();
  const before = await downloadBytes(page, "File", "Export Project File…");
  const code = page.getByLabel("Netlist code", { exact: true });
  const card = code.locator(".cm-line").filter({ hasText: /^R1 /u });
  const overlay = page.getByTestId("net-highlight-overlay");
  const clickGlyph = async (token: string, fraction: number, index = 0) => {
    const point = await card.evaluate(
      (line, { token, fraction, index }) => {
        let offset = line.textContent!.indexOf(token);
        if (offset < 0) throw new Error(`Missing node ${token}`);
        offset += index;
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          const length = text.textContent!.length;
          if (offset >= length) {
            offset -= length;
            continue;
          }
          const range = document.createRange();
          range.setStart(text, offset);
          range.setEnd(text, offset + 1);
          const bounds = range.getBoundingClientRect();
          return {
            x: bounds.x + bounds.width * fraction,
            y: bounds.y + bounds.height / 2,
          };
        }
        throw new Error("Could not locate printed node");
      },
      { token, fraction, index },
    );
    await page.mouse.click(point.x, point.y);
  };
  const format = page.getByLabel("Netlist format", { exact: true });
  for (const dialect of ["spice", "spectre"] as const) {
    await showNetlistPanel(page);
    await format.selectOption(dialect);
    await expect(card).toContainText(
      dialect === "spice" ? "R1 net0 net1" : "R1 (net0 net1)",
    );
    const beforeDeck = await downloadBytes(page, "File", "Export Netlist");
    await clickGlyph("net0", 0.75);
    await expect(overlay).toHaveAttribute("data-net-id", "net-1");
    await clickGlyph("net1", 0.75, 3);
    await expect(overlay).toHaveAttribute("data-net-id", "net-2");
    if (dialect === "spectre") {
      await clickGlyph(")", 0.25);
      await expect(overlay).toHaveCount(0);
    }
    await clickRoute(page, "route-1", 0.5, 1);
    const marks = code.locator(".cm-netlist-node-highlight");
    await expect(marks).toHaveText(["net0", "net0"]);
    await toggle.click();
    const afterDeck = await downloadBytes(page, "File", "Export Netlist");
    expect(afterDeck).toEqual(beforeDeck);
  }
  const after = await downloadBytes(page, "File", "Export Project File…");
  expect(after).toEqual(before);
  await showNetlistPanel(page);
  const originalText = await code.innerText();
  await code.fill(`invalid draft\n${originalText}`);
  await clickGlyph("net1", 0.25);
  await expect(overlay).toHaveCount(0);
  await expect(code.locator(".cm-netlist-node-highlight")).toHaveCount(0);
});

test("selects an export entry independently of saved Top and edits only that Cell", async ({
  page,
}) => {
  const project = fixture();
  const child = structuredClone(project.documents[0]!);
  child.id = "child";
  child.name = "Child";
  child.netlist!.name = "Child";
  for (const instance of child.instances)
    instance.netlist!.parameters.value = "20k";
  project.documents.push(child);
  await openEditorOn(page, project);
  const code = page.getByLabel("Netlist code", { exact: true });
  const entry = page.getByLabel("Netlist entry Cell", { exact: true });
  await expect(code).toContainText("10k");
  await entry.selectOption("child");
  await expect(code).toContainText("20k");
  await expect(code).not.toContainText("10k");
  await expect(page.getByTestId("active-document-id")).toHaveText(
    project.topDocumentId,
  );
  await expect(page.getByTestId("copy-netlist-panel")).toBeEnabled();
  await code.fill((await code.innerText()).replace("20k", "30k"));
  await code.press("Enter");
  await expect(entry).toBeEnabled();
  const saved = await exportedProject(page);
  expect(saved.topDocumentId).toBe(project.topDocumentId);
  expect(saved.documents[0].instances[0].netlist.parameters.value).toBe("10k");
  expect(saved.documents[1].instances[0].netlist.parameters.value).toBe("30k");
  await entry.selectOption("");
  await expect(code).toContainText("10k");
  await expect(code).not.toContainText("30k");
});

test("placement presets and output format stay independent of existing calls", async ({
  page,
}) => {
  await openEditor(
    page,
    "/editor?example=current-mirror-loaded-differential-pair",
  );
  const code = page.getByLabel("Netlist code", { exact: true });
  await expect(code).toContainText("sky130_fd_pr__nfet_01v8");
  const original = await code.innerText();
  const process = page.getByLabel("Netlist process", { exact: true });
  const format = page.getByLabel("Netlist format", { exact: true });
  await process.selectOption("abstract");
  await expect(code).toHaveText(original, { useInnerText: true });
  await process.selectOption("sky130");
  await page
    .getByLabel("NMOS netlist target", { exact: true })
    .selectOption("sky130_fd_pr__nfet_01v8_lvt");
  await expect(code).toHaveText(original, { useInnerText: true });
  const saved = await exportedProject(page);
  expect(
    saved.externalSubcircuitDefinitions.map(
      ({ name }: { name: string }) => name,
    ),
  ).not.toContain("sky130_fd_pr__nfet_01v8_lvt");

  await format.selectOption("spectre");
  await expect(code).toContainText("simulator lang=spectre");
  await expect(code).toContainText("sky130_fd_pr__nfet_01v8");
  await clickCommand(page, "Netlist", "Netlist Settings…");
  const configuration = page.getByLabel("Netlist configuration JSON");
  const preferences = JSON.parse(await configuration.inputValue());
  preferences.format = "spice";
  preferences.selected = "abstract";
  await configuration.fill(JSON.stringify(preferences));
  await page.getByTestId("netlist-panel-toggle").click();
  await expect(process).toHaveValue("abstract");
  await expect(code).toHaveText(original, { useInnerText: true });
  await page.getByRole("button", { name: "Default", exact: true }).click();
  await expect(process).toHaveValue("sky130");
  await expect(format).toHaveValue("spice");
  await expect(code).toHaveText(original, { useInnerText: true });
});

test("a long NPN model selector stays inside a 320px Netlist dock", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("icm.properties-panel-width.v1", "320"),
  );
  await openEditor(page);
  const panel = await showNetlistPanel(page);
  await panel.getByLabel("Netlist process").selectOption("sky130");
  const npn = panel.getByLabel("NPN netlist target");
  await npn.selectOption("sky130_fd_pr__npn_05v5_W1p00L1p00");
  const [dock, select] = await Promise.all([
    page.locator(".project-tool-dock").boundingBox(),
    npn.boundingBox(),
  ]);
  expect(dock!.width).toBeCloseTo(320, 0);
  expect(select!.x + select!.width).toBeLessThanOrEqual(dock!.x + dock!.width);
});

test("explicit inspectors yield to Netlist for a replacement while ordinary edits preserve the panel choice", async ({
  page,
}) => {
  await openEditorOn(page, fixture());
  await page.getByTestId("hit-R1").dblclick();
  await expect(
    page.getByRole("complementary", { name: "Properties", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Editable Canvas property code")).toContainText(
    '"netlistName": "R1"',
  );
  await page.getByTestId("netlist-panel-toggle").click();
  await expect(page.getByLabel("Netlist code", { exact: true })).toBeVisible();
  await page.getByTestId("statusbar-issues").click();
  await expect(
    page.getByRole("region", { name: "Project diagnostics" }),
  ).toBeVisible();
  const code = page.getByLabel("Netlist code", { exact: true });
  await expect(code).toHaveCount(0);

  // Opening a different Project deliberately returns to its live Netlist,
  // regardless of the inspector the previous Project left open. The opened
  // file was never saved, so replacing it asks first (#2147).
  await openProjectFile(page, fixture());
  await page
    .getByRole("dialog", { name: "Unsaved changes" })
    .getByRole("button", { name: "Continue without saving" })
    .click();
  await expect(code).toBeVisible();
  await expect(code).toContainText("R2");

  // An ordinary edit respects the workspace the reader explicitly chose.
  await page.getByTestId("netlist-panel-toggle").click();
  await renameProject(page, "Changed circuit name");
  await expect(page.getByTestId("project-name")).toHaveText(
    "Changed circuit name",
  );
  await expect(code).toHaveCount(0);
});

test("lists every netlist issue and shows the one clicked on the canvas", async ({
  page,
}) => {
  // Parts no netlist can describe; the panel used to name only the first.
  const project = createEmptyProject("netlist-issues", "Netlist issues");
  for (const [index, id] of ["D1", "D2"].entries())
    project.documents[0]!.instances.push({
      ...placedInstance(id, "unit-delay", 200 + index * 200, 200),
      reference: id,
    });
  await openEditorOn(page, project);
  const list = page.getByTestId("netlist-issues");
  const issues = page.getByTestId("netlist-issue");
  await expect(list).toContainText("2 issues");
  await expect(issues.nth(1)).toContainText("D2");
  await issues.nth(1).click();
  const halo = page.getByTestId("selection-halo-selected");
  await expect(halo.locator('[data-object-id="D2"]')).toBeVisible();
  await expect(halo.locator('[data-object-id="D1"]')).toHaveCount(0);
  // The list stays in the dock, one click from the next finding.
  await expect(list).toBeVisible();
  await expectStatus(
    page,
    "Netlist: Symbol unit-delay has no reviewed netlist definition",
  );
});

test("opens editable netlist by default, links cards and parts both ways, and synchronizes names and values with undo", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openEditor(page);
  await expect(page.getByTestId("netlist-panel-toggle")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await openProjectFile(page, fixture());
  const code = page.getByLabel("Netlist code", { exact: true });
  await expect(code).toHaveAttribute("contenteditable", "true");
  await expect(code).toContainText("R1");
  const halo = page.getByTestId("selection-halo-selected");
  const lit = code.locator(".cm-code-highlight");
  await expect(lit).toHaveCount(0);
  // Netlist to canvas: the card under the cursor lights its part, and only it.
  await code.locator(".cm-line").filter({ hasText: /^R1 /u }).click();
  await expect(halo.locator('[data-object-id="R1"]')).toBeVisible();
  await expect(halo.locator('[data-object-id="R2"]')).toHaveCount(0);
  await code.locator(".cm-line").filter({ hasText: /^R2 /u }).click();
  await expect(halo.locator('[data-object-id="R2"]')).toBeVisible();
  await expect(halo.locator('[data-object-id="R1"]')).toHaveCount(0);
  await code
    .locator(".cm-line")
    .filter({ hasText: /subckt/u })
    .click();
  await expect(halo).toHaveCount(0);
  // Canvas to netlist: the picked part's card lights, and only it.
  await page.getByTestId("hit-R2").click();
  await expect(lit.filter({ hasText: /^R2 /u })).toHaveCount(1);
  await expect(lit.filter({ hasText: /^R1 /u })).toHaveCount(0);
  // The clicked card's part lights beside the pick.
  await code.locator(".cm-line").filter({ hasText: /^R1 /u }).click();
  await expect(halo.locator('[data-object-id="R1"]')).toBeVisible();
  await expect(lit.filter({ hasText: /^R1 /u })).toHaveCount(1);
  // A new pick on the canvas takes over from the cursor's part.
  await page.getByTestId("hit-R1").click();
  await expect(halo.locator('[data-object-id="R2"]')).toHaveCount(0);
  await expect(lit.filter({ hasText: /^R1 /u })).toHaveCount(1);
  await expect(lit.filter({ hasText: /^R2 /u })).toHaveCount(0);
  const initial = await code.innerText();
  await code.fill(initial.replace("R1 ", "R_load ").replace("10k", "22k"));
  await code.press("Enter");
  await expect(label(page)).toContainText("Rload");
  const saved = await exportedProject(page);
  const instance = saved.documents[0].instances.find(
    (item: { id: string }) => item.id === "R1",
  );
  expect(instance.reference).toBe("R_load");
  expect(instance.netlist.parameters.value).toBe("22k");
  expect(instance.placement).toEqual(
    fixture().documents[0]!.instances[0]!.placement,
  );
  await page.getByTestId("draw-tool-undo").click();
  await expect(label(page)).toContainText("R1");
  await expect(code).toContainText("10k");
  await page.getByTestId("draw-tool-redo").click();
  await expect(label(page)).toContainText("Rload");
  await page.getByLabel("Netlist format").selectOption("spectre");
  await expect(code).toContainText("simulator lang=spectre");
  await code.fill((await code.innerText()).replace("R_load ", "R_final "));
  await code.press("Enter");
  await expect(label(page)).toContainText("Rfinal");
  expect(errors).toEqual([]);
});

test("rejects duplicate names atomically, retains a draft when the canvas changes, and discards a draft only on request", async ({
  page,
}) => {
  await openEditorOn(page, fixture());
  const code = page.getByLabel("Netlist code", { exact: true });
  await expect(code).toContainText("R1");
  await code.fill((await code.innerText()).replace("R1 ", "R2 "));
  await code.press("Enter");
  await expect(netlistAlert(page)).toContainText("Edit rejected");
  await expect(label(page)).toContainText("R1");
  await page.getByTestId("annotation-hit-label-R1").dblclick();
  await page
    .getByRole("textbox", { name: "Canvas text editor" })
    .fill("R_canvas");
  await page.getByRole("button", { name: "Apply text changes" }).click();
  await expect(netlistAlert(page)).toContainText("canvas or Agent changed");
  await expect(code).not.toContainText("R_canvas");
  const discard = page.getByRole("button", {
    name: "Discard draft",
    exact: true,
  });
  await discard.click();
  await expect(code).toContainText("R_canvas");

  const alert = netlistAlert(page);
  const refresh = page.getByRole("button", { name: "Refresh netlist" });
  await expect(code).toContainText("R2 ");
  const generated = await code.innerText();
  // Deleting a card never reaches the circuit ...
  await code.fill(
    generated
      .split("\n")
      .filter((line) => !/^R2\s/u.test(line))
      .join("\n"),
  );
  await expect(alert).toContainText("Discard the draft");
  await expect(page.getByTestId("active-instance-count")).toHaveText("2");
  await refresh.click();
  await expect(alert).toContainText("Discard the draft");
  await expect(code).not.toContainText("R2 ");
  await discard.click();
  await expect(code).toContainText("R2 ");
  // Adding a card is no different: only the drawing adds parts.
  await code.fill(`${generated.trimEnd()}\nR9 a b 1k\n`);
  await expect(alert).toContainText("Discard the draft");
  await discard.click();
  await expect(alert).toHaveCount(0);
  await expect(code).not.toContainText("R9");
  await expect(page.getByTestId("active-instance-count")).toHaveText("2");
});

for (const format of ["spice", "spectre"] as const) {
  test(
    "keeps rejected node edits out of every " +
      format +
      " export and preserves the draft on refresh",
    async ({ page }) => {
      await openEditorOn(page, mosFixture());
      const panel = await showNetlistPanel(page);
      await panel.getByLabel("Netlist format").selectOption(format);
      const editor = panel.getByLabel("Netlist code", { exact: true });
      const originalBody = /M1 .* AVDD\)? mosmod .*w=1u/u;
      const editedBody = /M1 .* DVDD\)? mosmod .*w=2u/u;
      await expect(editor).toContainText(originalBody);
      const original = await editor.innerText();
      await editor.fill(
        original
          .replace(/(^M1 .* )AVDD(\)? mosmod)/mu, "$1DVDD$2")
          .replace("w=1u", "w=2u"),
      );
      await editor.press("Enter");
      await expect(
        panel.getByRole("alert").filter({ hasText: "Discard the draft" }),
      ).toBeVisible();
      await expect(panel.getByTestId("copy-netlist-panel")).toBeDisabled();

      await page
        .context()
        .grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.evaluate(() =>
        navigator.clipboard.writeText("clipboard sentinel"),
      );
      await clickCommand(page, "Netlist", "Copy Netlist");
      await expectStatus(
        page,
        "Apply or discard the Netlist draft before export",
      );
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        "clipboard sentinel",
      );
      let downloads = 0;
      page.on("download", () => downloads++);
      await clickCommand(page, "File", "Export Netlist");
      await expectStatus(
        page,
        "Apply or discard the Netlist draft before export",
      );
      expect(downloads).toBe(0);

      await panel.getByRole("button", { name: "Refresh netlist" }).click();
      await expect(editor).toContainText(editedBody);
      await panel.getByRole("button", { name: "Discard draft" }).click();
      await expect(editor).toContainText(originalBody);
      await editor.fill(original.replace("w=1u", "w=2u"));
      await editor.press("Enter");
      await expect(panel.getByTestId("copy-netlist-panel")).toBeEnabled();
      const bytes = await downloadBytes(page, "File", "Export Netlist");
      expect(bytes.toString()).toMatch(/M1 .* AVDD\)? mosmod .*w=2u/u);
    },
  );
}

test("retains a valid pending draft when Refresh receives focus", async ({
  page,
}) => {
  await openEditorOn(page, mosFixture());
  const panel = await showNetlistPanel(page);
  const editor = panel.getByLabel("Netlist code", { exact: true });
  await expect(editor).toContainText("w=1u");
  await editor.fill((await editor.innerText()).replace("w=1u", "w=2u"));
  await panel.getByRole("button", { name: "Refresh netlist" }).click();
  await expect(editor).toContainText("w=2u");
  await expect(panel.getByTestId("copy-netlist-panel")).toBeDisabled();
  const saved = await exportedProject(page);
  expect(
    saved.documents[0].instances.find(({ id }: { id: string }) => id === "M1")
      .netlist.parameters.w,
  ).toBe("1u");
  await panel.getByRole("button", { name: "Apply netlist edits" }).click();
  await expect(panel.getByTestId("copy-netlist-panel")).toBeEnabled();
  const bytes = await downloadBytes(page, "File", "Export Netlist");
  expect(bytes.toString()).toContain("w=2u");
});

test("shows explicit AVDD and an independent VDD as distinct PMOS choices", async ({
  page,
}) => {
  const project = mosFixture(["AVDD"]);
  const document = project.documents[0]!;
  document.nets.push({ id: "net-VDD", terminals: [] });
  document.annotations.push({
    id: "local-vdd-label",
    kind: "net-label",
    netId: "net-VDD",
    binding: { kind: "net-name", netId: "net-VDD" },
    anchor: { kind: "free", position: { x: 620, y: 180 } },
    alignment: "middle",
    rotation: 0,
    locked: false,
  });
  document.connectivityEvidence.push({
    id: "local-vdd-claim",
    kind: "name-claim",
    netId: "net-VDD",
    name: "VDD",
    scope: "local",
    owner: { kind: "net-label", annotationId: "local-vdd-label" },
  });
  await openEditorOn(page, project);
  await showNetlistPanel(page);
  const editor = page.getByLabel("Netlist code", { exact: true });
  await expect(editor).toContainText(/M1 .* AVDD mosmod/u);
  expect(JSON.parse(await readDocumentStyleCode(page)).bulkDefaults.pmos).toBe(
    "AVDD",
  );
  await page.getByRole("button", { name: "Show PMOS previews" }).click();
  const choices = page
    .getByRole("listbox", { name: "PMOS previews" })
    .getByRole("option");
  const named = (name: string) =>
    choices.filter({
      has: page
        .locator(".cm-property-preview-option-label")
        .getByText(name, { exact: true }),
    });
  await expect(named("AVDD")).toHaveAttribute("aria-selected", "true");
  await expect(named("VDD")).toHaveCount(1);
  await named("VDD").click();
  await showNetlistPanel(page);
  await expect(editor).toContainText(/M1 .* VDD mosmod/u);
});

test("Bulk identifies the VDD connection introduced by netlist export", async ({
  page,
}) => {
  await openEditorOn(page, mosFixture([]));
  await showNetlistPanel(page);
  const editor = page.getByLabel("Netlist code", { exact: true });
  await expect(editor).toContainText(".subckt dut VDD");
  await expect(editor).toContainText(/M1 .* VDD mosmod/u);
  await page.getByTestId("hit-M1").click();
  await openSelectionShelf(page);
  const bulk = page.getByLabel("MOS bulk connection", { exact: true });
  await expect(bulk.locator(".mos-bulk-status")).toHaveText("VDD");
  await expect(bulk).toContainText("Added on export");
});

test("Set body Net ties M1's body to a Net by name and returns it to the Cell default", async ({
  page,
}) => {
  await openEditorOn(page, mosFixture());
  const bulk = page.getByLabel("MOS bulk connection", { exact: true });
  const choose = async (label: string) => {
    await page.getByTestId("hit-M1").click();
    await openSelectionShelf(page);
    await bulk
      .getByRole("combobox", { name: "Set body Net" })
      .selectOption({ label });
  };
  const printed = async (node: string) => {
    await showNetlistPanel(page);
    await expect(
      page.getByLabel("Netlist code", { exact: true }),
    ).toContainText(new RegExp(`M1 D G S ${node} mosmod`, "u"));
  };
  await choose("DVDD");
  await expect(bulk.locator(".mos-bulk-status")).toHaveText("DVDD");
  await expect(bulk).toHaveAttribute("data-state", "instance-override");
  await printed("DVDD");
  await choose("Cell default · AVDD");
  await expect(bulk.locator(".mos-bulk-status")).toHaveText("AVDD");
  await expect(bulk).toHaveAttribute("data-state", "cell-default");
  await printed("AVDD");
});

test("an imported M1 explains why its authored Bulk 0 is printed as VSS", async ({
  page,
}) => {
  await openEditor(page);
  await openMenu(page, "File");
  await page.getByTestId("spice-files").setInputFiles({
    name: "bulk-ground.spi",
    mimeType: "text/plain",
    buffer: Buffer.from(
      [
        "* MOS Bulk with an imported ground node",
        ".subckt stage D G S",
        "M1 D G S 0 nmos w=1u l=1u",
        ".ends stage",
        ".model nmos nmos",
        ".end",
        "",
      ].join("\n"),
    ),
  });
  await expectStatus(page, "Imported 1 Document");
  const bulk = page.getByLabel("MOS bulk connection", { exact: true });
  for (const format of ["spice", "spectre"] as const) {
    const panel = await showNetlistPanel(page);
    await panel.getByLabel("Netlist format").selectOption(format);
    await expect(
      panel.getByLabel("Netlist code", { exact: true }),
    ).toContainText(/M1 \(?D G S VSS\)? nmos/u);
    await page.getByTestId("hit-M1").click();
    await openSelectionShelf(page);
    await expect(bulk.locator(".mos-bulk-status")).toHaveText("0 → VSS");
    await expect(bulk).toContainText("Cell default");
  }
});

test("Bulk maps physical ground to the printed node beside an independent VSS", async ({
  page,
}) => {
  const project = mosFixture([]);
  const document = project.documents[0]!;
  document.instances[0]!.symbolId = "nmos";
  document.nets.push({
    id: "net-0",
    terminals: [{ instanceId: "ground", pinName: "0" }],
  });
  document.instances.push(placedInstance("ground", "ground", 200, 280));
  document.connectivityEvidence.push({
    id: "claim-ground",
    kind: "name-claim",
    netId: "net-0",
    name: "0",
    scope: "global",
    powerDomain: "ground",
    owner: { kind: "power-marker", objectId: "ground" },
  });
  document.netlist!.terminals.find(({ id }) => id === "S")!.name = "VSS";
  document.mosBulkDefaults = { nmosNetId: "net-0" };
  await openEditorOn(page, project);
  const bulk = page.getByLabel("MOS bulk connection", { exact: true });
  for (const format of ["spice", "spectre"] as const) {
    const panel = await showNetlistPanel(page);
    await panel.getByLabel("Netlist format").selectOption(format);
    const code = panel.getByLabel("Netlist code", { exact: true });
    await expect(code).toContainText(/M1 .*VSS GND\)? mosmod/u);
    await page.getByTestId("hit-M1").click();
    await openSelectionShelf(page);
    await expect(bulk.locator(".mos-bulk-status")).toHaveText("0 → GND");
    await expect(bulk).toContainText("Cell default");
  }
});

async function clickPrintedNode(page: Page, card: Locator, token: string) {
  const point = await card.evaluate((line, name) => {
    let offset = line.textContent!.indexOf(name) + 1;
    if (offset === 0) throw new Error(`Missing node ${name}`);
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const length = text.textContent!.length;
      if (offset >= length) {
        offset -= length;
        continue;
      }
      const range = document.createRange();
      range.setStart(text, offset);
      range.setEnd(text, offset + 1);
      const box = range.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }
    throw new Error(`Missing bounds for ${name}`);
  }, token);
  await page.mouse.click(point.x, point.y);
}

test("reconnects M1.B from a node action and writes the same connection in both dialects", async ({
  page,
  browser,
}) => {
  await openEditorOn(page, mosFixture());
  const panel = await showNetlistPanel(page);
  const editor = panel.getByLabel("Netlist code", { exact: true });
  const card = editor.locator(".cm-line").filter({ hasText: /^M1 /u });
  await expect(card).toHaveText(/M1 D G S AVDD mosmod/u);
  await clickPrintedNode(page, card, "AVDD");
  await panel.getByRole("button", { name: "Rename Net…", exact: true }).click();
  const format = panel.getByLabel("Netlist format");
  await format.selectOption("spectre");
  await expect(
    panel.getByText("The circuit or netlist changed. Select the node again."),
  ).toBeVisible();
  await expect(
    panel.getByRole("textbox", { name: "New Net name" }),
  ).toHaveCount(0);
  await expect(card).toHaveText(/M1 \(D G S AVDD\) mosmod/u);
  await format.selectOption("spice");
  await clickPrintedNode(page, card, "AVDD");
  await panel
    .getByRole("combobox", { name: "Reconnect M1.B", exact: true })
    .selectOption("net-DVDD");
  expect(
    await panel.getByLabel("Netlist node").getByRole("alert").allTextContents(),
  ).toEqual([]);
  await expect(card).toHaveText(/M1 D G S DVDD mosmod/u);
  const bytes = await downloadBytes(page, "File", "Export Project File…");
  const saved = parseSavedProject(bytes.toString());
  expect(saved.documents[0].mosBulkDefaults).toEqual({ pmosNetId: "net-AVDD" });
  expect(saved.documents[0].routes).toEqual([]);
  expect(saved.documents[0].instances[0].mosBulkBinding).toEqual({
    origin: "instance-override",
    netId: "net-DVDD",
  });
  await page.getByTestId("draw-tool-undo").click();
  await expect(card).toHaveText(/M1 D G S AVDD mosmod/u);
  const reopened = await browser.newPage({
    baseURL: new URL(page.url()).origin,
  });
  try {
    await openProject(reopened, bytes, "reconnected.icproj.json");
    const reopenedPanel = await showNetlistPanel(reopened);
    await reopenedPanel.getByLabel("Netlist format").selectOption("spectre");
    await expect(
      reopenedPanel.getByLabel("Netlist code", { exact: true }),
    ).toContainText(/M1 \(D G S DVDD\) mosmod/u);
  } finally {
    await reopened.close();
  }
});

test("connects a generated PMOS body node to an authored supply", async ({
  page,
}) => {
  const project = mosFixture();
  delete project.documents[0]!.mosBulkDefaults;
  await openEditorOn(page, project);
  const panel = await showNetlistPanel(page);
  const card = panel
    .getByLabel("Netlist code", { exact: true })
    .locator(".cm-line")
    .filter({ hasText: /^M1 /u });
  await expect(card).toHaveText(/M1 D G S VDD mosmod/u);
  await clickPrintedNode(page, card, "VDD");
  await expect(panel.getByLabel("Netlist node")).toContainText(
    "Added on export",
  );
  await panel
    .getByRole("combobox", { name: "Reconnect M1.B" })
    .selectOption("net-DVDD");
  await expect(card).toHaveText(/M1 D G S DVDD mosmod/u);
});

test("reconnects a routed pin without moving any other terminal", async ({
  page,
}) => {
  const project = fixture();
  const document = project.documents[0]!;
  for (const [pinName, y] of [
    ["1", 100],
    ["2", 300],
  ] as const) {
    document.routes.push(
      createRoutePath({
        id: "route-" + pinName,
        netId: "net-" + pinName,
        start: { kind: "terminal", instanceId: "R1", pinName },
        end: { kind: "terminal", instanceId: "R2", pinName },
        bends: [
          { x: 200, y },
          { x: 360, y },
        ],
        modes: ["manual", "manual", "manual"],
      }),
    );
  }
  document.nets.push({ id: "unroutable", terminals: [] });
  document.annotations.push({
    id: "unroutable-label",
    kind: "net-label",
    netId: "unroutable",
    binding: { kind: "net-name", netId: "unroutable" },
    anchor: { kind: "free", position: { x: 480, y: 140 } },
    alignment: "middle",
    rotation: 0,
    locked: false,
  });
  document.connectivityEvidence.push({
    id: "unroutable-claim",
    kind: "name-claim",
    netId: "unroutable",
    name: "LANDING",
    scope: "local",
    owner: { kind: "net-label", annotationId: "unroutable-label" },
  });
  await openEditorOn(page, project);
  const before = await exportedProject(page);
  const panel = await showNetlistPanel(page);
  const card = panel
    .getByLabel("Netlist code", { exact: true })
    .locator(".cm-line")
    .filter({ hasText: /^R1 /u });
  await expect(card).toHaveText(/R1 net0 net1 10k/u);
  await clickPrintedNode(page, card, "net0");
  const reconnect = panel.getByRole("combobox", {
    name: "Reconnect R1.1",
    exact: true,
  });
  await reconnect.selectOption("unroutable");
  await expect(
    panel.getByLabel("Netlist node").getByRole("alert"),
  ).toBeVisible();
  expect(await exportedProject(page)).toEqual(before);
  await reconnect.selectOption("net-2");
  expect(
    await panel.getByLabel("Netlist node").getByRole("alert").allTextContents(),
  ).toEqual([]);
  await expect(card).toHaveText(/R1 (\S+) \1 10k/u);
  const saved = await exportedProject(page);
  expect(
    saved.documents[0].nets.find((net: { id: string }) => net.id === "net-1")
      .terminals,
  ).toEqual([{ instanceId: "R2", pinName: "1" }]);
  expect(
    saved.documents[0].routes.some(
      (route: { netId: string; start: object }) =>
        route.netId === "net-2" &&
        JSON.stringify(route.start).includes('"instanceId":"R1","pinName":"1"'),
    ),
  ).toBe(true);
  await page.getByTestId("draw-tool-undo").click();
  await expect(card).toHaveText(/R1 net0 net1 10k/u);
});

test("renames a whole logical Net from the printed node without splitting its labels", async ({
  page,
}) => {
  const project = fixture();
  const document = project.documents[0]!;
  document.nets.splice(
    0,
    1,
    { id: "bias-a", terminals: [{ instanceId: "R1", pinName: "1" }] },
    { id: "bias-b", terminals: [{ instanceId: "R2", pinName: "1" }] },
  );
  for (const [index, netId, name] of [
    [0, "bias-a", "BIAS"],
    [1, "bias-b", "BIAS"],
    [2, "net-2", "TAKEN"],
  ] as const) {
    const id = "label-" + netId;
    document.annotations.push({
      id,
      kind: "net-label",
      netId,
      binding: { kind: "net-name", netId },
      anchor: { kind: "free", position: { x: 200 + index * 140, y: 140 } },
      alignment: "middle",
      rotation: 0,
      locked: false,
    });
    document.connectivityEvidence.push({
      id: "claim-" + netId,
      kind: "name-claim",
      netId,
      name,
      scope: "local",
      owner: { kind: "net-label", annotationId: id },
    });
  }
  await openEditorOn(page, project);
  const panel = await showNetlistPanel(page);
  const editor = panel.getByLabel("Netlist code", { exact: true });
  const card = editor.locator(".cm-line").filter({ hasText: /^R1 /u });
  await expect(card).toHaveText(/R1 BIAS TAKEN/u);
  await clickPrintedNode(page, card, "BIAS");
  await panel.getByRole("button", { name: "Rename Net…", exact: true }).click();
  const name = panel.getByRole("textbox", { name: "New Net name" });
  await name.fill("TAKEN");
  await panel.getByRole("button", { name: "Rename Net", exact: true }).click();
  await expect(
    panel.getByLabel("Netlist node").getByRole("alert"),
  ).toContainText("already");
  await expect(card).toHaveText(/R1 BIAS TAKEN/u);
  await name.fill("VBODY");
  await panel.getByRole("button", { name: "Rename Net", exact: true }).click();
  await expect(editor).toContainText(/R1 VBODY TAKEN/u);
  await expect(editor).toContainText(/R2 VBODY TAKEN/u);
  const saved = await exportedProject(page);
  expect(
    saved.documents[0].nets.find((net: { id: string }) => net.id === "bias-a")
      .terminals,
  ).toEqual([{ instanceId: "R1", pinName: "1" }]);
  expect(
    saved.documents[0].nets.find((net: { id: string }) => net.id === "bias-b")
      .terminals,
  ).toEqual([{ instanceId: "R2", pinName: "1" }]);
  await page.getByTestId("draw-tool-undo").click();
  await expect(editor).toContainText(/R1 BIAS TAKEN/u);
  await expect(editor).toContainText(/R2 BIAS TAKEN/u);
});

test("an incomplete circuit shows a read-only draft linked to the canvas, and reopening Netlist preserves its data", async ({
  page,
}) => {
  const project = fixture();
  delete project.documents[0]!.instances[0]!.netlist!.parameters.value;
  await openEditorOn(page, project);
  const code = page.getByLabel("Netlist code", { exact: true });
  // A netlist that cannot print yet shows its draft, with ? for the value.
  await expect(code).toContainText("* Draft:");
  await expect(code).toContainText("R1 net0 net1 ?");
  await expect(netlistAlert(page)).toContainText("requires parameter value");
  const card = (reference: string) =>
    code
      .locator(".cm-line")
      .filter({ hasText: new RegExp(`^${reference} `, "u") });
  await expect(card("R1")).toHaveClass(/cm-code-warning/u);
  // A draft is for reading: it cannot be copied or edited.
  await expect(page.getByTestId("copy-netlist-panel")).toBeDisabled();
  await expect(code).toHaveAttribute("aria-readonly", "true");
  await expect(page.locator(".netlist-edit-hint")).toContainText("Draft");
  // The draft keeps the canvas link both ways.
  await page.getByTestId("hit-R1").click();
  await expect(card("R1")).toHaveClass(/cm-code-highlight/u);
  await expect(card("R2")).not.toHaveClass(/cm-code-highlight/u);
  await card("R2").click();
  await expect(
    page
      .getByTestId("selection-halo-selected")
      .locator('[data-object-id="R2"]'),
  ).toBeVisible();
  const revision = await page.getByTestId("revision").textContent();
  // The Netlist button closes the panel it opened, and opens it again.
  await page.getByTestId("netlist-panel-toggle").click();
  await page.getByTestId("netlist-panel-toggle").click();
  await expect(code).toContainText("R1 net0 net1 ?");
  await expect(page.getByTestId("revision")).toHaveText(revision!);
  const saved = await exportedProject(page);
  expect(saved.documents[0].instances[0].netlist.parameters).not.toHaveProperty(
    "value",
  );
});

test("bound labels retain typography on rename and support manual scripts without an alias", async ({
  page,
}) => {
  await openEditorOn(page, fixture());
  await page.getByTestId("annotation-hit-label-R1").dblclick();
  const editor = page.getByRole("textbox", { name: "Canvas text editor" });
  const alias = page.getByRole("checkbox", { name: "Use display alias" });
  await expect(alias).not.toBeChecked();
  for (const name of ["Bold", "Italic", "Subscript", "Superscript"])
    await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(editor).toHaveAttribute("contenteditable", "true");
  await editor.fill("R7");
  await page.getByRole("button", { name: "Apply text changes" }).click();
  await expect(label(page)).toHaveText("R7");
  const typefaces = () =>
    label(page)
      .locator("tspan")
      .evaluateAll((elements) =>
        elements
          .filter((el) => el.childElementCount === 0 && el.textContent)
          .map((el) => ({
            weight: getComputedStyle(el).fontWeight,
            style: getComputedStyle(el).fontStyle,
          })),
      );
  expect(await typefaces()).toEqual([{ weight: "700", style: "italic" }]);
  await page.getByTestId("annotation-hit-label-R1").dblclick();
  await editor.click();
  await page.keyboard.press(lineEndKey);
  await page.keyboard.press("Shift+ArrowLeft");
  await page.getByRole("button", { name: "Subscript", exact: true }).click();
  await page.getByRole("button", { name: "Apply text changes" }).click();
  const saved = await exportedProject(page);
  const annotation = saved.documents[0].annotations.find(
    (item: { id: string }) => item.id === "label-R1",
  );
  expect(annotation.binding).toEqual({
    kind: "instance-reference",
    instanceId: "R1",
  });
  await expect(
    label(page).locator('[data-text-run="subscript"]'),
  ).toContainText("7");
  // Subscripting the 7 is styling: the Reference stays R7.
  expect(saved.documents[0].instances[0].reference).toBe("R7");
  const code = page.getByLabel("Netlist code", { exact: true });
  await expect(code).toContainText("R7");
  await code.fill((await code.innerText()).replace("R7 ", "R8 "));
  await code.press("Enter");
  await expect(label(page)).toHaveText("R8");
  // The script keeps the label's weight but, like every script, is upright.
  expect(await typefaces()).toEqual([
    { weight: "700", style: "italic" },
    { weight: "700", style: "normal" },
  ]);
  // The author's subscript stays on the index through the rename.
  await expect(label(page).locator('[data-text-run="subscript"]')).toHaveText(
    "8",
  );
  await page.getByTestId("annotation-hit-label-R1").dblclick();
  await expect(alias).not.toBeChecked();
  await expect(editor.locator("sub")).toHaveText("8");
});

test("Keep editing preserves an unapplied netlist across a tab switch request", async ({
  page,
}) => {
  await openEditorOn(page, fixture());
  await page.getByRole("button", { name: "New project tab" }).click();
  await page.getByRole("tab").first().click();
  await showNetlistPanel(page);
  // Unapplied invalid text cannot be discarded by switching projects.

  const code = page.getByRole("textbox", { name: "Netlist code", exact: true });
  await code.fill("invalid netlist");
  await page.getByRole("tab").last().click();
  // The tab strip names what holds the tab and asks beside it (#1462,
  // #2201): Keep editing returns to the draft, which is still there.
  const held = page.getByTestId("project-tab-held-decision");
  await expect(held).toContainText(
    "the Netlist holds a draft that is not applied",
  );
  await held.getByRole("button", { name: "Keep editing" }).click();
  await expect(held).toBeHidden();
  await expect(code).toHaveText("invalid netlist");
  await expect(page.getByRole("tab").first()).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.getByRole("button", { name: "Discard draft" }).click();
  await page.getByRole("tab").last().click();
  await expect(page.getByRole("tab").last()).toHaveAttribute(
    "aria-selected",
    "true",
  );
});
