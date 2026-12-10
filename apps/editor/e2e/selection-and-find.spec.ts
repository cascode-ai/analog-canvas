// Finding and selecting what is drawn: Find, the Selection Filter, marquee
// direction, Net highlight and ERC diagnostics.

import {
  createEmptyDocument,
  createEmptyProject,
  resolveDrawingOrder,
  type DrawingOrderEntry,
} from "@icm/model";
import { hierarchicalSymbolId } from "@icm/symbols";
import { serializeProject } from "@icm/project-protocol";
import { expect, test } from "@playwright/test";
import {
  clickNetlistWorkflowCommand,
  editComponentPropertyCode,
  exportedProject,
  downloadBytes,
  hierarchyRowCommand,
  parseSavedProject,
  openProjectFile,
  expectStatus,
  openEditor,
  openProject,
  placeComponentAt,
} from "./editor-fixtures.js";
import {
  placeComponent,
  openSelectionShelf,
} from "./manual-editor-fixtures.js";
import {
  addStraightWire,
  clickRoute,
  junctionRoute,
  onScreen,
  routeAnchor,
  drawWire,
  placedInstance,
  copySelectionAt,
} from "./canvas-fixtures.js";

test("Find keeps keyboard focus inside while loading and restores the canvas on close", async ({
  page,
}) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    /\/project-search-dialog(?:-[^/]+)?\.(?:js|tsx)(?:\?.*)?$/u,
    async (route) => {
      await held;
      await route.continue();
    },
  );
  const canvas = page.getByTestId("schematic-canvas");
  try {
    await openEditor(page);
    await canvas.focus();
    await page.keyboard.press("ControlOrMeta+f");
    const loading = page.getByRole("dialog", { name: "Loading dialog" });
    await expect(loading.getByRole("status")).toHaveText("Loading dialog…");
    await page.keyboard.press("Tab");
    await expect(loading).toBeFocused();
  } finally {
    release();
  }
  const dialog = page.getByRole("dialog", { name: "Find in Circuit" });
  const input = dialog.getByRole("textbox");
  const close = dialog.getByRole("button", { name: "Close search" });
  await expect(input).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(input).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(canvas).toBeFocused();
});

test("Find follows non-top callers and selects each matching definition object once in its Cell", async ({
  page,
}) => {
  const project = createEmptyProject(
    "find-occurrences",
    "Find occurrences",
    "top",
  );
  const top = project.documents[0]!;
  top.netlist!.name = "top";
  const bench = createEmptyDocument("bench", "Bench");
  const gain = createEmptyDocument("gain", "Gain");
  const mos = (id: string, index: number, w: string, l: string) => ({
    ...placedInstance(id, "nmos", 160 * index, 160),
    reference: id,
    netlist: {
      binding: {
        kind: "model" as const,
        deviceClass: "mos" as const,
        name: "NMOS",
      },
      parameters: { w, l },
    },
  });
  top.instances.push(mos("M4", 1, "2u", "180n"));
  gain.instances.push(
    mos("M1", 1, "2u", "180n"),
    mos("M2", 2, "1u", "2u"),
    mos("M3", 3, "2u", "180n"),
  );
  for (const [index, reference] of ["X1", "X2"].entries()) {
    bench.instances.push({
      ...placedInstance(
        reference,
        hierarchicalSymbolId(gain.netlist!.name),
        140 + index * 160,
        100,
      ),
      reference,
      netlist: {
        binding: { kind: "subcircuit", childDocumentId: gain.id },
        parameters: {},
      },
    });
  }
  project.documents.push(bench, gain);
  await openProject(page, project);
  await expect(page.getByTestId("active-document-id")).toHaveText(top.id);
  const find = page.getByRole("dialog", { name: "Find in Circuit" });
  for (const root of [top, bench]) {
    if (root === bench)
      await hierarchyRowCommand(page, /^Bench$/u, "Set as Top");
    expect((await exportedProject(page)).topDocumentId).toBe(root.id);
    for (const caller of ["X1", "X2"]) {
      await page.keyboard.press("Control+f");
      await find.getByRole("textbox").fill("w=2u");
      await find
        .getByRole("button", { name: new RegExp(`M1.*Bench / ${caller}`, "u") })
        .click();
      await expect(page.getByTestId("active-document-id")).toHaveText(gain.id);
      await expect(
        page.getByTestId("hierarchy-breadcrumb").locator("[aria-current]"),
      ).toHaveText(`${caller}: Gain`);
    }
  }
  await page.keyboard.press("Control+f");
  await find.getByRole("textbox").fill("w=2u");
  await find
    .getByRole("button", { name: "Select matching instances in this Cell (2)" })
    .click();
  await expect(page.getByTestId("group-property-code-editor")).toContainText(
    "2 selected",
  );
  await editComponentPropertyCode(page, (code) => {
    code.parameters.l = "220n";
  });
  const saved = await exportedProject(page);
  const parameters = (cell: string) =>
    saved.documents
      .find(({ id }: { id: string }) => id === cell)
      .instances.map(
        ({
          reference,
          netlist,
        }: {
          reference: string;
          netlist: { parameters: { l: string } };
        }) => [reference, netlist.parameters.l],
      );
  expect(parameters("gain")).toEqual([
    ["M1", "220n"],
    ["M2", "2u"],
    ["M3", "220n"],
  ]);
  expect(parameters("top")).toEqual([["M4", "180n"]]);
  await page.keyboard.press("Control+f");
  await find.getByRole("textbox").fill("M4");
  await find.getByRole("button", { name: /^M4/u }).click();
  await expect(page.getByTestId("active-document-id")).toHaveText(top.id);
  await expect(page.getByTestId("hierarchy-breadcrumb")).toHaveCount(0);
});

test("marquee release uses the last pointer sample before a browser frame", async ({
  page,
}) => {
  await page.goto("/editor");
  await placeComponent(page, "resistor", { x: 400, y: 260 });
  await placeComponent(page, "resistor", { x: 620, y: 260 });
  await page.keyboard.press("Control+d");
  const canvas = page.getByTestId("schematic-canvas");
  const boxes = await Promise.all([
    page.getByTestId("hit-R1").boundingBox(),
    page.getByTestId("hit-R2").boundingBox(),
  ]);
  const surface = (await canvas.boundingBox())!;
  const start = {
    x: Math.max(surface.x + 10, Math.min(...boxes.map((b) => b!.x)) - 35),
    y: Math.max(surface.y + 10, Math.min(...boxes.map((b) => b!.y)) - 45),
  };
  const end = {
    x: Math.max(...boxes.map((b) => b!.x + b!.width)) + 35,
    y: Math.max(...boxes.map((b) => b!.y + b!.height)) + 45,
  };
  await canvas.evaluate((element) => {
    element.addEventListener(
      "pointerdown",
      (event) =>
        element.setAttribute(
          "data-audit-pointer-id",
          String((event as PointerEvent).pointerId),
        ),
      { once: true },
    );
  });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await expect(page.getByTestId("selection-box")).toBeVisible();
  await canvas.evaluate(
    (element, { start, end }) => {
      const pointerId = Number(element.getAttribute("data-audit-pointer-id"));
      for (let index = 1; index <= 20; index++) {
        element.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            pointerId,
            pointerType: "mouse",
            isPrimary: true,
            buttons: 1,
            clientX: start.x + ((end.x - start.x) * index) / 20,
            clientY: start.y + ((end.y - start.y) * index) / 20,
          }),
        );
      }
      // One browser task: no rAF or React publication between the final move
      // and release. Events go through the real canvas controller.
      element.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId,
          pointerType: "mouse",
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: end.x,
          clientY: end.y,
        }),
      );
      element.removeAttribute("data-audit-pointer-id");
    },
    { start, end },
  );
  await page.mouse.up();
  await expect(page.getByTestId("hit-R1")).toHaveClass(/selected/u);
  await expect(page.getByTestId("hit-R2")).toHaveClass(/selected/u);
  await expect(page.getByTestId("selection-box")).toHaveCount(0);
});

for (const replacement of ["Escape", "w"]) {
  test(`${replacement} retires queued marquee samples before release`, async ({
    page,
  }) => {
    await page.goto("/editor");
    await placeComponent(page, "resistor", { x: 440, y: 260 });
    await page.keyboard.press("Control+d");
    const canvas = page.getByTestId("schematic-canvas");
    const box = (await page.getByTestId("hit-R1").boundingBox())!;
    const start = { x: box.x - 40, y: box.y - 40 };
    const end = { x: box.x + box.width + 40, y: box.y + box.height + 40 };
    await canvas.evaluate((element) => {
      element.addEventListener(
        "pointerdown",
        (event) =>
          element.setAttribute(
            "data-audit-pointer-id",
            String((event as PointerEvent).pointerId),
          ),
        { once: true },
      );
    });
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await expect(page.getByTestId("selection-box")).toHaveCount(1);
    await canvas.evaluate(
      (element, { end, replacement }) => {
        const pointerId = Number(element.getAttribute("data-audit-pointer-id"));
        const sample = {
          bubbles: true,
          pointerId,
          pointerType: "mouse",
          isPrimary: true,
          buttons: 1,
          clientX: end.x,
          clientY: end.y,
        };
        element.dispatchEvent(new PointerEvent("pointermove", sample));
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: replacement,
            code: replacement === "Escape" ? "Escape" : "KeyW",
            bubbles: true,
          }),
        );
        element.dispatchEvent(new PointerEvent("pointermove", sample));
        element.dispatchEvent(
          new PointerEvent("pointerup", { ...sample, buttons: 0 }),
        );
        element.removeAttribute("data-audit-pointer-id");
      },
      { end, replacement },
    );
    await page.mouse.up();
    await expect(page.getByTestId("selection-box")).toHaveCount(0);
    await expect(page.getByTestId("hit-R1")).not.toHaveClass(/selected/u);
    if (replacement === "w") await page.keyboard.press("Escape");
    await page.keyboard.press("Control+a");
    await expect(page.getByTestId("hit-R1")).toHaveClass(/selected/u);
  });
}

test("opens circuit Find with Ctrl+F and selects a matching component", async ({
  page,
}) => {
  await page.goto("/editor");
  await placeComponent(page, "resistor", { x: 420, y: 260 });
  await page.keyboard.press("Control+f");
  const input = page.getByTestId("project-search-input");
  await expect(input).toBeFocused();
  await input.fill("R1");
  await page.getByTestId("project-search-result-R1").click();
  await expectStatus(page, "Selected instance R1");
  await expect(page.getByTestId("project-search-input")).toHaveCount(0);
});

test("opens selectable-object choices with Ctrl+Shift+F, filters Select All, and Ctrl+D deselects", async ({
  page,
}) => {
  await page.goto("/editor");
  await placeComponent(page, "resistor", { x: 380, y: 260 });
  await placeComponent(page, "resistor", { x: 600, y: 260 });
  await drawWire(page, "R1-2", "R2-1");

  await page.keyboard.press("Control+Shift+f");
  const filter = page.getByTestId("selection-filter-popover");
  await expect(filter).toBeVisible();
  await filter.getByRole("button", { name: "None" }).click();
  await filter.getByLabel("Wires").check();
  await filter.getByRole("button", { name: "Close" }).click();
  await expect(page.getByTestId("selection-filter-status")).toContainText(
    "Filter: Wires",
  );

  await page.keyboard.press("Control+a");
  await expect(page.getByTestId("route-hit-route-ui-1")).toHaveClass(
    /selected/,
  );
  // Ctrl+D deselects without letting the browser bookmark the page, and
  // Delete then has nothing to remove.
  await page.keyboard.press("Control+d");
  await expect(page.getByTestId("status")).toHaveText("Selection cleared");
  await page.keyboard.press("Delete");
  await expect(page.getByTestId("route-hit-route-ui-1")).toHaveCount(1);
  await page.keyboard.press("Control+a");
  await expect(page.getByTestId("hit-R1")).not.toHaveClass(/selected/);
  await expect(page.getByTestId("hit-R2")).not.toHaveClass(/selected/);
  await page.getByTestId("hit-R1").click();
  await expect(page.getByTestId("hit-R1")).not.toHaveClass(/selected/);

  await page.getByTestId("selection-filter-status").click();
  await filter.getByRole("button", { name: "None" }).click();
  await filter.getByLabel("Instances").check();
  await filter.getByRole("button", { name: "Close" }).click();
  await expect(page.locator(".route-handle")).toHaveCount(0);
  await page.keyboard.press("Control+d");
  await page.getByTestId("route-hit-route-ui-1").click({ force: true });
  await expect(page.getByTestId("route-hit-route-ui-1")).not.toHaveClass(
    /selected/,
  );
});

test("Selection Filter blocks direct wire, junction, and shape operations", async ({
  page,
}) => {
  const project = createEmptyProject("selection-policy", "Selection policy");
  const document = project.documents[0]!;
  addStraightWire(
    document,
    "filtered-wire",
    routeAnchor("left", "net-1", 240, 220),
    routeAnchor("right", "net-1", 440, 220),
  );
  document.drafting = {
    objects: [
      {
        id: "filtered-shape",
        kind: "rectangle",
        locked: false,
        zIndex: 0,
        anchor: { kind: "free", position: { x: 340, y: 340 } },
        center: { x: 340, y: 340 },
        width: 160,
        height: 80,
        rotation: 0,
        lineStyle: "solid",
      },
    ],
  };
  await openProject(page, project);

  await page.keyboard.press("Control+Shift+f");
  const filter = page.getByTestId("selection-filter-popover");
  await filter.getByRole("button", { name: "None" }).click();
  await filter.getByRole("button", { name: "Close" }).click();

  // The wire's middle, its left Junction and the rectangle's corner.
  const [routeCenter, junctionPoint, shapeCorner] = await onScreen(
    page.getByTestId("schematic-canvas"),
    [
      { x: 340, y: 220 },
      { x: 240, y: 220 },
      { x: 260, y: 300 },
    ],
  );
  const route = page.getByTestId("route-hit-filtered-wire");
  const shape = page.getByTestId("drafting-hit-filtered-shape");
  const junction = page.getByTestId("junction-left");

  for (const point of [routeCenter, junctionPoint, shapeCorner]) {
    await page.mouse.click(point.x, point.y);
  }
  await expect(route).not.toHaveClass(/selected/u);
  await expect(junction).not.toHaveClass(/active/u);
  await expect(shape).not.toHaveClass(/selected/u);

  const routePointsBefore = await route.getAttribute("points");
  const shapeBoundsBefore = await shape.boundingBox();
  for (const point of [routeCenter, shapeCorner]) {
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + 80, point.y + 50, { steps: 4 });
    await page.mouse.up();
  }
  expect(await route.getAttribute("points")).toBe(routePointsBefore);
  expect(await shape.boundingBox()).toEqual(shapeBoundsBefore);

  await page.keyboard.press("Delete");
  await page.mouse.click(routeCenter.x, routeCenter.y);
  await page.mouse.click(shapeCorner.x, shapeCorner.y);
  await page.keyboard.press("Escape");
  await expect(route).toHaveCount(1);
  await expect(shape).toHaveCount(1);

  await page.mouse.dblclick(shapeCorner.x, shapeCorner.y);
  await expect(page.locator('[data-testid^="drafting-hit-note-"]')).toHaveCount(
    0,
  );
  await page.mouse.click(routeCenter.x, routeCenter.y, { button: "right" });
  await expect(route).not.toHaveClass(/selected/u);
});

test("highlights a selected route's whole Net and recomputes it after a Net Label is deleted", async ({
  page,
}) => {
  const project = createEmptyProject(
    "label-highlight",
    "Label Highlight",
    "main",
  );
  const document = project.documents[0]!;
  document.nets = [{ id: "net-historically-merged", terminals: [] }];
  document.junctions = (
    [
      ["left-a", 180],
      ["left-b", 320],
      ["right-a", 480],
      ["right-b", 620],
    ] as const
  ).map(([id, x]) => ({
    id,
    netId: "net-historically-merged",
    position: { x, y: 260 },
  }));
  document.routes = (["left", "right"] as const).map((side) =>
    junctionRoute(
      `route-${side}-label`,
      "net-historically-merged",
      `${side}-a`,
      `${side}-b`,
    ),
  );
  document.annotations = (
    [
      ["left", 250],
      ["right", 550],
    ] as const
  ).map(([side, x]) => ({
    id: `label-${side}-component`,
    kind: "net-label",
    content: { runs: [{ kind: "text", value: "SIGNAL" }] },
    netId: "net-historically-merged",
    anchor: { kind: "free", position: { x, y: 250 } },
    alignment: "middle",
    rotation: 0,
    locked: false,
  }));
  await openProject(page, project);
  const cores = page.locator(".net-highlight-overlay .net-highlight-core");

  // Both same-name pieces belong to the Net the selected route is on.
  await clickRoute(page, "route-left-label");
  await openSelectionShelf(page);
  await page.getByRole("button", { name: "Highlight Net (H)" }).click();
  await expect(page.getByTestId("net-highlight-overlay")).toBeVisible();
  await expect(cores).toHaveCount(2);
  await expect(page.getByTestId("flightline")).toHaveCount(0);
  await page.keyboard.press("h");
  await expect(page.getByTestId("net-highlight-overlay")).toHaveCount(0);

  // Without the right label, only the left piece is still on that Net.
  await page.getByTestId("annotation-hit-label-right-component").click();
  await page.keyboard.press("Delete");
  await clickRoute(page, "route-left-label");
  await page.keyboard.press("h");
  await expect(cores).toHaveCount(1);
  await expect(
    page.locator(
      '.net-highlight-overlay .net-highlight-core[points="180,260 320,260"]',
    ),
  ).toHaveCount(1);
});

test("surfaces, filters and locates current-document ERC and visual diagnostics", async ({
  page,
}) => {
  await page.goto("/editor");
  // A lone part with open pins, and two parts drawn over each other.
  await placeComponent(page, "resistor", { x: 420, y: 300 });
  await placeComponent(page, "resistor", { x: 220, y: 300 });
  await placeComponent(page, "resistor", { x: 220, y: 300 });
  await clickNetlistWorkflowCommand(page, "check-and-save");
  await expect(page.getByTestId("check-and-save")).toBeEnabled();
  const diagnostics = page.getByTestId("project-diagnostics");

  await expect(diagnostics).toContainText("ERC_UNCONNECTED_PIN");
  await expect(page.getByTestId("diagnostic-severity-error")).toHaveCount(0);
  await page.getByTestId("diagnostic-severity-warning").click();
  await expect(diagnostics).toContainText("ERC_UNCONNECTED_PIN");
  await diagnostics
    .getByRole("button", { name: /ERC_UNCONNECTED_PIN/ })
    .first()
    .click();
  await expectStatus(page, "ERC_UNCONNECTED_PIN");
  await expect(
    page.getByRole("region", { name: "Endpoint actions" }),
  ).toBeVisible();

  // Observations, such as two parts drawn on top of each other, are behind
  // their own toggle and locate the same way.
  await page.getByTestId("statusbar-issues").click();
  await page.getByTestId("diagnostic-observations-toggle").click();
  await expect(diagnostics).toContainText("VISUAL_SYMBOL_OVERLAP");
  await diagnostics
    .getByRole("button", { name: /VISUAL_SYMBOL_OVERLAP/ })
    .click();
  await expectStatus(page, "VISUAL VISUAL_SYMBOL_OVERLAP");
});

test("rechecks resolved diagnostics and invalidates them through undo", async ({
  page,
}) => {
  await page.goto("/editor");
  await placeComponent(page, "resistor", { x: 380, y: 260 });
  await clickNetlistWorkflowCommand(page, "check-and-save");
  await expect(page.getByTestId("check-and-save")).toBeEnabled();
  const issues = page.getByTestId("statusbar-issues");
  const diagnostics = page.getByTestId("project-diagnostics");
  await expect(diagnostics).toContainText("ERC_UNCONNECTED_PIN");

  for (const pinName of ["1", "2"]) {
    await page.getByTestId(`terminal-R1-${pinName}`).click({ button: "right" });
    await page
      .getByRole("button", { name: "Mark NoConn", exact: true })
      .click();
  }
  await expect(issues).toHaveText("Check out of date");
  await expect(page.locator(".diagnostic-marker")).toHaveCount(0);
  await clickNetlistWorkflowCommand(page, "check-and-save");
  await expect(page.getByTestId("check-and-save")).toBeEnabled();
  await expect(diagnostics).not.toContainText("ERC_UNCONNECTED_PIN");
  await expect(page.getByTestId("no-current-diagnostics")).toBeVisible();

  await page.keyboard.press("Control+z");
  await expect(issues).toHaveText("Check out of date");
  await clickNetlistWorkflowCommand(page, "check-and-save");
  await expect(page.getByTestId("check-and-save")).toBeEnabled();
  await expect(diagnostics).toContainText("ERC_UNCONNECTED_PIN");

  await page.keyboard.press("Control+y");
  await expect(issues).toHaveText("Check out of date");
  await clickNetlistWorkflowCommand(page, "check-and-save");
  await expect(diagnostics).not.toContainText("ERC_UNCONNECTED_PIN");
});

test("directional marquee: window needs full coverage, crossing selects on touch", async ({
  page,
}) => {
  await page.goto("/editor");
  await placeComponentAt(page, "resistor", { x: 420, y: 260 });
  const hit = page.getByTestId("hit-R1");
  const bounds = await hit.boundingBox();
  if (!bounds) throw new Error("Placed resistor is not measurable");

  // Left-to-right window covering only the upper half: nothing is selected.
  const partial = {
    left: bounds.x - 20,
    top: bounds.y - 20,
    right: bounds.x + bounds.width + 20,
    middle: bounds.y + bounds.height / 2,
  };
  await page.mouse.move(partial.left, partial.top);
  await page.mouse.down();
  await page.mouse.move(partial.right, partial.middle, { steps: 4 });
  await expect(page.getByTestId("selection-box")).toHaveClass(
    "selection-box selection-box--window",
  );
  await page.mouse.up();
  await expectStatus(page, "Selection cleared");

  // The same rectangle dragged right-to-left is a crossing and selects R1.
  await page.mouse.move(partial.right, partial.top);
  await page.mouse.down();
  await page.mouse.move(partial.left, partial.middle, { steps: 4 });
  await expect(page.getByTestId("selection-box")).toHaveClass(
    "selection-box selection-box--crossing",
  );
  await page.mouse.up();
  await expectStatus(page, /Selected \d+ object/);

  // A left-to-right window swallowing the whole symbol selects it too.
  await page.mouse.move(bounds.x - 30, bounds.y - 30);
  await page.mouse.down();
  await page.mouse.move(
    bounds.x + bounds.width + 30,
    bounds.y + bounds.height + 30,
    { steps: 4 },
  );
  await page.mouse.up();
  await expectStatus(page, /Selected \d+ object/);

  // Marquee sweeps are gestures: they must never start a native browser text
  // selection over the SVG labels (the old distant-label highlight bug).
  expect(
    await page.evaluate(() => window.getSelection()?.toString() ?? ""),
  ).toBe("");
});

test("Objects & layers lists legacy drawing order and lets an obscured ADC be selected", async ({
  page,
}) => {
  const project = createEmptyProject("layers", "Drawing layers");
  const document = project.documents[0]!;
  document.instances.push(
    {
      ...placedInstance("ADC1", "adc", 200, 200),
      reference: "ADC1",
      signalFlowParameters: { formula: "Rear channel" },
    },
    {
      ...placedInstance("ADC2", "adc", 200, 200),
      reference: "ADC2",
      bodyFill: { kind: "background" },
    },
  );
  document.annotations.push({
    id: "legacy-label",
    kind: "instance-label",
    binding: { kind: "instance-reference", instanceId: "ADC1" },
    anchor: { kind: "free", position: { x: 230, y: 245 } },
    alignment: "start",
    rotation: 0,
    locked: false,
  });
  document.drafting = {
    objects: [
      {
        id: "panel",
        kind: "rectangle",
        locked: false,
        zIndex: 0,
        layer: "background",
        anchor: { kind: "free", position: { x: 200, y: 200 } },
        center: { x: 200, y: 200 },
        lineStyle: "solid",
        width: 180,
        height: 140,
        rotation: 0,
        styleOverride: { fillColor: "#dce4dc" },
      },
    ],
  };
  await openProject(
    page,
    serializeProject(project),
    "legacy-layers.icproj.json",
  );
  const toggle = page.getByRole("button", {
    name: "Objects & layers",
    exact: true,
  });
  await toggle.click();
  const panel = page.getByRole("complementary", { name: "Objects & layers" });
  await expect(panel.getByRole("listitem")).toHaveText([
    /Reference.*ADC1/u,
    /Circuit marks/u,
    /ADC2/u,
    /ADC1/u,
    /Electrical drawing/u,
    /Rectangle/u,
  ]);
  const canvas = page.getByTestId("schematic-canvas");
  const [overlap] = await onScreen(canvas, [{ x: 207, y: 204 }]);
  await page.mouse.click(overlap.x, overlap.y);
  await expect(page.getByTestId("hit-ADC2")).toHaveClass(/selected/u);
  await panel.getByRole("button", { name: "Locate ADC1", exact: true }).click();
  await expect(page.getByTestId("hit-ADC1")).toHaveClass(/selected/u);
  await expect(
    canvas
      .getByTestId("layer-location-outlines")
      .locator('[data-object-id="ADC1"]'),
  ).toBeVisible();
  await panel.getByRole("button", { name: "Expand ADC1", exact: true }).click();
  const contents = panel.getByRole("group", { name: "ADC1 contents" });
  await expect(
    contents.getByRole("button", { name: "Pin IN", exact: true }),
  ).toBeVisible();
  await contents.getByRole("button", { name: "Formula", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Canvas text editor" });
  await expect(editor).toHaveText("Rear channel");
  await editor.fill("Rear channel edited");
  await page.getByRole("button", { name: "Apply text changes" }).click();
  await expect(
    canvas.locator('[data-layer="formal"] [data-object-id="ADC1"]'),
  ).toContainText("Rear channel edited");
  await expect(
    contents.getByRole("button", { name: "Reference ADC1", exact: true }),
  ).toBeVisible();
  await panel
    .getByRole("button", { name: "Bring to front", exact: true })
    .click();
  await expect(panel.getByRole("listitem").first()).toContainText("ADC1");
  await expect(contents.getByText("Drawn separately")).toHaveCount(0);
  await page.getByTestId("draw-tool-undo").click();
  await expect(panel.getByRole("listitem").first()).toContainText("Reference");
  await page.getByRole("button", { name: "Wire", exact: true }).click();
  await contents
    .getByRole("button", { name: "Start wire at pin IN", exact: true })
    .click();
  await expectStatus(page, "Wire source: ADC1.IN");
  await page.keyboard.press("Escape");
  await toggle.click();
  await expect(panel).toBeHidden();
});

test("relative layer drags and keyboard ordering share history and the formal drawing", async ({
  page,
}) => {
  const project = createEmptyProject("mixed-layers", "Mixed drawing");
  const document = project.documents[0]!;
  const point = { kind: "free" as const, position: { x: 200, y: 200 } };
  document.instances.push({
    ...placedInstance("ADC1", "adc", 220, 210),
    reference: "ADC1",
  });
  document.drafting = {
    objects: [
      {
        id: "frame",
        kind: "rectangle",
        locked: false,
        zIndex: 0,
        layer: "background",
        anchor: point,
        center: point.position,
        lineStyle: "solid",
        width: 220,
        height: 150,
        rotation: 0,
        styleOverride: { fillColor: "#eccf92" },
      },
      {
        id: "caption",
        kind: "text",
        locked: false,
        zIndex: 1,
        anchor: point,
        alignment: "start",
        rotation: 0,
        content: { runs: [{ kind: "text", value: "Channels" }] },
      },
      {
        id: "arrow",
        kind: "arrow",
        locked: false,
        zIndex: 2,
        anchor: point,
        from: point,
        to: { kind: "free", position: { x: 240, y: 200 } },
      },
    ],
  };
  await openProject(
    page,
    serializeProject(project),
    "mixed-layers.icproj.json",
  );
  const toggle = page.getByRole("button", {
    name: "Objects & layers",
    exact: true,
  });
  await toggle.click();
  const panel = page.getByRole("complementary", { name: "Objects & layers" });
  const frame = panel.getByRole("button", { name: "Rectangle", exact: true });
  const arrow = panel.getByRole("button", { name: "Arrow", exact: true });
  const order = () => panel.getByRole("listitem").allTextContents();
  const before = [
    "Arrow",
    "TextChannels",
    "Circuit marks",
    "▸ADC1",
    "Electrical drawing",
    "Rectangle",
  ];
  const after = [
    "Rectangle",
    "Arrow",
    "TextChannels",
    "Circuit marks",
    "▸ADC1",
    "Electrical drawing",
  ];
  await expect.poll(order).toEqual(before);
  await expect(frame).toHaveAttribute("draggable", "true");
  await frame.dragTo(arrow, { targetPosition: { x: 20, y: 5 } });
  await expect.poll(order).toEqual(after);
  await page.getByTestId("draw-tool-undo").click();
  await expect.poll(order).toEqual(before);
  await frame.click();
  await page.keyboard.press("Alt+Shift+Home");
  await expect.poll(order).toEqual(after);
  const data = await downloadBytes(page, "File", "Export Project File…");
  const exported = JSON.parse(data.toString("utf8"));
  const entry = (item: DrawingOrderEntry) =>
    "id" in item ? item.id : item.kind;
  expect(exported.documents[0].drawingOrder.map(entry)).toEqual([
    "electrical",
    "ADC1",
    "circuit-marks",
    "caption",
    "arrow",
    "frame",
  ]);
  await openProjectFile(page, data, "reopened-mixed.icproj.json");
  if (!(await panel.isVisible())) await toggle.click();
  await expect.poll(order).toEqual(after);
  const svg = (await downloadBytes(page, "File", "Export SVG")).toString();
  const indices = ["ADC1", "caption", "arrow", "frame"].map((id) =>
    svg.indexOf('data-object-id="' + id + '"'),
  );
  expect(indices[0]).toBeGreaterThan(-1);
  for (let index = 1; index < indices.length; index += 1)
    expect(indices[index]).toBeGreaterThan(indices[index - 1]!);

  await panel.getByRole("button", { name: "ADC1", exact: true }).click();
  for (const name of ["Text Channels", "Arrow", "Rectangle"])
    await panel
      .getByRole("button", { name, exact: true })
      .click({ modifiers: ["Shift"] });
  const canvas = page.getByTestId("schematic-canvas");
  await canvas.focus();
  const size = (await canvas.boundingBox())!;
  await copySelectionAt(page, { x: size.width * 0.65, y: size.height * 0.66 });
  const withCopy = await downloadBytes(page, "File", "Export Project File…");
  const saved = parseSavedProject(withCopy.toString("utf8")) as typeof project;
  const copied = saved.documents[0]!;
  const originalIds = new Set(["ADC1", "caption", "arrow", "frame"]);
  const clonedOrder = resolveDrawingOrder(copied).filter(
    (item) => "id" in item && !originalIds.has(item.id),
  );
  expect(
    clonedOrder.map((item) =>
      item.kind === "drafting"
        ? copied.drafting!.objects.find(({ id }) => id === item.id)?.kind
        : item.kind,
    ),
  ).toEqual(["instance", "text", "arrow", "rectangle"]);
  await openProjectFile(page, withCopy, "copied-mixed.icproj.json");
  const copiedSvg = (
    await downloadBytes(page, "File", "Export SVG")
  ).toString();
  const clonedIndices = clonedOrder.map((item) =>
    copiedSvg.indexOf('data-object-id="' + ("id" in item ? item.id : "") + '"'),
  );
  expect(clonedIndices[0]).toBeGreaterThan(-1);
  for (let index = 1; index < clonedIndices.length; index += 1)
    expect(clonedIndices[index]).toBeGreaterThan(clonedIndices[index - 1]!);
});
