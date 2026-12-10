import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { delayCellFixture } from "../../../packages/netlist/src/delay-cell-fixture.test-support.js";
import { externalModelFixture } from "../../../packages/netlist/src/external-model-fixture.test-support.js";
// The editor's own headless workspace, from source: what the bundle holds.
import * as headless from "../../editor/src/headless/index";
import { runHttpCommand } from "./http-cli.js";
import {
  headlessBundleCandidates,
  openLocalMode,
  parseLocalArguments,
  type LocalArguments,
  type LocalMode,
} from "./local-mode.js";
import { executeOperation, operationDefinitions } from "./operations.js";

// The first tool call builds every tool's contract once per worker.
beforeAll(() => void operationDefinitions(), 30_000);

const made: string[] = [];
const opened: LocalMode[] = [];
async function temporary() {
  const dir = await mkdtemp(join(tmpdir(), "icm-mcp-local-"));
  made.push(dir);
  return dir;
}
afterEach(async () => {
  for (const mode of opened.splice(0)) await mode.close();
  for (const dir of made.splice(0)) await rm(dir, { recursive: true });
});

async function open(options: LocalArguments) {
  const mode = await openLocalMode(options, { headless });
  opened.push(mode);
  // The calls the stdio server and the command line make, by tool name.
  const tool = (name: string, args: unknown = {}) =>
    executeOperation(name, args, mode.session) as Promise<
      Record<string, unknown>
    >;
  return { mode, tool };
}

async function openExample(name: string) {
  const dir = await temporary();
  const file = resolve("apps/editor/src/examples", name + ".icproj.json");
  await writeFile(join(dir, "project.icproj.json"), await readFile(file));
  return open({ dir });
}

const stored = async (dir: string) =>
  parseProject(await readFile(join(dir, "project.icproj.json"), "utf8"));
const references = (project: Awaited<ReturnType<typeof stored>>) =>
  project.documents[0]!.instances.map((instance) => instance.reference);

const pin = (instance: string, name: string) => ({
  kind: "pin",
  instance,
  pin: name,
});
const wire = (from: [string, string], to: [string, string]) => ({
  kind: "connect",
  from: pin(...from),
  to: pin(...to),
});
const DIVIDER = [
  {
    kind: "place-component",
    symbol: "resistor",
    reference: "R1",
    position: { x: 100, y: 100 },
    parameters: { value: "1k" },
  },
  {
    kind: "place-component",
    symbol: "resistor",
    reference: "R2",
    position: { x: 100, y: 200 },
    parameters: { value: "2k" },
  },
  {
    kind: "place-component",
    symbol: "ground",
    id: "gnd",
    position: { x: 100, y: 260 },
  },
  {
    kind: "place-component",
    symbol: "port",
    reference: "IN",
    position: { x: 200, y: 20 },
  },
  {
    kind: "place-component",
    symbol: "port",
    reference: "OUT",
    position: { x: 200, y: 150 },
  },
];
const REFERENCE = [
  ".subckt dut VSS IN OUT",
  "R1 IN OUT 1k",
  "R2 OUT VSS 2k",
  ".ends dut",
].join("\n");

describe("MCP local mode (#1498)", () => {
  it("scopes an RNL read to the requested Cell and its dependencies", async () => {
    const { tool } = await openExample("simulation-rc");
    const wholeProject = await tool("netlist_code", {
      action: "read",
      rnl: true,
    });
    expect(wholeProject.netlist).toMatchObject({
      status: "ready",
      text: expect.stringMatching(
        /\.subckt rc_lowpass\b[\s\S]*\.subckt rc_highpass\b/u,
      ),
    });
    const highPass = await tool("netlist_code", {
      action: "read",
      rnl: true,
      documentId: "cell-rc-highpass",
    });
    expect(highPass).toMatchObject({
      ok: true,
      netlist: {
        documentId: "cell-rc-highpass",
        status: "ready",
        text: expect.stringContaining(".subckt rc_highpass VSS"),
      },
      cells: [],
    });
    expect(highPass.netlist).toMatchObject({
      text: expect.not.stringContaining(".subckt rc_lowpass"),
    });
  });

  it("applies the requested port case to RNL netlists in both dialects", async () => {
    const { tool } = await openExample("two-stage-op-amp");
    for (const [format, declaration] of [
      ["spice", ".subckt Main VSS VOUT VIN"],
      ["spectre", "subckt Main (VSS VOUT VIN)"],
    ] as const) {
      const result = await tool("netlist_code", {
        action: "read",
        rnl: true,
        format,
        portCase: "upper",
      });
      expect(result.netlist).toMatchObject({
        status: "ready",
        text: expect.stringContaining(declaration),
        diagnostics: expect.not.arrayContaining([
          expect.objectContaining({ severity: "error" }),
        ]),
      });
    }
  });

  it("reports an external model body the RNL file depends on", async () => {
    const dir = await temporary();
    const project = externalModelFixture();
    delete project.externalSubcircuitDefinitions[0]!.implementation;
    delete project.modelSources;
    await writeFile(join(dir, "project.icproj.json"), JSON.stringify(project));
    const { tool } = await open({ dir });
    const result = await tool("netlist_code", { action: "read", rnl: true });
    expect(result.netlist).toMatchObject({
      status: "ready",
      text: expect.stringContaining(" gain_block"),
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          severity: "warning",
          code: "MODEL_LEGACY_IMPLEMENTATION_UNVERIFIED",
        }),
      ]),
    });
  });

  it("keeps inline Library terminals bound when RNL port case changes", async () => {
    const dir = await temporary();
    await writeFile(
      join(dir, "project.icproj.json"),
      JSON.stringify(delayCellFixture(false)),
    );
    const { tool } = await open({ dir });
    for (const format of ["spice", "spectre"]) {
      const result = await tool("netlist_code", {
        action: "read",
        rnl: true,
        format,
        portCase: "lower",
      });
      expect(result.netlist).toMatchObject({
        status: "ready",
        text: expect.stringContaining("@PLACE"),
      });
    }
  });

  it("preserves external block pins and No Connects when RNL port case changes", async () => {
    const dir = await temporary();
    await writeFile(
      join(dir, "project.icproj.json"),
      serializeProject(externalModelFixture()),
    );
    const { tool } = await open({ dir });
    for (const format of ["spice", "spectre"]) {
      const result = await tool("netlist_code", {
        action: "read",
        rnl: true,
        format,
        portCase: "lower",
      });
      expect(result.netlist).toMatchObject({
        status: "ready",
        text: expect.stringContaining("@PIN"),
        diagnostics: expect.not.arrayContaining([
          expect.objectContaining({ code: "RNL_NO_CONNECT_UNNAMED" }),
        ]),
      });
      expect(result.netlist).toMatchObject({
        text: expect.stringContaining("$NO_CONNECT"),
      });
    }
  });

  it("draws, renders and verifies with no browser, the Project file saved after each call", async () => {
    const root = await temporary();
    const dir = join(root, "divider");
    const referencePath = join(root, "divider.sp");
    await writeFile(referencePath, REFERENCE);
    const { mode, tool } = await open({
      dir,
      process: "abstract",
      create: { name: "Divider", referencePath },
    });
    expect(await readFile(join(dir, "reference.sp"), "utf8")).toBe(REFERENCE);

    // No claim code: the workspace is its owner's own. A new one says so,
    // and names no site (#2344).
    expect(await tool("connect")).toMatchObject({
      ok: true,
      mode: "new",
      site: { apiOrigin: null, apiOriginSource: "local" },
      documentIds: ["main"],
      context: { projectName: "Divider", documentId: "main" },
    });
    const placed = await tool("apply_actions", { actions: DIVIDER });
    expect(placed, JSON.stringify(placed)).toMatchObject({
      ok: true,
      applied: true,
    });
    // On disk before the process lets the workspace go.
    expect(references(await stored(dir))).toEqual(
      expect.arrayContaining(["R1", "R2"]),
    );
    const wired = await tool("apply_actions", {
      actions: [
        wire(["IN", "P"], ["R1", "1"]),
        wire(["R1", "2"], ["R2", "1"]),
        wire(["OUT", "P"], ["R1", "2"]),
        wire(["R2", "2"], ["gnd", "0"]),
        { kind: "focus", intent: { kind: "fit-document" } },
      ],
    });
    expect(wired, JSON.stringify(wired)).toMatchObject({
      ok: true,
      applied: true,
      diagnostics: expect.arrayContaining([
        {
          code: "VIEW_STEP_SKIPPED",
          severity: "warning",
          message: expect.any(String),
        },
      ]),
    });

    const rendered = await tool("render");
    const artifact = rendered.artifact as { mediaType: string; data: string };
    expect(artifact.mediaType).toBe("image/svg+xml");
    expect(Buffer.from(artifact.data, "base64").toString("utf8")).toContain(
      "<svg",
    );
    expect(await tool("netlist_code", { action: "read" })).toMatchObject({
      ok: true,
      netlist: { status: "ready", text: expect.stringContaining("R2") },
    });
    // The same netlist with the drawing written as RNL, without a page.
    expect(
      await tool("netlist_code", {
        action: "read",
        format: "spice",
        rnl: true,
      }),
    ).toMatchObject({
      ok: true,
      netlist: {
        status: "ready",
        rnl: true,
        text: expect.stringContaining('@RNL(type="header")'),
      },
      cells: [],
    });
    const reference = await readFile(join(dir, "reference.sp"), "utf8");
    expect(
      await tool("verify", { expectedNetlist: { text: reference } }),
    ).toMatchObject({ comparison: { status: "equal" } });
    expect(
      await tool("verify", {
        expectedNetlist: {
          text: reference.replace("R2 OUT VSS", "R2 IN VSS"),
        },
      }),
    ).toMatchObject({ comparison: { status: "different" } });

    // Simulation needs the website: refused, by name.
    expect(
      await tool("simulation", { request: { operation: "capabilities" } }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "SIMULATION_UNAVAILABLE",
        message: expect.stringContaining("needs the website"),
      },
    });
    // Figure files are drawn without a page, cropped to the formal drawing.
    const svgFile = await tool("export_file", {
      artifact: "svg",
      documentId: "main",
      outputPath: `${root}/f.svg`,
    });
    expect(svgFile).toMatchObject({ ok: true, artifact: "svg" });
    expect(await readFile(`${root}/f.svg`, "utf8")).toMatch(/^<svg\b/u);
    const pngFile = await tool("export_file", {
      artifact: "png",
      documentId: "main",
      outputPath: `${root}/f.png`,
    });
    const png = await readFile(`${root}/f.png`);
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(pngFile).toMatchObject({
      ok: true,
      artifact: "png",
      width: png.readUInt32BE(16),
      height: png.readUInt32BE(20),
    });
    expect(
      await tool("export_file", {
        artifact: "pdf",
        documentId: "main",
        outputPath: `${root}/f.pdf`,
      }),
    ).toMatchObject({ ok: true, artifact: "pdf" });
    const pdf = await readFile(`${root}/f.pdf`, "latin1");
    expect(pdf).toMatch(/^%PDF-/u);
    expect(pdf).toMatch(/\/Font\b/u);
    expect(pdf).not.toMatch(/\/Subtype\s*\/Image\b/u);

    expect(await tool("gallery_circuits", { action: "list" })).toMatchObject({
      ok: false,
      error: { code: "WEBSITE_REQUIRED" },
    });

    // The one-shot command line, on the same session.
    const status = (await runHttpCommand(
      { toolSession: mode.session },
      "connection_status",
      "{}",
    )) as { content: { text: string }[] };
    expect(JSON.parse(status.content[0]!.text)).toMatchObject({
      projectId: (await stored(dir)).id,
      documentIds: ["main"],
      runtime: {
        apiBaseUrl: expect.stringMatching(/^file:\/\//u),
        apiOrigin: null,
        apiOriginSource: "local",
      },
    });

    // The lock names this process until it lets the workspace go.
    expect(await readFile(mode.lockPath, "utf8")).toBe(String(process.pid));
    await mode.close();
    await expect(access(mode.lockPath)).rejects.toThrow();
    const saved = await stored(dir);
    expect(saved.documents[0]!.routes.length).toBeGreaterThan(0);

    // A later process resumes the file where this one left it.
    const later = await open({ dir });
    expect(await later.tool("get_context")).toMatchObject({
      revision: saved.documents[0]!.revision,
      instanceCount: saved.documents[0]!.instances.length,
    });
  });

  it("draws the command-line guide's example and exports it (docs/user/command-line.md)", async () => {
    const root = await temporary();
    const dir = join(root, "cs");
    const { tool } = await open({
      dir,
      create: { name: "Common-source amplifier" },
    });
    for (const step of ["place", "wire", "labels"])
      expect(
        await tool(
          "apply_actions",
          JSON.parse(
            await readFile(
              resolve(
                import.meta.dirname,
                `../../../docs/user/examples/common-source/${step}.json`,
              ),
              "utf8",
            ),
          ),
        ),
      ).toMatchObject({ ok: true });
    expect(await tool("netlist_code", { action: "read" })).toMatchObject({
      netlist: {
        status: "ready",
        text: expect.stringMatching(
          /XM1 Vout Vin VSS VSS [\s\S]*RD VDD Vout 10kΩ/u,
        ),
      },
    });
    // The figure is clean: Vout's circle stands at the open end (#2343).
    expect(await tool("verify", {})).toMatchObject({ errors: 0, total: 0 });
    expect(
      await tool("export_file", {
        artifact: "png",
        documentId: "main",
        outputPath: join(root, "schematic.png"),
      }),
    ).toMatchObject({ ok: true });
  });

  it("exports Cells as the published golden eda-source, and writes nothing for one it cannot carry (#2710, #2725)", async () => {
    const dir = await temporary();
    const golden = resolve("fixtures/eda-source");
    await writeFile(
      join(dir, "project.icproj.json"),
      await readFile(join(golden, "eda-source-v2-golden.icproj.json")),
    );
    const { tool } = await open({ dir });
    for (const [documentId, name] of [
      ["document-ota-5t", "eda-source-v2-golden.json"],
      ["document-comparator", "eda-source-v2-golden-comparator.json"],
    ] as const) {
      const outputPath = join(dir, name);
      expect(
        await tool("export_file", {
          artifact: "eda-source",
          documentId,
          outputPath,
        }),
      ).toMatchObject({ ok: true, artifact: "eda-source", outputPath });
      expect(await readFile(outputPath, "utf8")).toBe(
        await readFile(join(golden, name), "utf8"),
      );
    }

    // The Testbench calls the OTA, which a file carries, and drives it with
    // a pulse, which it cannot.
    const refusedPath = join(dir, "testbench.eda-source.json");
    const refused = await tool("export_file", {
      artifact: "eda-source",
      documentId: "document-ota-5t-testbench",
      outputPath: refusedPath,
    });
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "EDA_SOURCE_UNSUPPORTED" },
    });
    const { message } = (refused as { error: { message: string } }).error;
    expect(message).toContain(
      "VINP is a pulse source, not DC (EDA_SOURCE_UNSUPPORTED_WAVEFORM)",
    );
    expect(message).not.toContain("XDUT");
    await expect(access(refusedPath)).rejects.toThrow();
  });

  it("exports the two v3 goldens through the local workspace", async () => {
    const dir = await temporary();
    const golden = resolve("fixtures/eda-source");
    await writeFile(
      join(dir, "project.icproj.json"),
      await readFile(join(golden, "eda-source-v3-golden.icproj.json")),
    );
    const { tool } = await open({ dir });
    for (const documentId of ["parent", "child"]) {
      const name = "eda-source-v3-golden-" + documentId + ".json";
      const outputPath = join(dir, name);
      expect(
        await tool("export_file", {
          artifact: "eda-source-v3",
          documentId,
          outputPath,
        }),
      ).toMatchObject({ ok: true, artifact: "eda-source-v3", outputPath });
      expect(await readFile(outputPath, "utf8")).toBe(
        await readFile(join(golden, name), "utf8"),
      );
    }
    const refusedPath = join(dir, "v2-refused.json");
    expect(
      await tool("export_file", {
        artifact: "eda-source",
        documentId: "parent",
        outputPath: refusedPath,
      }),
    ).toMatchObject({ ok: false, error: { code: "EDA_SOURCE_UNSUPPORTED" } });
    await expect(access(refusedPath)).rejects.toThrow();
  });

  it("places transistors in the editor's default Process unless one is named", async () => {
    const dir = join(await temporary(), "nmos");
    const { tool } = await open({ dir, create: {} });
    const placed = await tool("apply_actions", {
      actions: [
        {
          kind: "place-component",
          symbol: "nmos",
          reference: "M1",
          position: { x: 200, y: 200 },
        },
      ],
    });
    expect(placed, JSON.stringify(placed)).toMatchObject({ ok: true });
    const project = await stored(dir);
    expect(
      project.externalSubcircuitDefinitions.map((model) => model.name),
    ).toEqual([expect.stringMatching(/sky130.*nfet/u)]);
  });

  it("opens an existing workspace as it is, and names what is missing", async () => {
    const dir = join(await temporary(), "kept");
    await expect(openLocalMode({ dir }, { headless })).rejects.toThrow(
      "add --new to create one",
    );
    const first = await open({ dir, create: { name: "First" } });
    expect(
      await first.tool("apply_actions", { actions: DIVIDER.slice(0, 1) }),
    ).toMatchObject({ ok: true });
    await first.mode.close();
    // --new again (a restarted worker) keeps the drawing, and says so.
    const again = await open({ dir, create: { name: "Second" } });
    expect(await again.tool("connect")).toMatchObject({
      ok: true,
      mode: "opened",
      site: { apiOrigin: null, apiOriginSource: "local" },
    });
    expect(await again.tool("get_context")).toMatchObject({
      instanceCount: 1,
    });
    expect((await stored(dir)).name).toBe("First");
    await expect(
      openLocalMode({ dir, process: "sky999" }, { headless }),
    ).rejects.toThrow("--process sky999 is not a Process");
  });

  it("reads its options, and finds the bundle where a release or checkout keeps it", () => {
    expect(
      parseLocalArguments([
        "ws",
        "--process",
        "sg13g2",
        "--new",
        "--name",
        "Amp",
        "--reference",
        "amp.sp",
        "--http",
        "apply_actions",
      ]),
    ).toEqual({
      dir: "ws",
      process: "sg13g2",
      create: { name: "Amp", referencePath: "amp.sp" },
      http: "apply_actions",
    });
    expect(parseLocalArguments(["ws", "--http"])).toEqual({
      dir: "ws",
      http: "connection_status",
    });
    expect(() => parseLocalArguments([])).toThrow("Name the workspace");
    expect(() => parseLocalArguments(["ws", "--name", "Amp"])).toThrow(
      "add --new",
    );
    expect(() => parseLocalArguments(["ws", "--process"])).toThrow(
      "--process needs a value",
    );
    expect(() => parseLocalArguments(["ws", "--claim", "x"])).toThrow(
      "Unknown option --claim",
    );

    expect(
      headlessBundleCandidates({}, "/pkg/bin/analog-canvas-mcp.mjs")[0],
    ).toBe(resolve("/pkg/bin", "analog-canvas-headless.mjs"));
    expect(
      headlessBundleCandidates({}, "/repo/apps/mcp-server/dist/main.js")[1],
    ).toBe(resolve("/repo/output/headless", "analog-canvas-headless.mjs"));
    expect(
      headlessBundleCandidates(
        { ANALOG_CANVAS_HEADLESS: "/opt/headless.mjs" },
        "/pkg/bin/analog-canvas-mcp.mjs",
      ),
    ).toEqual([resolve("/opt/headless.mjs")]);
  });

  it("defaults new Cell blocks to 20 pitch (10 from corners) and packs 40-pitch blocks while keeping caller Nets (#2886)", async () => {
    const dir = await temporary();
    const { tool } = await open({ dir, create: { name: "BlockPitch" } });

    const created = await tool("apply_actions", {
      actions: [{ kind: "create-cell", id: "bias", name: "bias" }],
    });
    expect(created.ok).toBe(true);

    const ports = await tool("apply_actions", {
      documentId: "bias",
      actions: [
        ...(["b0", "b1", "b2", "b3"] as const).map((reference, index) => ({
          kind: "place-component",
          symbol: "port",
          reference,
          direction: "input",
          position: { x: 0, y: index * 60 },
        })),
        {
          kind: "place-component",
          symbol: "resistor",
          reference: "R1",
          position: { x: 200, y: 90 },
        },
      ],
    });
    expect(ports.ok).toBe(true);

    const placed = await tool("apply_actions", {
      actions: [
        {
          kind: "place-cell",
          instanceId: "xbias",
          childDocumentId: "bias",
          reference: "X1",
          placement: {
            position: { x: 200, y: 200 },
            rotation: 0,
            mirror: "none",
          },
        },
        {
          kind: "connect",
          from: pin("X1", "b0"),
          to: { kind: "point", x: 100, y: 170 },
        },
      ],
    });
    expect(placed.ok).toBe(true);

    let biasDoc = (await stored(dir)).documents.find((d) => d.id === "bias");
    expect(
      biasDoc?.presentation.cellSymbol?.pinPlacements?.map((p) => p.offset),
    ).toEqual([-30, -10, 10, 30]);
    expect(biasDoc?.presentation.cellSymbol?.minimumBodySize).toEqual({
      width: 80,
      height: 80,
    });

    // Widen to pitch 40, then pack back to 20 while preserving caller Nets.
    const wide = await tool("circuit_transform", {
      documentId: "bias",
      actions: [{ kind: "set-cell-symbol-pins", pack: true, pitch: 40 }],
    });
    expect(wide.ok).toBe(true);
    biasDoc = (await stored(dir)).documents.find((d) => d.id === "bias");
    expect(
      biasDoc?.presentation.cellSymbol?.pinPlacements?.map((p) => p.offset),
    ).toEqual([-60, -20, 20, 60]);
    expect(biasDoc?.presentation.cellSymbol?.minimumBodySize).toEqual({
      width: 80,
      height: 140,
    });

    const packed = await tool("circuit_transform", {
      documentId: "bias",
      actions: [{ kind: "set-cell-symbol-pins", pack: true, pitch: 20 }],
    });
    expect(packed.ok).toBe(true);
    const projectAfter = await stored(dir);
    biasDoc = projectAfter.documents.find((d) => d.id === "bias");
    expect(
      biasDoc?.presentation.cellSymbol?.pinPlacements?.map((p) => p.offset),
    ).toEqual([-30, -10, 10, 30]);
    expect(biasDoc?.presentation.cellSymbol?.minimumBodySize).toEqual({
      width: 80,
      height: 80,
    });
    const topDoc = projectAfter.documents.find((d) => d.id === "main");
    expect(
      topDoc?.nets.some((net) =>
        net.terminals.some(
          (t) => t.instanceId === "xbias" && t.pinName === "b0",
        ),
      ),
    ).toBe(true);
  });

  it("reports drafting-vs-label overlaps and remaining textOverlaps counts/IDs on edit receipts and verify (#2895)", async () => {
    const dir = await temporary();
    const { tool } = await open({ dir, create: { name: "LabelOverlaps" } });

    const placedVdd = await tool("apply_actions", {
      actions: [
        {
          kind: "place-component",
          symbol: "vdd-port",
          id: "vdd1",
          reference: "VDD",
          position: { x: 200, y: 120 },
        },
      ],
    });
    expect(placedVdd.ok).toBe(true);
    const vddDoc = (await stored(dir)).documents[0];
    const vddLabelPos =
      vddDoc?.annotations[0]?.anchor.kind === "object"
        ? vddDoc.annotations[0].anchor.fallbackPosition
        : { x: 220, y: 120 };

    const setup = await tool("apply_actions", {
      actions: [
        {
          kind: "add-text",
          id: "note1",
          text: "VDD 1.8V supply",
          position: vddLabelPos ?? { x: 220, y: 120 },
          alignment: "start",
        },
      ],
    });
    expect(setup.ok).toBe(true);
    const setupOverlaps = setup.textOverlaps as
      { count: number; objectIds: string[] } | undefined;
    expect(setupOverlaps?.count).toBeGreaterThan(0);
    expect(setupOverlaps?.objectIds).toContain("note1");

    const fullReceipt = await tool("apply_actions", {
      detail: "full",
      actions: [
        {
          kind: "add-text",
          id: "note2",
          text: "Corner title",
          position: { x: 20, y: 20 },
          alignment: "start",
        },
      ],
    });
    const fullOverlaps = fullReceipt.textOverlaps as
      { count: number; objectIds: string[] } | undefined;
    expect(fullOverlaps?.count).toBeGreaterThan(0);
    expect(fullOverlaps?.objectIds).toContain("note1");

    const verifyBefore = await tool("verify", {});
    const verifyOverlaps = verifyBefore.textOverlaps as
      { count: number; objectIds: string[] } | undefined;
    expect(verifyOverlaps?.count).toBeGreaterThan(0);
    expect(verifyOverlaps?.objectIds).toContain("note1");

    const arranged = await tool("circuit_text", {
      actions: [
        {
          kind: "arrange-labels",
          instanceIds: ["vdd1"],
          includeManual: true,
        },
      ],
    });
    expect(arranged.ok).toBe(true);
    expect(arranged.textOverlaps).toEqual({ count: 0, objectIds: [] });

    const verifyAfter = await tool("verify", {});
    expect(verifyAfter.textOverlaps).toEqual({ count: 0, objectIds: [] });
  });
});
