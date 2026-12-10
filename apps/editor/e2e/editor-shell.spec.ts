// The editor around the drawing: formal export, the command surface and
// menus, panels, analytics, the Properties dock, Project Code and camera
// fitting. Recovery is recovery-dialog's and recovery-hardening's.

import { expect, test } from "@playwright/test";
import { createEmptyProject } from "@icm/model";
import { crc32 } from "node:zlib";
import {
  closeProjectInfo,
  openProjectInfo,
  revealPropertiesShelf,
  clickDrawTool,
  downloadBytes,
  expectStatus,
  openMenu,
  openProjectFile,
  renameProject,
  openEditor,
  openProject,
} from "./editor-fixtures.js";
import {
  placeComponent,
  openSelectionShelf,
} from "./manual-editor-fixtures.js";

test("formal SVG keeps wide rotated edge labels inside its figure, and the PNG is that figure", async ({
  page,
}) => {
  const project = createEmptyProject("export-ink", "Export ink");
  const schematic = project.documents[0]!;
  schematic.drafting = {
    objects: [
      {
        id: "edge-circle",
        kind: "circle",
        locked: false,
        zIndex: 0,
        anchor: { kind: "free", position: { x: 400, y: 0 } },
        center: { x: 0, y: 0 },
        radius: 20,
        lineStyle: "solid",
        styleOverride: { strokeScale: 4 },
      },
    ],
  };
  for (const [index, rotation] of ([0, 90, 180, 270] as const).entries()) {
    schematic.annotations.push({
      id: `edge-${index}`,
      kind: "instance-label",
      locked: false,
      content: {
        runs: [
          {
            kind: "span",
            style: "bold",
            children: [
              {
                kind: "span",
                style: "italic",
                children: [{ kind: "text", value: "WWWWMMMM" }],
              },
            ],
          },
        ],
      },
      anchor: {
        kind: "free",
        position: { x: (index % 2) * 200, y: Math.floor(index / 2) * 200 },
      },
      alignment: "start",
      rotation,
    });
  }
  await openProject(page, project, "export-ink.icproj.json");
  await expect(
    page
      .locator('[data-layer="annotations"] [data-object-id="edge-0"]')
      .first(),
  ).toBeAttached();
  const svg = (await downloadBytes(page, "File", "Export SVG")).toString(
    "utf8",
  );
  const result = await page.evaluate(async (svg) => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    try {
      const doc = frame.contentDocument!;
      // The faces the PNG is drawn in and the canvas shows, so a system
      // without the schematic fonts installed checks the same text (#1436).
      const faces = doc.createElement("style");
      faces.textContent = [...document.querySelectorAll("style")]
        .map((style) => style.textContent ?? "")
        .filter((css) => css.includes('font-family:"Metropolis"'))
        .join("");
      doc.head.append(faces);
      doc.body.innerHTML = svg;
      doc.querySelector("svg")!.getBBox();
      await doc.fonts.ready;
      const root = doc.querySelector("svg")!;
      const view = root.viewBox.baseVal;
      const inverse = root.getCTM()!.inverse();
      const overflows: string[] = [];
      for (const text of root.querySelectorAll("text")) {
        const box = text.getBBox();
        const transform = inverse.multiply(text.getCTM()!);
        for (const x of [box.x, box.x + box.width])
          for (const y of [box.y, box.y + box.height]) {
            const p = new DOMPoint(x, y).matrixTransform(transform);
            if (
              p.x < view.x ||
              p.y < view.y ||
              p.x > view.x + view.width ||
              p.y > view.y + view.height
            )
              overflows.push(text.textContent ?? "");
          }
      }
      return {
        faceCss: faces.textContent.length,
        overflows,
        viewWidth: view.width,
        textCount: root.querySelectorAll("text").length,
      };
    } finally {
      frame.remove();
    }
  }, svg);
  expect(result.textCount).toBe(4);
  expect(result.faceCss).toBeGreaterThan(0);
  expect(result.overflows).toEqual([]);
  // The PNG is that same figure at three times its size (exporters' "derives
  // SVG, PNG, and PDF from one formal scene"; its faces are browser-raster's).
  const png = await downloadBytes(page, "File", "Export PNG");
  expect(png.readUInt32BE(16)).toBe(Math.round(result.viewWidth * 3));
  await expect(page.locator('iframe[aria-hidden="true"]')).toHaveCount(0);
});

test("File Export PNG fits a large drawing and reports the downloaded dimensions", async ({
  page,
}) => {
  const project = createEmptyProject("large-export", "Large export");
  project.documents[0]!.instances = [
    { x: 0, y: 0 },
    { x: 4000, y: 3000 },
  ].map((position, index) => ({
    id: `corner-${index}`,
    reference: `R${index + 1}`,
    symbolId: "resistor",
    placement: { position, rotation: 0, mirror: "none" },
  }));
  await openProject(page, project, "large-export.icproj.json");
  const png = await downloadBytes(page, "File", "Export PNG");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  expect(width * height).toBeLessThanOrEqual(64_000_000);
  expect(width).toBeGreaterThan(9000);
  await expectStatus(
    page,
    new RegExp(`${width} × ${height} px.*scaled to fit`, "u"),
  );
  const svg = (await downloadBytes(page, "File", "Export SVG")).toString(
    "utf8",
  );
  const [, , sourceWidth, sourceHeight] = /viewBox="([^"]+)"/u
    .exec(svg)![1]!
    .split(" ")
    .map(Number);
  expect(width / height).toBeCloseTo(sourceWidth! / sourceHeight!, 3);
});

test("export options save a transparent PNG at the selected width", async ({
  page,
}) => {
  await page.goto("/editor");
  await placeComponent(page, "resistor", { x: 340, y: 220 });
  const file = await openMenu(page, "File");
  await file.getByRole("button", { name: "Export options…" }).click();
  const dialog = page.getByRole("dialog", { name: "Export options" });
  await dialog.getByLabel("Format").selectOption("pdf");
  await dialog.getByLabel("Margin (drawing units)").fill("10000");
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "PDF page exceeds the 200-inch size limit",
  );
  await dialog.getByLabel("Margin (drawing units)").fill("2");
  await dialog.getByLabel("Format").selectOption("png");
  await dialog.getByLabel("Background").selectOption("transparent");
  await dialog.getByLabel("PNG size").selectOption("width");
  await dialog.getByLabel("Width (px)").fill("321");
  await expect(dialog.getByLabel("Output size")).toContainText("321 ×");
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  const stream = await (await download).createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const png = Buffer.concat(chunks);
  expect(png.readUInt32BE(16)).toBe(321);
  const alpha = await page.evaluate(
    async (bytes) => {
      const image = await createImageBitmap(
        new Blob([new Uint8Array(bytes)], { type: "image/png" }),
      );
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, 1, 1).data[3];
    },
    [...png],
  );
  expect(alpha).toBe(0);
});

test("export options size a PNG by DPI and record its print density", async ({
  page,
}) => {
  await page.goto("/editor");
  await placeComponent(page, "resistor", { x: 340, y: 220 });
  const svg = (await downloadBytes(page, "File", "Export SVG")).toString(
    "utf8",
  );
  const [, , width, height] = /viewBox="([^"]+)"/u
    .exec(svg)![1]!
    .split(" ")
    .map(Number);
  const file = await openMenu(page, "File");
  await file.getByRole("button", { name: "Export options…" }).click();
  const dialog = page.getByRole("dialog", { name: "Export options" });
  await dialog.getByLabel("PNG size").selectOption("dpi");
  const dpi = dialog.getByRole("spinbutton", { name: "DPI", exact: true });
  await dpi.fill("12345");
  await expect(dialog.getByLabel("Output size")).toContainText("12345 DPI");
  await dpi.fill("300");
  await expect(dialog.getByLabel("Output size")).toContainText("300 DPI");
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  const chunks: Buffer[] = [];
  for await (const chunk of await (await download).createReadStream()) {
    chunks.push(Buffer.from(chunk));
  }
  const png = Buffer.concat(chunks);
  expect(png.readUInt32BE(16)).toBe(Math.round((width! * 300) / 96));
  expect(png.readUInt32BE(20)).toBe(Math.round((height! * 300) / 96));
  const density = png.indexOf("pHYs");
  expect(density).toBeGreaterThan(8);
  expect(density).toBeLessThan(png.indexOf("IDAT"));
  expect(png.readUInt32BE(density - 4)).toBe(9);
  expect(png.readUInt32BE(density + 4)).toBe(11811);
  expect(png.readUInt32BE(density + 8)).toBe(11811);
  expect(png[density + 12]).toBe(1);
  expect(png.readUInt32BE(density + 13)).toBe(
    crc32(png.subarray(density, density + 13)),
  );
});

test("export options include only the selected objects and their labels", async ({
  page,
}) => {
  const project = createEmptyProject("svg-selection", "SVG selection");
  project.documents[0]!.instances = [160, 480].map((x, index) => ({
    id: `select-${index}`,
    reference: `R${index + 1}`,
    symbolId: "resistor",
    placement: { position: { x, y: 160 }, rotation: 0, mirror: "none" },
  }));
  await openProject(page, project, "svg-selection.icproj.json");
  await page.getByTestId("hit-select-0").click();
  const file = await openMenu(page, "File");
  await file.getByRole("button", { name: "Export options…" }).click();
  const dialog = page.getByRole("dialog", { name: "Export options" });
  await dialog.getByLabel("Format").selectOption("svg");
  await dialog.getByLabel("Scope").selectOption("selection");
  await dialog.getByLabel("Margin (drawing units)").fill("30");
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  const stream = await (await download).createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const svg = Buffer.concat(chunks).toString("utf8");
  expect(svg).toContain('data-object-id="select-0"');
  expect(svg).not.toContain('data-object-id="select-1"');
  const [, , width] = /viewBox="([^"]+)"/u
    .exec(svg)![1]!
    .split(" ")
    .map(Number);
  expect(width).toBeGreaterThan(60);
  expect(width).toBeLessThan(140);
});

test("prints the complete Cell and hides the editor controls", async ({
  page,
}) => {
  const project = createEmptyProject("print-drawing", "Print drawing");
  project.documents[0]!.instances = [0, 4000].map((x, index) => ({
    id: `print-${index}`,
    reference: `R${index + 1}`,
    symbolId: "resistor",
    placement: { position: { x, y: index * 500 }, rotation: 0, mirror: "none" },
  }));
  project.documents[0]!.annotations.push({
    id: "print-formula",
    kind: "instance-label",
    locked: false,
    content: {
      runs: [{ kind: "math", latex: "\\rule{1em}{2em}R", display: "inline" }],
    },
    anchor: { kind: "free", position: { x: 150, y: 60 } },
    alignment: "start",
    rotation: 0,
  });
  await openProject(page, project, "print-drawing.icproj.json");
  await page.evaluate(() => {
    window.print = () => window.dispatchEvent(new Event("beforeprint"));
  });
  const file = await openMenu(page, "File");
  await file.getByRole("button", { name: "Print drawing…" }).click();
  await expect(
    page.locator(".schematic-print-sheet [data-role='formula']"),
  ).toHaveCount(1);
  await expect(
    page.locator(".schematic-print-sheet [data-role='formula-pending']"),
  ).toHaveCount(0);
  await page.emulateMedia({ media: "print" });
  const sheet = page.locator(".schematic-print-sheet svg");
  await expect(sheet.locator('[data-object-id="print-0"]')).toHaveCount(1);
  await expect(sheet.locator('[data-object-id="print-1"]')).toHaveCount(1);
  await expect(page.getByTestId("project-menu")).toBeHidden();
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  await expect(sheet).toHaveCount(0);
});

test("PDF loads the needed font files together and reuses them on the next download", async ({
  page,
}) => {
  const project = createEmptyProject("pdf-fonts", "PDF fonts");
  project.documents[0]!.annotations.push({
    id: "font-probe",
    kind: "instance-label",
    locked: false,
    content: {
      runs: [
        { kind: "text", value: "Regular" },
        {
          kind: "span",
          style: "bold",
          children: [{ kind: "text", value: "Bold" }],
        },
      ],
    },
    anchor: { kind: "free", position: { x: 0, y: 0 } },
    alignment: "start",
    rotation: 0,
  });
  await openProject(page, project, "pdf-fonts.icproj.json");
  let requests = 0;
  let subsetRequests = 0;
  page.on("request", (request) => {
    if (/\/harfbuzz-subset[^/]*\.wasm$/u.test(new URL(request.url()).pathname))
      subsetRequests += 1;
  });
  let firstPending = false;
  let startedTogether = false;
  const secondRequest = Promise.withResolvers<void>();
  await page.route(
    /\/Metropolis-(?:Regular|Bold)[^/]*\.ttf$/u,
    async (route) => {
      requests += 1;
      if (requests === 1) {
        firstPending = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3000);
        });
        await Promise.race([secondRequest.promise, timeout]);
        clearTimeout(timer);
        firstPending = false;
      } else if (requests === 2) {
        startedTogether = firstPending;
        secondRequest.resolve();
      }
      await route.continue();
    },
  );
  await downloadBytes(page, "File", "Export PDF");
  await downloadBytes(page, "File", "Export PDF");
  expect(startedTogether).toBe(true);
  expect(requests).toBe(2);
  expect(subsetRequests).toBe(1);
});

test("PDF writes styled Chinese with embedded bold and oblique faces", async ({
  page,
}) => {
  const project = createEmptyProject("cjk-styles", "CJK styles");
  project.documents[0]!.annotations.push({
    id: "cjk-probe",
    kind: "instance-label",
    locked: false,
    content: {
      runs: [
        {
          kind: "span",
          style: "bold",
          children: [{ kind: "text", value: "增益" }],
        },
        {
          kind: "span",
          style: "italic",
          children: [{ kind: "text", value: "偏置" }],
        },
      ],
    },
    anchor: { kind: "free", position: { x: 0, y: 0 } },
    alignment: "start",
    rotation: 0,
  });
  await openProject(page, project, "cjk-styles.icproj.json");
  const loaded: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith(".ttf")) loaded.push(request.url());
  });
  const pdf = (await downloadBytes(page, "File", "Export PDF")).toString(
    "latin1",
  );
  expect(loaded.some((url) => /ICMCJK-A-Bold-[^/]+\.ttf$/u.test(url))).toBe(
    true,
  );
  expect(loaded.some((url) => /ICMCJK-A-Italic-[^/]+\.ttf$/u.test(url))).toBe(
    true,
  );
  expect(pdf).toMatch(/^%PDF-/u);
  expect(pdf.length).toBeLessThan(100_000);
});

test("right-drag frames a region and fits the camera to it transiently", async ({
  page,
}) => {
  await page.goto("/editor");
  await placeComponent(page, "resistor", { x: 320, y: 200 });

  const canvas = page.getByTestId("schematic-canvas");
  const box = await canvas.boundingBox();
  if (!box) throw new Error("Canvas is not measurable");
  const before = await canvas.getAttribute("viewBox");
  const status = page.getByTestId("status");

  await page.mouse.move(box.x + 220, box.y + 160);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(box.x + 420, box.y + 320, { steps: 4 });
  await expect(page.getByTestId("zoom-box")).toBeVisible();
  await page.mouse.up({ button: "right" });

  await expect(page.getByTestId("zoom-box")).toHaveCount(0);
  await expect(page.getByTestId("canvas-context-menu")).toHaveCount(0);
  await expect(canvas).not.toHaveAttribute("viewBox", before!);
  await expect(status).toHaveText("Zoomed to framed region");
  // Framing is a camera gesture: the document revision must not move.
  await expect(page.getByTestId("revision")).toHaveText("1");

  // A right click that never framed must not change the camera either.
  const framed = await canvas.getAttribute("viewBox");
  await page.mouse.move(box.x + 300, box.y + 240);
  await page.mouse.down({ button: "right" });
  await page.mouse.up({ button: "right" });
  await expect(canvas).toHaveAttribute("viewBox", framed!);
  await expect(page.getByTestId("canvas-context-menu")).toBeVisible();

  // Alt+left-drag frames the same region for environments whose system
  // software hooks the right button before the browser sees the drag.
  await page.keyboard.down("Alt");
  await page.mouse.move(box.x + 200, box.y + 140);
  await page.mouse.down();
  // Dismiss the non-modal menu without consuming this framing gesture.
  await expect(page.getByTestId("canvas-context-menu")).toHaveCount(0);
  await page.mouse.move(box.x + 460, box.y + 340, { steps: 4 });
  await expect(page.getByTestId("zoom-box")).toBeVisible();
  await page.mouse.up();
  await page.keyboard.up("Alt");

  await expect(page.getByTestId("zoom-box")).toHaveCount(0);
  await expect(canvas).not.toHaveAttribute("viewBox", framed!);
  await expect(status).toHaveText("Zoomed to framed region");
  await expect(page.getByTestId("revision")).toHaveText("1");
});

// Applying edited code in one undoable step is project-source-format's and
// project-code's ("commits authored code once…").
test("shows the complete Project Code and protects an invalid or stale draft", async ({
  page,
}) => {
  await page.goto("/editor");
  const original = createEmptyProject("project-code-e2e", "Project Code E2E");
  await openProjectFile(page, original, "project-code-e2e.icproj.json");
  await page.getByTestId("project-code-toggle").click();
  const projectCode = page.getByRole("textbox", { name: "Project code" });
  const apply = page.getByRole("button", { name: "Apply", exact: true });
  const reload = page.getByRole("button", { name: "Reload", exact: true });
  await expect(projectCode).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "Project Code", exact: true })
      .getByRole("heading"),
  ).toHaveCount(0);
  const projectEditor = page.locator(
    '.project-source-editor[data-language="json"]',
  );
  await expect(projectEditor.locator(".cm-lineNumbers")).toBeVisible();
  await expect(
    projectEditor.locator(".cm-gutterElement").filter({ hasText: /^1$/u }),
  ).toBeVisible();
  expect(
    await projectEditor.locator(".cm-content").evaluate((content) => {
      const colors = [getComputedStyle(content).color];
      for (const token of content.querySelectorAll("span"))
        colors.push(getComputedStyle(token).color);
      return new Set(colors).size;
    }),
  ).toBeGreaterThan(1);

  await projectCode.fill("{");
  await expect(apply).toBeDisabled();
  await expect(page.getByRole("alert")).toBeVisible();
  await reload.click();

  const staleDraft = structuredClone(original);
  staleDraft.name = "Draft Project";
  await projectCode.fill(JSON.stringify(staleDraft, null, 2));
  await renameProject(page, "Canvas changed");
  await expect(page.getByRole("alert")).toContainText("live Project changed");
  await expect(apply).toBeDisabled();
  await reload.click();
  await expect(projectCode).toContainText('"name": "Canvas changed"');
});

test("explains only unclear tool icons on hover, inside the window, and exposes panel keyboard shortcuts", async ({
  page,
}) => {
  await openEditor(page);
  const gallery = page.getByTestId("examples-toggle");
  await expect(gallery).not.toHaveAttribute("title");
  await expect(gallery).toHaveAttribute("aria-keyshortcuts", "G");
  // Labelled panel buttons and familiar icons say what they are: no tooltip.
  const tooltip = page.getByRole("tooltip");
  for (const testId of [
    "examples-toggle",
    "library-toggle",
    "draw-tool-text",
  ]) {
    await page.getByTestId(testId).hover();
    await expect(tooltip).toHaveCount(0);
  }
  // No Connect's icon does not, so it explains itself at once, inside even a
  // narrow window.
  await page.setViewportSize({ width: 560, height: 720 });
  await page.getByTestId("draw-tool-no-connect").hover();
  await expect(tooltip).toHaveText(
    "No Connect: mark intentionally unused pins",
  );
  const tooltipBounds = await tooltip.boundingBox();
  expect(tooltipBounds).not.toBeNull();
  expect(tooltipBounds!.x).toBeGreaterThanOrEqual(8);
  expect(tooltipBounds!.x + tooltipBounds!.width).toBeLessThanOrEqual(
    await page.evaluate(() => window.innerWidth - 8),
  );
  // That window hides the toolbar's labels, so their tooltips show them and
  // the buttons keep their names.
  await page.getByTestId("library-toggle").hover();
  await expect(tooltip).toHaveText("Library (B)");
  const properties = page.getByTestId("draw-tool-document-style");
  await properties.hover();
  await expect(tooltip).toHaveText("Properties");
  await expect(properties).toHaveAccessibleName("Properties");
  await page.setViewportSize({ width: 1280, height: 720 });

  // B and N toggle their panels the same way (editor-shortcuts maps all three).
  const initialPressed = await gallery.getAttribute("aria-pressed");
  await page.keyboard.press("g");
  await expect(gallery).toHaveAttribute(
    "aria-pressed",
    initialPressed === "true" ? "false" : "true",
  );
  await page.keyboard.press("g");
  await expect(gallery).toHaveAttribute("aria-pressed", initialPressed!);
});

test("keeps insertion, selection and inspection from resizing the canvas, and typing from triggering shortcuts", async ({
  page,
}) => {
  await page.goto("/editor");
  await revealPropertiesShelf(page);
  const canvas = page.getByTestId("schematic-canvas");
  const width = (await canvas.boundingBox())!.width;

  // Selecting a placed component leaves the explicitly collapsed inspector
  // collapsed; it must not change the canvas width.
  await placeComponent(page, "resistor", { x: 280, y: 180 });
  await expect(page.getByTestId("hit-R1")).toBeVisible();
  expect((await canvas.boundingBox())!.width).toBe(width);

  await page.keyboard.press("i");
  const dialog = page.getByRole("dialog", { name: "Insert Component" });
  await expect(dialog).toBeVisible();
  expect((await canvas.boundingBox())!.width).toBe(width);
  // Typing in the search field never reaches the canvas: R does not rotate.
  const search = dialog.getByLabel("Component search");
  await search.fill("r");
  await page.keyboard.press("r");
  await expect(page.getByTestId("revision")).toHaveText("1");
  await search.fill("pmos");
  await dialog.getByTestId("insert-component-pmos").click();
  await canvas.click({ position: { x: 420, y: 260 } });

  await expect(
    page.getByRole("complementary", { name: "Properties" }),
  ).toBeVisible();
  await revealPropertiesShelf(page);
  await page.getByTestId("selection-shelf").click();
  // Opening the dock changes its CSS width through a short transition. Poll
  // the resulting canvas geometry rather than sampling before that transition
  // has started.
  await expect
    .poll(async () => (await canvas.boundingBox())?.width ?? 0)
    .toBeLessThan(width);
  await expect(page.getByTestId("selection-shelf")).toContainText("M1");
});

// The header's menu groups and its retired tools are App.test's; this is
// the hover colour, one-open-menu focus and the served PWA manifest.
test("keeps the command surface compact, its menus dismissable, and publishes PWA metadata", async ({
  page,
}) => {
  await page.goto("/editor");
  // Publish rests in soft blue and turns solid blue under the pointer
  // (#1612); the app-wide button hover once turned it grey instead.
  const publish = page
    .locator(".app-chrome-actions")
    .getByTestId("publish-gallery-button");
  // Read the settled colour: a running transition still reports its start.
  const fill = () =>
    publish.evaluate((element) => {
      for (const animation of element.getAnimations()) animation.finish();
      return getComputedStyle(element).backgroundColor;
    });
  expect(await fill()).toBe("rgba(35, 131, 226, 0.1)");
  await publish.hover();
  await expect.poll(fill).toBe("rgb(35, 131, 226)");

  // Header menus, one open at a time; a blank canvas click or Escape
  // dismisses them without navigating away.
  await expect(page.getByTestId("copy-netlist")).toBeHidden();
  const netlist = await openMenu(page, "Netlist");
  await expect(netlist.getByTestId("copy-netlist")).toBeVisible();
  const file = await openMenu(page, "File");
  await expect(file.getByTestId("check-and-save")).toBeVisible();
  await expect(page.getByTestId("copy-netlist")).toBeHidden();
  const menu = page.getByTestId("project-menu");
  await page
    .getByTestId("schematic-canvas")
    .click({ position: { x: 400, y: 300 } });
  await expect(menu).not.toHaveAttribute("open", "");
  await openMenu(page, "File");
  await page.keyboard.press("Escape");
  await expect(menu).not.toHaveAttribute("open", "");
  await expect(page.getByTestId("draw-toolbar")).toBeVisible();

  expect(await page.locator('link[rel="manifest"]').getAttribute("href")).toBe(
    "/manifest.webmanifest",
  );
  expect(
    await (await page.request.get("/manifest.webmanifest")).json(),
  ).toMatchObject({
    name: "Analog Canvas",
    display: "standalone",
    theme_color: "#2383e2",
    icons: [
      { src: "./icon-192.png?v=nmos-4", sizes: "192x192", purpose: "any" },
      { src: "./icon-512.png?v=nmos-4", sizes: "512x512", purpose: "any" },
    ],
  });
});

test("shows first-party visitor analytics without tracking the dashboard itself", async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem("theme", "dark"));
  // An administrator: the page asks the session before the admin count.
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({
      json: {
        user: {
          id: "admin-1",
          displayName: "Admin",
          provider: "google",
          isAdmin: true,
        },
      },
    }),
  );
  await page.route("**/api/auth/admin/stats", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ registeredAccounts: 42 }),
    });
  });
  let dashboardTracked = false;
  await page.route("**/api/track", async (route) => {
    dashboardTracked = true;
    await route.fulfill({ status: 204 });
  });
  await page.route("**/api/analytics", async (route) => {
    const countries = [
      "CN",
      "US",
      "GB",
      "DE",
      "FR",
      "JP",
      "SG",
      "CA",
      "AU",
      "IN",
      "NZ",
    ].map((code, index) => ({ code, pv: 12 - index, uv: 11 - index }));
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        generatedAt: "2026-08-12T00:00:00.000Z",
        totals: { pv: 12, uv: 7 },
        today: { date: "2026-08-12", pv: 3, uv: 2 },
        days: [
          { date: "2026-05-15", pv: 1, uv: 1 },
          { date: "2026-08-12", pv: 3, uv: 2 },
        ],
        countries,
        points: [{ lat: 40, lng: 116, count: 8 }],
        paths: [{ path: "/", pv: 12, uv: 7 }],
        sources: [{ source: "direct-or-unknown", pv: 12, uv: 7 }],
        breakdownStartedAt: "2026-08-12T00:00:00.000Z",
        breakdownTotals: {
          countries: { pv: 12, uv: 7 },
          sources: { pv: 12, uv: 7 },
          pages: { pv: 12, uv: 7 },
        },
      }),
    });
  });

  await page.goto("/analytics");
  await expect(page.getByRole("heading", { name: "Analytics" })).toBeVisible();
  await expect(page.getByRole("link", { name: "MaxMind" })).toHaveAttribute(
    "href",
    "https://www.maxmind.com/",
  );
  await expect(page.getByText("Registered accounts")).toBeVisible();
  await expect(page.getByText("42", { exact: true })).toBeVisible();
  await expect(page).toHaveTitle("Analytics — Analog Canvas");
  await expect(
    page.getByRole("link", { name: "Back to the Gallery" }),
  ).toHaveAttribute("href", "/");
  await expect(page.getByRole("textbox", { name: "From" })).toHaveValue(
    "2026-05-15",
  );
  await expect(
    page.getByRole("textbox", { name: "To", exact: true }),
  ).toHaveValue("2026-08-12");
  await expect(
    page.getByRole("button", { name: "Last 90 days" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "ISO 3166 Code" }),
  ).toBeVisible();
  await expect(page.getByText("China")).toBeVisible();
  await expect(page.getByText("New Zealand")).toHaveCount(0);
  await page.getByRole("button", { name: "Show all 11" }).click();
  await expect(page.getByText("New Zealand")).toBeVisible();
  // Without Agent data the page is as it was before (#2792).
  await expect(page.locator("#agent-edits")).toHaveCount(0);
  await expect(page.getByText(/agent/i)).toHaveCount(0);

  const themeSwitch = page.getByRole("button", {
    name: "Switch to light theme",
  });
  await themeSwitch.click();
  await expect(page.locator("html")).toHaveClass(/light/);
  await expect(
    page.getByRole("button", { name: "Switch to dark theme" }),
  ).toBeVisible();
  expect(dashboardTracked).toBe(false);
});

/** A summary from a Worker that collects Agent edits (#2749). */
function summaryWithAgent(agent: {
  since: string;
  from: string;
  to: string;
  all: { projects: number; edits: number; sessions: number };
  external: { projects: number; edits: number; sessions: number };
  days: {
    date: string;
    all: number;
    external: number;
    projects: number;
    sessions: number;
    traffic?: Record<string, number>;
  }[];
  traffic?: Record<"all" | "external", Record<string, number>>;
}) {
  return {
    generatedAt: `${agent.to}T09:41:00.000Z`,
    totals: { pv: 12, uv: 7 },
    today: { date: agent.to, pv: 3, uv: 2 },
    days: [{ date: agent.to, pv: 3, uv: 2 }],
    countries: [],
    points: [],
    paths: [],
    sources: [],
    breakdownStartedAt: "2026-08-12T00:00:00.000Z",
    breakdownTotals: {
      countries: { pv: 0, uv: 0 },
      sources: { pv: 0, uv: 0 },
      pages: { pv: 0, uv: 0 },
    },
    agent,
  };
}

/** Agent traffic totals, 0 unless given. */
function agentTraffic(totals: Record<string, number> = {}) {
  return {
    requests: 0,
    requestBytes: 0,
    responseBytes: 0,
    toolCalls: 0,
    toolCallRequests: 0,
    toolTextInputTokens: 0,
    toolTextOutputTokens: 0,
    mcpRequests: 0,
    legacyMcpRequests: 0,
    ...totals,
  };
}

/** One Agent day: edits, and as many projects and sessions as edits / 4. */
function agentDay(
  date: string,
  edits: number,
  traffic?: Record<string, number>,
) {
  return {
    date,
    all: edits,
    external: edits,
    projects: Math.ceil(edits / 4),
    sessions: Math.ceil(edits / 4),
    ...(traffic ? { traffic: agentTraffic(traffic) } : {}),
  };
}

test("shows Agents as a strip of figures above their days, below the traffic (#2749)", async ({
  page,
}) => {
  const days = Array.from({ length: 30 }, (_, index) =>
    agentDay(
      new Date(Date.UTC(2026, 11, 8 + index)).toISOString().slice(0, 10),
      index === 29 ? 0 : 10 + index,
    ),
  );
  let loaded = false;
  page.on("load", () => (loaded = true));
  await page.route("**/api/analytics", async (route) => {
    // As on a slow network: the figures arrive after the page has loaded.
    await expect.poll(() => loaded).toBe(true);
    await route.fulfill({
      json: summaryWithAgent({
        since: "2026-12-01",
        from: "2026-12-08",
        to: "2027-01-06",
        all: { projects: 48, edits: 2316, sessions: 99 },
        external: { projects: 37, edits: 412, sessions: 58 },
        days,
      }),
    });
  });

  // A short window puts the section below the fold until its anchor scrolls.
  await page.setViewportSize({ width: 1280, height: 360 });
  await page.goto("/analytics#agent-edits");
  const section = page.locator("#agent-edits");
  await expect(
    section.getByRole("heading", { name: "Agents" }),
  ).toBeInViewport();
  await expect(section.getByText("Last 30 days")).toBeVisible();
  const strip = section.getByTestId("analytics-agent-strip");
  await expect(strip.locator("dt")).toHaveText([
    "Edits",
    "Projects",
    "Sessions",
  ]);
  const figures = strip.locator(".analytics-agent-figure");
  await expect(figures).toHaveText(["2,316", "48", "99"]);
  // Each figure says what it counts; the footnote is one line.
  await expect(strip.locator(".analytics-agent-note")).toHaveText([
    "agent requests that changed a drawing",
    "drawings edited, one per owner",
    "agent sessions that edited",
  ]);
  await expect(section.locator("p.analytics-note")).toHaveText(
    "2026-12-08 – 2027-01-06 UTC · every agent session, except browsers that opt out · local-folder agents never reach the site",
  );
  await expect(
    section.getByText(/outside the team|with the team/iu),
  ).toHaveCount(0);
  // One bar a day with edits; a day without draws none.
  const edits = strip.getByRole("img", { name: /^Edits per day: / });
  await expect(edits).toHaveAttribute(
    "aria-label",
    /^Edits per day: 2026-12-08 10, 2026-12-09 11, .* 2027-01-06 0$/u,
  );
  await expect(edits.locator(".analytics-agent-bar")).toHaveCount(29);

  // Pointing at a day reads that day across the strip, then lets go.
  await section.scrollIntoViewIfNeeded();
  await edits.locator(".analytics-agent-hit").nth(2).hover();
  await expect(figures).toHaveText(["12", "3", "3"]);
  await expect(strip.locator(".analytics-agent-day").first()).toHaveText(
    "12-10",
  );
  await page.mouse.move(0, 0);
  await expect(figures).toHaveText(["2,316", "48", "99"]);
  await expect(strip.locator(".analytics-agent-day")).toHaveCount(0);

  // The section closes the page, below the traffic and its breakdowns.
  const order = await page
    .locator("main h2")
    .evaluateAll((headings) => headings.map((h) => h.textContent));
  expect(order.indexOf("Agents")).toBeGreaterThan(
    order.indexOf("Daily traffic"),
  );
  expect(order.at(-1)).toBe("Agents");
});

test("adds API requests, then MCP tool calls and their estimated tokens, as they are collected (#2794, #2795)", async ({
  page,
}) => {
  let tools = false;
  await page.route("**/api/analytics", (route) => {
    const calls = tools
      ? {
          toolCalls: 6_912,
          toolCallRequests: 14_774,
          toolTextInputTokens: 412_000,
          toolTextOutputTokens: 2_688_000,
        }
      : {};
    return route.fulfill({
      json: summaryWithAgent({
        since: "2026-12-01",
        from: "2026-12-08",
        to: "2027-01-06",
        all: { projects: 48, edits: 2316, sessions: 99 },
        external: { projects: 37, edits: 412, sessions: 58 },
        days: [agentDay("2027-01-06", 3, { requests: 18_240, ...calls })],
        traffic: {
          all: agentTraffic({
            requests: 18_240,
            requestBytes: 120_000_000,
            responseBytes: 780_000_000,
            ...calls,
          }),
          external: agentTraffic({ requests: 6_120 }),
        },
      }),
    });
  });
  await page.goto("/analytics#agent-edits");
  const strip = page.getByTestId("analytics-agent-strip");
  await expect(strip.locator("dt")).toHaveText([
    "Edits",
    "Projects",
    "Sessions",
    "API requests",
  ]);
  await expect(strip.locator(".analytics-agent-figure").nth(3)).toHaveText(
    "18,240",
  );
  await expect(strip.locator(".analytics-agent-note").nth(3)).toHaveText(
    "120 MB in · 780 MB out",
  );
  // Tool calls and token estimates wait for data from a newer MCP (#2795).
  await expect(
    page.locator("#agent-edits").getByText(/tool|token/iu),
  ).toHaveCount(0);
  // Clients are told apart only once the relay reports them.
  await expect(page.getByText("Requests by client")).toHaveCount(0);

  tools = true;
  await page.reload();
  await expect(strip.locator("dt")).toHaveText([
    "Edits",
    "Projects",
    "Sessions",
    "API requests",
    "MCP tool calls",
    "Tool-text tokens (est.)",
  ]);
  await expect(strip.locator(".analytics-agent-figure").nth(4)).toHaveText(
    "6,912",
  );
  await expect(strip.locator(".analytics-agent-figure").nth(5)).toHaveText(
    "3.1 M",
  );
  await expect(strip.locator(".analytics-agent-note").nth(4)).toHaveText(
    "from MCP 0.17.138 on",
  );
  await expect(strip.locator(".analytics-agent-note").nth(5)).toHaveText(
    "0.4 M in · 2.7 M out · o200k_base",
  );
});

test("splits requests by client from the first day the relay told them apart (#2749)", async ({
  page,
}) => {
  await page.route("**/api/analytics", (route) =>
    route.fulfill({
      json: summaryWithAgent({
        since: "2026-12-07",
        from: "2026-12-07",
        to: "2026-12-09",
        all: { projects: 3, edits: 9, sessions: 3 },
        external: { projects: 3, edits: 9, sessions: 3 },
        days: [
          // Counted before the relay told clients apart: left out.
          agentDay("2026-12-07", 3, { requests: 500 }),
          agentDay("2026-12-08", 3, {
            requests: 100,
            mcpRequests: 40,
            legacyMcpRequests: 30,
          }),
          agentDay("2026-12-09", 3, {
            requests: 100,
            mcpRequests: 20,
            legacyMcpRequests: 10,
          }),
        ],
        traffic: {
          all: agentTraffic({
            requests: 700,
            mcpRequests: 60,
            legacyMcpRequests: 40,
          }),
          external: agentTraffic({ requests: 700 }),
        },
      }),
    }),
  );
  await page.goto("/analytics#agent-edits");
  const clients = page.locator(".analytics-agent-clients");
  await expect(
    clients.getByText("Requests by client since 2026-12-08"),
  ).toBeVisible();
  await expect(clients.locator("li")).toHaveText([
    "MCP 0.17.138+ 10%",
    "Older MCP 20%",
    "Direct HTTP 70%",
  ]);
  await expect(clients.locator(".analytics-agent-mix > span")).toHaveCount(3);
});

test("keeps a day's bar narrow while few days are collected (#2792)", async ({
  page,
}) => {
  await page.route("**/api/analytics", (route) =>
    route.fulfill({
      json: summaryWithAgent({
        since: "2026-12-07",
        from: "2026-12-07",
        to: "2026-12-07",
        all: { projects: 2, edits: 2, sessions: 2 },
        external: { projects: 1, edits: 1, sessions: 1 },
        days: [agentDay("2026-12-07", 2)],
      }),
    }),
  );
  await page.goto("/analytics#agent-edits");
  await expect(
    page.locator("#agent-edits").getByText("Last 1 day"),
  ).toBeVisible();
  const spark = page.getByRole("img", { name: /^Edits per day: / });
  const frame = (await spark.boundingBox())!;
  const bar = (await spark.locator(".analytics-agent-bar").boundingBox())!;
  // A lone day is a bar, not a block the width of the cell.
  expect(bar.width).toBeLessThan(frame.width / 10);
});

// The settings code, its sixteen bounded choices, the serialized shape and
// Defaults are document-settings-code's; this is the docked surface.
test("docked Properties JSON is the only global configuration surface", async ({
  page,
}) => {
  await page.goto("/editor");
  await placeComponent(page, "resistor", { x: 320, y: 220 });
  const label = page.locator('[data-kind="instance-label"]').first();
  await expect(label).toHaveAttribute("font-size", "15.116");

  // Properties is the visible, non-modal home for current-Cell Port tools and
  // the single copyable Properties JSON surface.
  const propertiesButton = page.getByTestId("draw-tool-document-style");
  await expect(propertiesButton).toHaveText("Properties");
  await clickDrawTool(page, "document-style");
  const settings = page.getByLabel("Document settings");
  await expect(settings).toBeVisible();
  await expect(page.getByTestId("hit-R1")).toBeVisible();
  await expect(settings.getByLabel("Editable Properties code")).toBeVisible();

  // The subscript preview draws a real lowered suffix, not Unicode scripts.
  await settings
    .getByRole("button", {
      name: "Show Subscript after first letter previews",
    })
    .click();
  const subscriptOption = page
    .getByRole("listbox", { name: "Subscript after first letter previews" })
    .getByRole("option", { name: /Subscript after the first letter/u });
  const subscriptFirst = subscriptOption.locator(
    ".cm-property-label-preview-first",
  );
  const subscriptSuffix = subscriptOption.locator(
    ".cm-property-label-preview-suffix[data-subscript]",
  );
  await expect(subscriptSuffix).toHaveText("in");
  const firstBox = (await subscriptFirst.boundingBox())!;
  const suffixBox = (await subscriptSuffix.boundingBox())!;
  expect(suffixBox.height).toBeGreaterThan(0);
  expect(suffixBox.y).toBeGreaterThan(firstBox.y + 6);
  await expect(subscriptOption).not.toContainText("ᵢₙ");
  await page.keyboard.press("Escape");

  // A preview choice is applied to the live drawing, and Defaults undoes it.
  await settings
    .getByRole("button", { name: "Show Font size previews" })
    .click();
  await page
    .getByRole("listbox", { name: "Font size previews" })
    .getByRole("option", { name: /^1\.5×/u })
    .click();
  await expect(label).toHaveAttribute("font-size", "22.674");
  await expectStatus(page, "Updated Properties code");
  await settings.getByRole("button", { name: "Defaults", exact: true }).click();
  await expect(label).toHaveAttribute("font-size", "15.116");

  // Object Properties replace global document settings instead of stacking
  // a second code editor below them.
  await page.keyboard.press("q");
  await expect(settings).toHaveCount(0);
  await expect(page.getByLabel("Editable Canvas property code")).toBeVisible();

  // A project code panel owns the same right-side workspace and closes the
  // global settings surface rather than restoring it under the Netlist.
  await clickDrawTool(page, "document-style");
  await expect(settings).toBeVisible();
  await page.getByTestId("netlist-panel-toggle").click();
  await expect(settings).toHaveCount(0);
  await expect(propertiesButton).toHaveAttribute("aria-pressed", "false");
  await expect(
    page.getByRole("complementary", { name: "Properties" }),
  ).toHaveCount(0);
});

test("Fit View keeps the drawing clear of the Properties dock", async ({
  page,
}) => {
  // Below 860px the Properties dock stops being a column and floats over the
  // canvas — the half-screen case where fitting to the element hid work.
  await page.setViewportSize({ width: 800, height: 800 });
  await page.goto("/editor");
  const canvas = page.getByTestId("schematic-canvas");

  await placeComponent(page, "resistor", { x: 120, y: 160 });
  await placeComponent(page, "capacitor", { x: 320, y: 260 });
  await placeComponent(page, "resistor", { x: 520, y: 360 });
  await page.keyboard.press("Escape");

  // Open Properties so it floats over the canvas at full width.
  await canvas.click({ position: { x: 120, y: 160 } });
  await openSelectionShelf(page);
  const dock = page.locator(".selection-dock");
  // The dock animates open over 160ms; measure the settled width.
  await expect
    .poll(async () => (await dock.boundingBox())?.width ?? 0)
    .toBeGreaterThan(120);
  const dockBox = (await dock.boundingBox())!;

  await page.keyboard.press("Escape");
  await page.keyboard.press("f");

  // Every symbol has to land left of the dock: the canvas runs underneath it,
  // so fitting to the element alone put part of the drawing out of sight.
  const rights = await page
    .locator('[data-layer="symbols"] [data-object-id]')
    .evaluateAll((elements) =>
      elements.map((element) => element.getBoundingClientRect().right),
    );
  expect(rights).toHaveLength(3);
  for (const right of rights) expect(right).toBeLessThanOrEqual(dockBox.x);
});

test("Project Info holds the circuit's details and its reference picture, and folds onto its bottom edge", async ({
  page,
}) => {
  await page.goto("/editor?new=1");
  const panel = await openProjectInfo(page);
  // One window for the name, the description and the picture; the Cell is
  // renamed in the hierarchy, not here.
  await expect(
    panel.getByRole("textbox", { name: "Circuit name", exact: true }),
  ).toBeVisible();
  await expect(panel).not.toContainText("Current Cell");
  await expect(panel).toContainText("Reference picture");
  await expect(page.getByRole("dialog", { name: "Project Info" })).toHaveCount(
    0,
  );
  await expect(page.getByTestId("statusbar-reference")).toHaveText(
    "Project Info",
  );

  // Picture only: the details fold away and come back.
  await panel
    .getByRole("button", { name: "Picture only", exact: true })
    .click();
  await expect(
    panel.getByRole("textbox", { name: "Circuit name", exact: true }),
  ).toBeHidden();
  await expect(panel).toContainText("Reference picture");
  await panel
    .getByRole("button", { name: "Show details", exact: true })
    .click();
  await expect(
    panel.getByRole("textbox", { name: "Circuit name", exact: true }),
  ).toBeVisible();

  // Folded, the title bar rests on the window's bottom edge.
  const open = (await panel.boundingBox())!;
  await panel.getByRole("button", { name: "Fold", exact: true }).click();
  await expect(panel).toHaveClass(/folded/u);
  const folded = (await panel.boundingBox())!;
  expect(folded.height).toBeLessThan(60);
  expect(folded.x).toBeCloseTo(open.x, 0);
  expect(folded.width).toBeCloseTo(open.width, 0);
  expect(folded.y + folded.height).toBeCloseTo(open.y + open.height, 0);
  // Unfolded, it opens upward to where it was.
  await panel.getByRole("button", { name: "Unfold", exact: true }).click();
  await expect(panel).not.toHaveClass(/folded/u);
  const reopened = (await panel.boundingBox())!;
  expect(reopened.y).toBeCloseTo(open.y, 0);
  expect(reopened.height).toBeCloseTo(open.height, 0);
  await closeProjectInfo(page);
});

test("shows Analytics totals while the world map is still downloading (#2851)", async ({
  page,
}) => {
  const summary = summaryWithAgent({
    since: "2026-12-01",
    from: "2026-12-01",
    to: "2026-12-10",
    all: { projects: 0, edits: 0, sessions: 0 },
    external: { projects: 0, edits: 0, sessions: 0 },
    days: [],
  });
  await page.route("**/api/analytics", (route) =>
    route.fulfill({ json: summary }),
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    /\/WorldHeatmap(?:-[^/]+\.js|\.tsx)(?:\?.*)?$/u,
    async (route) => {
      await held;
      await route.continue();
    },
  );
  await page.goto("/analytics", { waitUntil: "commit" });
  try {
    await expect(page.locator(".analytics-head time")).toHaveAttribute(
      "datetime",
      summary.generatedAt,
    );
    await expect(
      page.getByRole("img", { name: "World heatmap of request origins" }),
    ).toHaveCount(0);
  } finally {
    release();
  }
  await expect(
    page.getByRole("img", { name: "World heatmap of request origins" }),
  ).toBeVisible();
});

test("requests the keyed Analytics summary while its page module is pending (#2851)", async ({
  page,
}) => {
  let reads = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    /\/AnalyticsPage(?:-[^/]+\.js|\.tsx)(?:\?.*)?$/u,
    async (route) => {
      await held;
      await route.continue();
    },
  );
  await page.route("**/api/analytics?key=sample", (route) => {
    reads++;
    return route.fulfill({ status: 503 });
  });
  await page.goto("/analytics?key=sample", { waitUntil: "commit" });
  try {
    await expect.poll(() => reads).toBe(1);
  } finally {
    release();
  }
  await expect(page.locator(".analytics-error")).toBeVisible();
  await page.getByRole("button", { name: "Retry" }).click();
  await expect.poll(() => reads).toBe(2);
});
