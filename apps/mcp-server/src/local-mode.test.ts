import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { routeBends } from "@icm/model";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { delayCellFixture } from "../../../packages/netlist/src/delay-cell-fixture.test-support.js";
import { externalModelFixture } from "../../../packages/netlist/src/external-model-fixture.test-support.js";
// The editor's own headless workspace, from source: what the bundle holds.
import * as headless from "../../editor/src/headless/index";
import { assembleServer } from "./server.js";
import { runHttpCommand } from "./http-cli.js";
import {
  headlessBundleCandidates,
  openLocalMode,
  parseLocalArguments,
  type HeadlessWorkspace,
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

it("advertises the same local routes on stdio, in the CLI, directory and access, retaining offline contracts", async () => {
  const { mode, tool } = await open({ dir: await temporary(), create: {} });
  const server = assembleServer(undefined, mode.session);
  const listed = server.handler.listTools();
  const names = listed.map((t) => t.name).sort();
  expect(names).toContain("simulation_folder");
  expect(names).toContain("simulation_source");
  for (const name of [
    "open_canvas",
    "review_delivery",
    "project_cells",
    "gallery_circuits",
    "simulation",
    "simulation_run",
    "simulation_plot",
    "simulation_batch",
    "simulation_results",
    "circuit_view",
  ]) {
    expect(names).not.toContain(name);
    expect(await tool("describe_tool", { tool: name })).toMatchObject({
      available: false,
      reason: expect.any(String),
    });
    const contract = JSON.parse(
      server.handler.readResource("analog-canvas://contract/tools/" + name)
        .text,
    );
    expect(contract).toMatchObject({
      type: "object",
      description: expect.stringMatching(/Web MCP|website/),
    });
  }
  expect(JSON.stringify(listed.map((t) => t.inputSchema))).not.toContain(
    '"taskRef"',
  );
  expect(
    server.handler.readResource("analog-canvas://contract/tools/circuit_place")
      .text,
  ).not.toContain('"taskRef"');
  expect(await runHttpCommand(server, "list-tools", "")).toEqual(listed);
  const directory = (await tool("describe_tool")) as any;
  expect(directory.mode).toBe("local");
  expect(directory.tools.map((t: { name: string }) => t.name).sort()).toEqual(
    names,
  );
  expect(
    await tool("import_file", { action: "request-approval", candidateId: "x" }),
  ).toMatchObject({ ok: false, error: { code: "WEBSITE_REQUIRED" } });
  const imports = [
    "stage-project",
    "stage-spice",
    "import-cell",
    "inspect",
    "discard",
  ];
  const fileSchema = listed.find((t) => t.name === "import_file")?.inputSchema;
  expect(fileSchema).toMatchObject({
    properties: { action: { enum: imports } },
  });
  expect(
    directory.tools.find((t: { name: string }) => t.name === "import_file")
      .operations,
  ).toEqual(imports);
  expect(
    JSON.stringify(
      listed.find((t) => t.name === "user_components")?.inputSchema,
    ),
  ).not.toContain('operations:[\\"read\\"]');
  for (const operation of ["open-local", "open", "request-approval"]) {
    const routes = (await tool("describe_tool", { operation })) as any;
    expect(routes.routes).toContainEqual(
      expect.objectContaining({
        tool: "import_file",
        reason: expect.stringContaining("website"),
      }),
    );
    expect(routes.preferred).not.toBe("import_file");
    expect(
      await tool("describe_tool", {
        tool: "import_file",
        operations: [operation],
      }),
    ).toMatchObject({
      available: false,
      reason: expect.stringContaining("website"),
    });
  }
  const { access } = (await tool("connect")) as any;
  expect(Object.values(access.tools).flat().sort()).toEqual(names);
  expect(access.scopes).toContain("circuit.snapshot");
  expect(
    await tool("describe_tool", {
      tool: "user_components",
      operations: ["list"],
    }),
  ).toMatchObject({
    available: false,
    reason: expect.stringContaining("website"),
  });
  expect(await tool("describe_tool", { operation: "run" })).toMatchObject({
    preferred: null,
  });
  expect(await tool("describe_tool", { operation: "connect" })).toMatchObject({
    preferred: "circuit_wire",
  });
  expect(await tool("open_canvas")).toMatchObject({
    ok: false,
    error: { code: "CANVAS_TASK_UNAVAILABLE" },
  });
}, 30000);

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
  it("reuses a figure target only while every Cell has the reviewed revision", async () => {
    const { tool } = await openExample("simulation-rc");
    const dir = await temporary();
    const figure = (expected?: unknown) =>
      tool("export_file", {
        artifact: "png",
        documentId: "cell-rc-highpass",
        outputPath: join(dir, "view.png"),
        includeReview: true,
        expected,
      });
    const first = await figure();
    expect(first).toMatchObject({
      ok: true,
      evidence: "visual-only",
      review: { cellRevisionsDigest: expect.any(String) },
    });
    const { sourceStatus, unplacedInstances, ...target } =
      first.review as Record<string, unknown>;
    expect(sourceStatus).toBeDefined();
    expect(unplacedInstances).toBeDefined();
    expect(await figure(target)).toMatchObject({
      ok: true,
      sha256: first.sha256,
    });
    expect(
      await tool("circuit_place", {
        documentId: "cell-rc-lowpass",
        actions: [
          {
            kind: "place-component",
            symbol: "resistor",
            position: { x: 2000, y: 100 },
          },
        ],
      }),
    ).toMatchObject({ ok: true });
    expect(await figure(target)).toMatchObject({
      ok: false,
      error: { code: "REVIEW_TARGET_CHANGED" },
    });
  });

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
      ["spice", ".subckt Main VDD VSS VOUT VIN"],
      ["spectre", "subckt Main (VDD VSS VOUT VIN)"],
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
      outcome: "partial",
      actionSummary: { accepted: [0, 1, 2, 3], rejected: [4], unattempted: [] },
      diagnostics: expect.arrayContaining([
        {
          code: "VIEW_STEP_SKIPPED",
          parameters: { actionIndex: 4, focusStep: 0 },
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
    expect(await tool("verify")).toMatchObject({
      documentId: "main",
      projectId: expect.any(String),
      structureRevision: expect.any(Number),
      checks: {
        diagnostics: "fresh",
        reference: "not-run",
        simulation: "not-run",
      },
    });
    expect(
      await tool("verify", { expectedNetlist: { text: reference } }),
    ).toMatchObject({
      checks: { reference: "equal" },
      comparison: { status: "equal" },
    });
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
    expect(
      parseLocalArguments(["ws", "--http", "batch", "--continue-on-error"]),
    ).toEqual({
      dir: "ws",
      http: "batch",
      httpContinueOnError: true,
    });
    expect(() =>
      parseLocalArguments([
        "ws",
        "--http",
        "apply_actions",
        "--continue-on-error",
      ]),
    ).toThrow("--continue-on-error");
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

  it('commits accepted actions in one undo step and reports each refusal in apply_actions mode:"each" (#2896)', async () => {
    const dir = await temporary();
    const { mode, tool } = await open({ dir, create: { name: "BatchEach" } });
    const receipt = await tool("apply_actions", {
      mode: "each",
      actions: [
        {
          kind: "place-component",
          symbol: "resistor",
          id: "r1",
          reference: "R1",
          position: { x: 100, y: 100 },
        },
        {
          kind: "connect",
          from: pin("R_MISSING", "1"),
          to: { kind: "point", x: 100, y: 40 },
        },
        {
          kind: "place-component",
          symbol: "resistor",
          id: "r2",
          reference: "R2",
          position: { x: 100, y: 220 },
        },
        {
          kind: "connect",
          from: pin("R1", "2"),
          to: pin("R2", "1"),
        },
        {
          kind: "place-component",
          symbol: "not-a-symbol",
          position: { x: 300, y: 100 },
        },
      ],
    });
    expect(receipt).toMatchObject({
      ok: true,
      applied: true,
      placed: [
        { id: "r1", reference: "R1", symbol: "resistor" },
        { id: "r2", reference: "R2", symbol: "resistor" },
      ],
      results: [
        { actionIndex: 0, actionKind: "place-component", ok: true },
        {
          actionIndex: 1,
          actionKind: "connect",
          ok: false,
          code: "ACTION_COMPILE_FAILED",
          message: expect.stringContaining("R_MISSING"),
        },
        { actionIndex: 2, actionKind: "place-component", ok: true },
        { actionIndex: 3, actionKind: "connect", ok: true },
        {
          actionIndex: 4,
          actionKind: "place-component",
          ok: false,
          code: "ACTION_COMPILE_FAILED",
          message: expect.stringContaining("not-a-symbol"),
        },
      ],
    });
    expect(references(await stored(dir))).toEqual(["R1", "R2"]);
    expect((await stored(dir)).documents[0]!.routes).toHaveLength(1);

    // One Undo takes back all accepted actions of the mode:"each" call.
    const undone = await tool("apply_actions", { actions: [{ kind: "undo" }] });
    expect(undone.ok).toBe(true);
    expect((await stored(dir)).documents[0]!.instances).toHaveLength(0);
    expect((await stored(dir)).documents[0]!.routes).toHaveLength(0);

    // If every action in mode:"each" is refused, nothing commits and no Undo step is added.
    const allRefused = await tool("apply_actions", {
      mode: "each",
      actions: [
        { kind: "undo" },
        {
          kind: "connect",
          from: pin("NOPE", "1"),
          to: { kind: "point", x: 0, y: 0 },
        },
      ],
    });
    expect(allRefused).toMatchObject({
      ok: true,
      applied: false,
      results: [
        {
          actionIndex: 0,
          actionKind: "undo",
          ok: false,
          code: "EDIT_PRECONDITION",
        },
        {
          actionIndex: 1,
          actionKind: "connect",
          ok: false,
          code: "ACTION_COMPILE_FAILED",
        },
      ],
    });

    // Malformed action payloads in mode:"each" are isolated per item on MCP too,
    // matching HTTP transact { actionMode: "each" }.
    const malformedIsolated = await tool("apply_actions", {
      mode: "each",
      actions: [
        { kind: "place-component" },
        {
          kind: "place-component",
          symbol: "resistor",
          reference: "R3",
          position: { x: 100, y: 100 },
        },
      ],
    });
    expect(malformedIsolated).toMatchObject({
      ok: true,
      applied: true,
      results: [
        {
          actionIndex: 0,
          actionKind: "place-component",
          ok: false,
          code: "ACTION_COMPILE_FAILED",
        },
        {
          actionIndex: 1,
          actionKind: "place-component",
          ok: true,
        },
      ],
    });
    expect(references(await stored(dir))).toEqual(["R3"]);

    // Raw HTTP transact honors explicit actionMode:"all" on single-transaction
    // action lists and requires expectedStructureRevision on structural items
    // in actionMode:"each".
    const rev = (await stored(dir)).documents[0]!.revision;
    const rawAll = await runHttpCommand(
      { toolSession: mode.session },
      "circuit",
      JSON.stringify({
        apiVersion: "3.0",
        requestId: "raw-all-1",
        operation: "transact",
        documentId: "main",
        transactionId: "txn-raw-all-1",
        expectedRevision: rev,
        actionMode: "all",
        actions: [
          {
            kind: "place-component",
            symbol: "resistor",
            reference: "R4",
            position: { x: 240, y: 100 },
          },
        ],
      }),
    );
    expect(rawAll).toMatchObject({
      ok: true,
      applied: true,
    });

    const rev2 = (await stored(dir)).documents[0]!.revision;
    const rawEachNoStructRev = await runHttpCommand(
      { toolSession: mode.session },
      "circuit",
      JSON.stringify({
        apiVersion: "3.0",
        requestId: "raw-each-struct-1",
        operation: "transact",
        documentId: "main",
        transactionId: "txn-raw-each-struct-1",
        expectedRevision: rev2,
        actionMode: "each",
        actions: [
          {
            kind: "create-cell",
            id: "sub-no-struct-rev",
            name: "SubNoStructRev",
          },
        ],
      }),
    );
    expect(rawEachNoStructRev).toMatchObject({
      ok: true,
      applied: false,
      actionResults: [
        {
          actionIndex: 0,
          actionKind: "create-cell",
          ok: false,
          code: "EDIT_PRECONDITION",
          message: expect.stringContaining("expectedStructureRevision"),
        },
      ],
    });
  });

  it("joins an existing global Net when placing a same-named supply marker and supports scope (#2897)", async () => {
    const dir = await temporary();
    const { tool } = await open({ dir, create: { name: "GlobalSupplies" } });
    const placed = await tool("apply_actions", {
      actions: [
        { kind: "declare-global-net", name: "COMA", powerDomain: "ground" },
        {
          kind: "place-component",
          symbol: "vdd-port",
          id: "vdd1",
          reference: "AVDD",
          scope: "global",
          position: { x: 110, y: 60 },
        },
        {
          kind: "place-component",
          symbol: "vdd-port",
          id: "vdd2",
          reference: "AVDD",
          position: { x: 0, y: 60 },
        },
        {
          kind: "place-component",
          symbol: "named-ground",
          id: "g1",
          reference: "COMA",
          position: { x: 110, y: 220 },
        },
        {
          kind: "place-component",
          symbol: "nmos",
          id: "m1",
          reference: "M1",
          position: { x: 100, y: 140 },
        },
        { kind: "set-mos-bulk-default", mos: "nmos", net: "COMA" },
        { kind: "set-mos-bulk-default", mos: "pmos", net: "AVDD" },
        { kind: "connect", from: pin("m1", "D"), to: pin("vdd1", "P") },
        { kind: "connect", from: pin("m1", "G"), to: pin("vdd2", "P") },
        { kind: "connect", from: pin("m1", "S"), to: pin("g1", "P") },
      ],
    });
    expect(placed.ok, String(placed.message)).toBe(true);
    const verified = await tool("verify", {});
    expect(verified).toMatchObject({ errors: 0, warnings: 0 });
    const exported = await tool("netlist_code", {
      action: "read",
      format: "spice",
    });
    expect(exported.netlist).toMatchObject({
      status: "ready",
      text: expect.stringContaining(".global AVDD COMA"),
    });

    // Explicit local scope against an existing global Net is refused up front.
    const twinRefused = await tool("apply_actions", {
      actions: [
        {
          kind: "place-component",
          symbol: "vdd-port",
          reference: "AVDD",
          scope: "local",
          position: { x: 400, y: 40 },
        },
      ],
    });
    expect(twinRefused.ok).toBe(false);
    expect(String(twinRefused.message)).toContain("global");
  });

  it("binds a MOS body via set-terminal-net and via a supply marker anchored on its B pin landing (#2882)", async () => {
    const dir = await temporary();
    const { tool } = await open({ dir, create: { name: "MosBodyBind" } });
    const setup = await tool("apply_actions", {
      actions: [
        { kind: "declare-global-net", name: "COMA", powerDomain: "ground" },
        { kind: "declare-global-net", name: "COM1", powerDomain: "ground" },
        {
          kind: "place-component",
          symbol: "nmos",
          id: "m1",
          reference: "M1",
          position: { x: 100, y: 140 },
        },
        {
          kind: "place-component",
          symbol: "nmos",
          id: "m2",
          reference: "M2",
          position: { x: 280, y: 140 },
        },
        { kind: "set-mos-bulk-default", mos: "nmos", net: "COMA" },
      ],
    });
    expect(setup.ok, String(setup.message)).toBe(true);

    // 1. set-terminal-net on pin B overrides the Cell default to COM1.
    const byProperty = await tool("apply_actions", {
      actions: [
        {
          kind: "set-terminal-net",
          target: { kind: "instance", id: "m1" },
          pin: "B",
          net: { kind: "net", name: "COM1" },
        },
      ],
    });
    expect(byProperty.ok, String(byProperty.message)).toBe(true);

    // 2. Placing a marker with pinAnchor at M2's B pin landing binds M2.B to COM1.
    const pins = (await tool("inspect", {
      target: { kind: "pins", instanceIds: ["m2"] },
    })) as {
      instances: {
        id: string;
        pins: {
          name: string;
          connection: { gridLanding: { x: number; y: number } };
        }[];
      }[];
    };
    const bLanding = pins.instances[0]!.pins.find(
      (candidate) => candidate.name === "B",
    )!.connection.gridLanding;
    const byMarker = await tool("apply_actions", {
      actions: [
        {
          kind: "place-component",
          symbol: "named-ground",
          id: "g_com1",
          reference: "COM1",
          rotation: 270,
          pinAnchor: { pinName: "P", position: bLanding },
        },
      ],
    });
    expect(byMarker.ok, String(byMarker.message)).toBe(true);

    const afterPins = (await tool("inspect", {
      target: { kind: "pins", instanceIds: ["m1", "m2"] },
    })) as {
      instances: {
        id: string;
        mosBulk?: { status: string; netId: string | null };
      }[];
    };
    const m1Bulk = afterPins.instances.find((i) => i.id === "m1")?.mosBulk;
    const m2Bulk = afterPins.instances.find((i) => i.id === "m2")?.mosBulk;
    expect(m1Bulk?.status).not.toBe("cell-default");
    expect(m2Bulk?.status).not.toBe("cell-default");
    expect(m1Bulk?.netId).toBeTruthy();
    expect(m2Bulk?.netId).toBe(m1Bulk?.netId);

    // Wire D/G/S cleanly so netlist export runs and verify both M1 and M2 export body on COM1.
    await tool("apply_actions", {
      actions: [
        {
          kind: "place-component",
          symbol: "named-ground",
          id: "g_coma_1",
          reference: "COMA",
          position: { x: 110, y: 220 },
        },
        {
          kind: "place-component",
          symbol: "named-ground",
          id: "g_coma_2",
          reference: "COMA",
          position: { x: 290, y: 220 },
        },
        {
          kind: "place-component",
          symbol: "port",
          id: "p_d1",
          reference: "OUT1",
          position: { x: 110, y: 60 },
        },
        {
          kind: "place-component",
          symbol: "port",
          id: "p_g1",
          reference: "IN1",
          position: { x: 40, y: 140 },
        },
        {
          kind: "place-component",
          symbol: "port",
          id: "p_d2",
          reference: "OUT2",
          position: { x: 290, y: 60 },
        },
        {
          kind: "place-component",
          symbol: "port",
          id: "p_g2",
          reference: "IN2",
          position: { x: 180, y: 140 },
        },
        { kind: "connect", from: pin("m1", "S"), to: pin("g_coma_1", "P") },
        { kind: "connect", from: pin("m1", "D"), to: pin("p_d1", "P") },
        { kind: "connect", from: pin("m1", "G"), to: pin("p_g1", "P") },
        { kind: "connect", from: pin("m2", "S"), to: pin("g_coma_2", "P") },
        { kind: "connect", from: pin("m2", "D"), to: pin("p_d2", "P") },
        { kind: "connect", from: pin("m2", "G"), to: pin("p_g2", "P") },
        { kind: "arrange-labels", instanceIds: ["m1", "m2"] },
      ],
    });
    const verified = await tool("verify", {});
    expect(verified).toMatchObject({ errors: 0, warnings: 0 });
    const exported = await tool("netlist_code", {
      action: "read",
      format: "spice",
    });
    expect(exported.netlist).toMatchObject({ status: "ready" });
    const text = (exported.netlist as { text: string }).text;
    expect(text).toMatch(/^X?M1 OUT1 IN1 COMA COM1\b/imu);
    expect(text).toMatch(/^X?M2 OUT2 IN2 COMA COM1\b/imu);

    // 3. A drawn pin (or a MOS B pin that already has a bulk wire) refuses
    // set-terminal-net clearly instead of returning a silent no-op, while
    // ndmos (standard-3terminal) also binds cleanly when a marker lands on B.
    const drawnPinRefused = await tool("apply_actions", {
      actions: [
        {
          kind: "set-terminal-net",
          target: { kind: "instance", id: "m1" },
          pin: "G",
          net: { kind: "net", name: "COM1" },
        },
      ],
    });
    expect(drawnPinRefused.ok).toBe(false);
    expect(String(drawnPinRefused.message)).toContain(
      "M1.G is a pin of its symbol: wire it",
    );
    expect(
      (
        await tool("apply_actions", {
          actions: [
            {
              kind: "place-component",
              symbol: "ndmos",
              id: "m4",
              reference: "M4",
              position: { x: 500, y: 140 },
            },
          ],
        })
      ).ok,
    ).toBe(true);
    const m4Pins = (await tool("inspect", {
      target: { kind: "pins", instanceIds: ["m4"] },
    })) as {
      instances: {
        pins: {
          name: string;
          connection: { gridLanding: { x: number; y: number } };
        }[];
      }[];
    };
    const m4BLanding = m4Pins.instances[0]!.pins.find(
      (candidate) => candidate.name === "B",
    )!.connection.gridLanding;
    const m4ByMarker = await tool("apply_actions", {
      actions: [
        {
          kind: "place-component",
          symbol: "named-ground",
          id: "g_com1_m4",
          reference: "COM1",
          rotation: 270,
          pinAnchor: { pinName: "P", position: m4BLanding },
        },
      ],
    });
    expect(m4ByMarker.ok, String(m4ByMarker.message)).toBe(true);
    const m4After = (await tool("inspect", {
      target: { kind: "pins", instanceIds: ["m4"] },
    })) as {
      instances: { mosBulk?: { status: string; netId: string | null } }[];
    };
    expect(m4After.instances[0]?.mosBulk).toEqual({
      status: "instance-override",
      netId: m1Bulk?.netId,
    });
  });

  it("stretches a partial selection across a VDD power rail and drags wire segments via move-wire-segment (#2809)", async () => {
    const dir = await temporary();
    const { tool } = await open({ dir, create: { name: "RailAndWire" } });

    const built = await tool("apply_actions", {
      actions: [
        {
          kind: "add-power-rail",
          start: { x: 0, y: 0 },
          end: { x: 240, y: 0 },
          name: "VDD",
        },
        {
          kind: "place-component",
          id: "r1",
          symbol: "resistor",
          reference: "R1",
          position: { x: 100, y: 80 },
        },
        {
          kind: "place-component",
          id: "r2",
          symbol: "resistor",
          reference: "R2",
          position: { x: 200, y: 80 },
        },
      ],
    });
    expect(built.ok).toBe(true);

    const wired = await tool("apply_actions", {
      actions: [
        {
          kind: "connect",
          from: { kind: "pin", instance: "R1", pin: "1" },
          to: { kind: "net", net: "VDD" },
        },
        {
          kind: "connect",
          from: { kind: "pin", instance: "R2", pin: "1" },
          to: { kind: "net", net: "VDD" },
        },
        {
          kind: "connect",
          from: { kind: "pin", instance: "R1", pin: "2" },
          to: { kind: "pin", instance: "R2", pin: "2" },
          via: [
            { x: 100, y: 140 },
            { x: 200, y: 140 },
          ],
        },
      ],
    });
    expect(wired.ok, JSON.stringify(wired)).toBe(true);

    const beforeDoc = (await stored(dir)).documents[0];
    const routes = beforeDoc?.routes ?? [];
    const junctions = beforeDoc?.junctions ?? [];
    const bottomWire = routes.find((r) =>
      routeBends(r).some((pt) => pt.y === 140),
    );
    expect(bottomWire).toBeDefined();

    // Drag the horizontal segment (y=140 -> y=160) via move-wire-segment
    const dragged = await tool("apply_actions", {
      actions: [
        {
          kind: "move-wire-segment",
          routeId: bottomWire?.id,
          segmentIndex: 1,
          to: { x: 150, y: 160 },
        },
      ],
    });
    expect(dragged.ok, JSON.stringify(dragged)).toBe(true);

    // Partial selection overlapping the right half of the VDD rail (#2809)
    const rightJunctionIds = junctions
      .filter((j) => j.position.y === 0 && j.position.x >= 200)
      .map((j) => j.id);
    const rightRouteIds = routes
      .filter(
        (r) =>
          r.presentation === "power-rail" &&
          r.start.kind === "junction" &&
          (junctions.find(
            (j) =>
              j.id ===
              (r.start as { kind: "junction"; junctionId: string }).junctionId,
          )?.position.x ?? 0) >= 100,
      )
      .map((r) => r.id);

    const stretched = await tool("apply_actions", {
      actions: [
        {
          kind: "transform",
          selection: {
            instanceIds: ["r2"],
            routeIds: rightRouteIds,
            junctionIds: rightJunctionIds,
          },
          transform: { kind: "translate", delta: { x: 60, y: 20 } },
        },
      ],
    });
    expect(stretched.ok, JSON.stringify(stretched)).toBe(true);

    const afterDoc = (await stored(dir)).documents[0];
    const afterBottom = afterDoc?.routes.find((r) => r.id === bottomWire?.id);
    expect(
      afterBottom ? routeBends(afterBottom).some((pt) => pt.y >= 160) : false,
    ).toBe(true);
    const railJunctions = (afterDoc?.junctions ?? []).filter(
      (j) => j.position.y === 0,
    );
    expect(railJunctions.some((j) => j.position.x === 260)).toBe(true);
    expect(railJunctions.some((j) => j.position.x === 300)).toBe(true);

    // Explicit off-axis move-junction on a Power Rail junction refuses
    const railEnd = railJunctions[0];
    expect(railEnd).toBeDefined();
    const refused = await tool("apply_actions", {
      actions: [
        {
          kind: "move",
          target: { kind: "junction", id: railEnd?.id ?? "" },
          position: { x: railEnd?.position.x ?? 0, y: 40 },
        },
      ],
    });
    expect(refused).toMatchObject({
      ok: false,
      message: expect.stringMatching(/Power rail junction/),
    });
  });

  it("holds one macOS idle-sleep assertion across active batch calls and releases it on idle or close (#2939)", async () => {
    const dir = await temporary();
    let spawns = 0;
    let kills = 0;
    let unrefs = 0;
    const mode = await openLocalMode(
      { dir, create: { name: "SleepGuard" } },
      {
        headless,
        platform: "darwin",
        idleGraceMs: 25,
        spawnIdleInhibitor: () => {
          spawns += 1;
          return {
            kill: () => {
              kills += 1;
              return true;
            },
            unref: () => {
              unrefs += 1;
            },
            on: () => undefined,
          };
        },
      },
    );
    opened.push(mode);

    // Merely opening a local workspace does not inhibit sleep until work runs.
    expect(spawns).toBe(0);

    // Two back-to-back calls share one assertion instead of respawning per call.
    await executeOperation("get_context", {}, mode.session);
    await executeOperation("apply_actions", { actions: DIVIDER }, mode.session);
    expect(spawns).toBe(1);
    expect(unrefs).toBe(1);
    expect(kills).toBe(0);

    // After the idle grace window expires with no further calls, sleep is allowed again.
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(kills).toBe(1);

    // A later call acquires a fresh assertion, and mode.close() releases it immediately.
    await executeOperation("get_context", {}, mode.session);
    expect(spawns).toBe(2);
    expect(kills).toBe(1);
    await mode.close();
    expect(kills).toBe(2);
  });

  it("fails fast with WORKSPACE_SAVE_TIMEOUT when a workspace write stalls and still releases the lock on close (#2939)", async () => {
    const dir = await temporary();
    let stallSaves = false;
    const baseHeadless: HeadlessWorkspace = headless;
    const stalledHeadless: HeadlessWorkspace = {
      ...baseHeadless,
      openLocalWorkspace: async (target, opts) => {
        const handle = await baseHeadless.openLocalWorkspace(target, opts);
        return {
          ...handle,
          save: () =>
            stallSaves ? new Promise<boolean>(() => {}) : handle.save(),
          close: () =>
            stallSaves ? new Promise<void>(() => {}) : handle.close(),
        };
      },
    };
    const mode = await openLocalMode(
      { dir, create: { name: "SaveTimeout" } },
      { headless: stalledHeadless, saveTimeoutMs: 30 },
    );
    stallSaves = true;
    const result = (await executeOperation(
      "apply_actions",
      { actions: DIVIDER },
      mode.session,
    )) as Record<string, unknown>;
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "WORKSPACE_SAVE_TIMEOUT",
        message: expect.stringContaining("Timed out after 30 ms"),
      },
    });
    await expect(mode.close()).rejects.toThrow(/Timed out after 30 ms/);
    await expect(access(mode.lockPath)).rejects.toThrow();
  });
});
