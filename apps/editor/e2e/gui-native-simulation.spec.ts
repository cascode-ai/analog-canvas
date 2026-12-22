import { test, expect } from "@playwright/test";
import type { parseProject } from "@icm/project-protocol";
import { readSimulationData } from "@icm/spice-run";
import { exportedProject } from "./editor-fixtures.js";
import {
  completedNgspiceRun,
  dividerOpRawfile,
  folderFile,
  ngspiceCapabilities,
  ngspiceDividerProject,
  openSimulation,
  profile,
  rcExample,
} from "./simulation-e2e-fixtures.js";

test("GUI retains the sign-in failure after a rejected run is read again", async ({
  page,
}) => {
  const project = await ngspiceDividerProject(
    "sign-in-rejected",
    "Sign-in rejected",
  );
  await page.route("**/api/simulate", (route) => {
    if (route.request().postDataJSON().operation === "capabilities")
      return route.fulfill({ json: ngspiceCapabilities() });
    return route.fulfill({
      status: 401,
      json: {
        error: "SIGN_IN_REQUIRED",
        message: "Sign in to run simulations",
      },
    });
  });
  const panel = await openSimulation(
    page,
    project,
    "sign-in-rejected.icproj.json",
  );
  await panel.getByRole("button", { name: "Run", exact: true }).click();
  await expect(panel.getByRole("status")).toHaveText("failed");
  await expect(panel).toContainText("Sign in to run simulations");
  await expect(panel).not.toContainText("SIMULATION_DETAILS_INVALID");
  await expect(
    panel.getByRole("tab", { name: "Console", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
});

test("GUI shows unconstrained ngspice measurements and opens their source Spec line", async ({
  page,
}) => {
  const project = await ngspiceDividerProject(
    "ngspice-specs",
    "ngspice measurements",
  );
  const entry = folderFile(project.simulationFolders[0]!);
  entry.text = entry.text.replace(
    "op\n",
    "op\n* @spec v_mid unit=V\nmeas op v_mid find v(mid)\n",
  );
  await page.route("**/api/simulate", async (route) => {
    const input = route.request().postDataJSON();
    if (input.operation === "capabilities")
      return route.fulfill({ json: ngspiceCapabilities() });
    const result = await completedNgspiceRun(input);
    result.log += "\nv_mid = 5.000000e-01\n";
    return route.fulfill({ json: result });
  });
  const panel = await openSimulation(
    page,
    project,
    "ngspice-specs.icproj.json",
  );
  await panel.getByRole("button", { name: "Run", exact: true }).click();
  await expect(panel.getByRole("status")).toHaveText("completed");
  await panel.getByRole("tab", { name: "Specs", exact: true }).click();
  await panel.locator(".simulation-spec-other summary").click();
  const measurement = panel.getByRole("button", {
    name: "v_mid",
    exact: true,
  });
  await expect(measurement).toBeVisible();
  await expect(panel.locator(".simulation-spec-other")).toContainText(
    "Measured only",
  );
  await measurement.click();
  await expect(panel).not.toContainText("earlier source snapshot");
  // Taking the run's evidence away leaves its results on screen.
  await panel.getByRole("tab", { name: "Specs", exact: true }).click();
  const downloaded = page.waitForEvent("download");
  await panel
    .getByRole("treeitem", { name: /^Folder / })
    .first()
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Download complete run…" }).click();
  await downloaded;
  await expect(panel.locator(".simulation-spec-other")).toBeVisible();
});

test("GUI creates an offline experiment with the default SKY130 ngspice identity", async ({
  page,
}) => {
  const project = rcExample();
  project.simulationFolders = [];
  await page.route("**/api/simulate", (route) =>
    route.fulfill({
      json: {
        configured: false,
        rawfileCollection: "declared-single-ascii",
        inputs: ["source"],
        analyses: ["op"],
        parsedAnalyses: ["op"],
        profiles: [],
        maxTimeoutMs: 15000,
        maxInputBytes: 1048576,
        cancel: true,
      },
    }),
  );
  const panel = await openSimulation(
    page,
    project,
    "no-experiments.icproj.json",
  );
  await panel
    .getByRole("button", { name: "Set up manually", exact: true })
    .click();
  const name = panel.getByRole("textbox", {
    name: "New simulation folder name",
  });
  await name.fill("SPICE first experiment");
  await name.press("Enter");
  await expect(
    panel.getByRole("treeitem", {
      name: "Folder SPICE first experiment",
      exact: true,
    }),
  ).toBeVisible();
  const saved: ReturnType<typeof parseProject> = await exportedProject(page);
  const folder = saved.simulationFolders[0]!;
  const config = JSON.parse(folderFile(folder, folder.input.configPath).text);
  expect(config).toEqual({
    version: 2,
    environment: { profileId: profile.id },
  });
  const entry = folderFile(folder).text;
  expect(entry).toContain(".control");
  expect(entry).toContain("\nop\n");
});

const MULTI_ANALYSIS_RAWFILE = [
  dividerOpRawfile.trim().replace("v(mid)", "v(out)"),
  [
    "Title: divider tran",
    "Date: Sun Dec 13 2026",
    "Plotname: Transient Analysis",
    "Flags: real",
    "No. Variables: 3",
    "No. Points: 4",
    "Variables:",
    "\t0\ttime\ttime",
    "\t1\tv(in)\tvoltage",
    "\t2\tv(out)\tvoltage",
    "Values:",
    " 0\t0.000000e+00",
    "\t0.000000e+00",
    "\t0.000000e+00",
    "",
    " 1\t1.000000e-06",
    "\t1.000000e+00",
    "\t5.000000e-01",
    "",
    " 2\t2.000000e-06",
    "\t1.000000e+00",
    "\t5.000000e-01",
    "",
    " 3\t3.000000e-06",
    "\t0.000000e+00",
    "\t0.000000e+00",
    "",
  ].join("\n"),
  [
    "Title: divider dc",
    "Date: Sun Dec 13 2026",
    "Plotname: DC transfer characteristic",
    "Flags: real",
    "No. Variables: 2",
    "No. Points: 3",
    "Variables:",
    "\t0\tv-sweep\tvoltage",
    "\t1\tv(out)\tvoltage",
    "Values:",
    " 0\t0.000000e+00",
    "\t0.000000e+00",
    "",
    " 1\t5.000000e-01",
    "\t2.500000e-01",
    "",
    " 2\t1.000000e+00",
    "\t5.000000e-01",
    "",
  ].join("\n"),
  [
    "Title: divider ac",
    "Date: Sun Dec 13 2026",
    "Plotname: AC Analysis",
    "Flags: complex",
    "No. Variables: 2",
    "No. Points: 3",
    "Variables:",
    "\t0\tfrequency\tfrequency",
    "\t1\tv(out)\tvoltage",
    "Values:",
    " 0\t1.000000e+01,0.000000e+00",
    "\t5.000000e-01,0.000000e+00",
    "",
    " 1\t1.000000e+03,0.000000e+00",
    "\t3.535534e-01,-3.535534e-01",
    "",
    " 2\t1.000000e+05,0.000000e+00",
    "\t5.000000e-03,-5.000000e-02",
    "",
  ].join("\n"),
].join("\n");

test("GUI plots interactive transient/DC/AC waveforms and toggles read-only DC OP canvas overlay (#2693)", async ({
  page,
}) => {
  const project = await ngspiceDividerProject(
    "sim-ux-waveforms",
    "Simulation UX waveforms",
  );
  const reading = readSimulationData(MULTI_ANALYSIS_RAWFILE);
  expect(reading.status).toBe("read");
  if (reading.status !== "read") return;

  await page.route("**/api/simulate", async (route) => {
    const input = route.request().postDataJSON();
    if (input.operation === "capabilities") {
      return route.fulfill({
        json: ngspiceCapabilities(["op", "dc", "tran", "ac"]),
      });
    }
    const base = await completedNgspiceRun(input);
    return route.fulfill({
      json: {
        ...base,
        data: reading.data,
        rawfile: MULTI_ANALYSIS_RAWFILE,
      },
    });
  });

  const panel = await openSimulation(
    page,
    project,
    "sim-ux-waveforms.icproj.json",
  );
  const beforeExport = JSON.stringify(await exportedProject(page));

  await panel.getByRole("button", { name: "Run", exact: true }).click();
  await expect(panel.getByRole("status")).toHaveText("completed");

  // Waveforms tab opens automatically for waveform runs without Specs
  await expect(panel.getByTestId("waveform-plot-primary")).toBeVisible();
  const cursorReadout = panel.getByTestId("waveform-cursor-readout");
  await expect(cursorReadout).toContainText("ΔX");
  await expect(cursorReadout).toContainText("1/|ΔX|");

  // Zoom in & Reset controls work
  await panel.getByRole("button", { name: "Zoom in", exact: true }).click();
  const resetZoom = panel.getByRole("button", {
    name: "Reset zoom",
    exact: true,
  });
  await expect(resetZoom).toBeEnabled();
  await resetZoom.click();
  await expect(resetZoom).toBeDisabled();

  // Switch to DC sweep and then AC Bode (magnitude dB + phase ° in Log X)
  await panel.getByLabel("Waveform analysis").selectOption("dc-2");
  await expect(panel.getByTestId("waveform-plot-primary")).toBeVisible();
  await panel.getByLabel("Waveform analysis").selectOption("ac-3");
  await expect(panel.getByTestId("waveform-plot-primary")).toBeVisible();
  await expect(panel.getByTestId("waveform-plot-phase")).toBeVisible();
  await expect(cursorReadout).toContainText("dB/dec");
  await expect(
    panel.getByRole("button", { name: "Log X", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");

  // Toggle DC OP overlay on canvas without mutating the schematic document
  const opToggle = panel.getByTestId("toggle-op-overlay");
  await expect(opToggle).toBeVisible();
  await opToggle.click();
  await expect(opToggle).toHaveAttribute("aria-pressed", "true");
  const overlay = page.getByTestId("operating-point-overlay");
  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText("500 mV");
  await expect(overlay).toContainText("-500 µA");

  const afterExport = JSON.stringify(await exportedProject(page));
  expect(afterExport).toBe(beforeExport);

  await opToggle.click();
  await expect(overlay).toBeHidden();
});

test("GUI maps convergence/matrix/floating-node errors to clickable schematic focus actions (#2693)", async ({
  page,
}) => {
  const project = await ngspiceDividerProject(
    "sim-ux-convergence",
    "Simulation UX convergence",
  );
  await page.route("**/api/simulate", async (route) => {
    const input = route.request().postDataJSON();
    if (input.operation === "capabilities") {
      return route.fulfill({ json: ngspiceCapabilities(["op", "tran"]) });
    }
    const base = await completedNgspiceRun(input);
    return route.fulfill({
      json: {
        ...base,
        outcome: { status: "failed" },
        data: undefined,
        rawfile: undefined,
        diagnostics: [
          {
            severity: "error",
            text: "Error: singular matrix: check node out",
          },
          {
            severity: "error",
            text: "doAnalyses: TRAN: Timestep too small; time = 1e-08: trouble with resistor-instance r1",
          },
        ],
        log: [
          "Warning: no DC path to ground at node out",
          "Error: Homotopy failed",
        ].join("\n"),
      },
    });
  });

  const panel = await openSimulation(
    page,
    project,
    "sim-ux-convergence.icproj.json",
  );
  await panel.getByRole("button", { name: "Run", exact: true }).click();
  await expect(panel.getByRole("status")).toHaveText("failed");

  const diagList = panel.getByTestId("runtime-diagnostics-list");
  await expect(diagList).toBeVisible();
  await expect(diagList).toContainText("Singular matrix");
  await expect(diagList).toContainText("Transient timestep too small");
  await expect(diagList).toContainText("Floating node warning");
  await expect(diagList).toContainText("DC homotopy / stepping failed");

  const showNetBtn = diagList
    .getByRole("button", { name: /Show Net OUT/i })
    .first();
  await expect(showNetBtn).toBeVisible();
  await showNetBtn.click();
  await expect(page.getByText(/Located net/i)).toBeVisible();

  const showInstanceBtn = diagList.getByRole("button", {
    name: /Show Instance R1/i,
  });
  await expect(showInstanceBtn).toBeVisible();
  await showInstanceBtn.click();
  await expect(page.getByText(/Located instance/i)).toBeVisible();
});
