import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { prepareIhpCircuit } from "../features/simulation/prepare-ihp-circuit.test-support";
import { liveAgentEditor } from "../agent/live-agent-editor.test-support";
import {
  compareNetlists,
  savedWorkspaceNetlist,
  savedWorkspaceNetlistFormats,
  workspaceNetlist,
  workspaceNetlistFormats,
  workspaceSvg,
} from "./artifacts";
import {
  createWorkspace,
  lockWorkspace,
  openLocalWorkspace,
  readWorkspace,
  WORKSPACE_PROJECT_FILE,
} from "./workspace";

const made: string[] = [];
async function workspaceDir() {
  const dir = await mkdtemp(join(tmpdir(), "icm-headless-"));
  made.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true });
});

let request = 0;
function transact(
  handle: (request: never) => unknown,
  revision: number,
  actions: unknown[],
  structureRevision?: number,
  dryRun = false,
) {
  request += 1;
  return handle({
    apiVersion: "3.0",
    requestId: `req-${request}`,
    operation: "transact",
    documentId: "main",
    transactionId: `txn-${request}`,
    expectedRevision: revision,
    ...(structureRevision === undefined
      ? {}
      : { expectedStructureRevision: structureRevision }),
    dryRun,
    actions,
  } as never);
}

function workspaceActions(
  local: Awaited<ReturnType<typeof openLocalWorkspace>>,
) {
  return (actions: unknown[], ok = true) => {
    const result = transact(
      local.editor.circuit as never,
      local.editor.controller.document.revision,
      actions,
      local.editor.project.structureRevision,
    );
    expect(result, JSON.stringify(result)).toMatchObject({ ok });
    return result;
  };
}

// A divider: two resistors, a supply and a ground, wired by name.
const DIVIDER = [
  {
    kind: "place-component",
    symbol: "resistor",
    id: "r1",
    reference: "R1",
    position: { x: 100, y: 100 },
    parameters: { value: "1k" },
  },
  {
    kind: "place-component",
    symbol: "resistor",
    id: "r2",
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
];

describe("headless workspace (#1498)", () => {
  it("draws through the editor's own host and keeps the drawing on disk", async () => {
    const dir = await workspaceDir();
    await createWorkspace(dir, { name: "Divider", reference: "* ref\n" });
    const first = await openLocalWorkspace(dir);
    const answer = transact(
      first.editor.circuit as never,
      first.editor.controller.document.revision,
      DIVIDER,
    );
    expect(answer).toMatchObject({ ok: true, applied: true });
    await first.close();

    const stored = await readWorkspace(dir);
    expect(
      stored.documents[0]!.instances.map((instance) => instance.reference),
    ).toEqual(expect.arrayContaining(["R1", "R2"]));

    // A later call resumes from the file, revision and all.
    const second = await openLocalWorkspace(dir);
    expect(second.editor.controller.document.revision).toBe(
      stored.documents[0]!.revision,
    );
    expect(
      transact(
        second.editor.circuit as never,
        second.editor.controller.document.revision,
        [
          {
            kind: "connect",
            from: { kind: "pin", instance: "R1", pin: "2" },
            to: { kind: "pin", instance: "R2", pin: "1" },
          },
        ],
      ),
    ).toMatchObject({ ok: true, applied: true });
    expect(await second.save()).toBe(true);
    expect(await second.save()).toBe(false);
    await second.close();
  });

  it("writes instances whole, so one workspace's Cell copies into another's file (#2855)", async () => {
    const drawn = async (value: string) => {
      const dir = await workspaceDir();
      await createWorkspace(dir);
      const local = await openLocalWorkspace(dir);
      expect(
        transact(
          local.editor.circuit as never,
          local.editor.controller.document.revision,
          DIVIDER.map((action) =>
            action.parameters ? { ...action, parameters: { value } } : action,
          ),
        ),
      ).toMatchObject({ ok: true, applied: true });
      await local.close();
      return JSON.parse(
        await readFile(join(dir, WORKSPACE_PROJECT_FILE), "utf8"),
      );
    };
    const [source, target] = [await drawn("1k"), await drawn("5k")];
    expect(source.defaults.instancesByType).toEqual({});
    target.documents.push({
      ...source.documents[0],
      id: "copied",
      name: "Copied",
      netlist: { ...source.documents[0].netlist, name: "Copied" },
    });
    const project = parseProject(JSON.stringify(target));
    expect(
      project.documents
        .find((document) => document.id === "copied")!
        .instances.filter((instance) => instance.symbolId === "resistor")
        .map((instance) => instance.netlist?.parameters.value),
    ).toEqual(["1k", "1k"]);
  });

  it("hands out the netlist and figure, and compares the netlist with a reference", async () => {
    const dir = await workspaceDir();
    await createWorkspace(dir);
    const local = await openLocalWorkspace(dir, { process: "abstract" });
    const port = (reference: string, y: number) => ({
      kind: "place-component",
      symbol: "port",
      reference,
      position: { x: 200, y },
    });
    const wire = (from: [string, string], to: [string, string]) => ({
      kind: "connect",
      from: { kind: "pin", instance: from[0], pin: from[1] },
      to: { kind: "pin", instance: to[0], pin: to[1] },
    });
    // Placement and wiring go in two calls, as the MCP client splits them.
    // Cell Pins are structural, so the call names the structure.
    const placed = transact(
      local.editor.circuit as never,
      0,
      [...DIVIDER, port("IN", 20), port("OUT", 150)],
      local.editor.project.structureRevision,
    );
    expect(placed, JSON.stringify(placed)).toMatchObject({ ok: true });
    const wired = transact(
      local.editor.circuit as never,
      local.editor.controller.document.revision,
      [
        wire(["IN", "P"], ["R1", "1"]),
        wire(["R1", "2"], ["R2", "1"]),
        wire(["OUT", "P"], ["R1", "2"]),
        wire(["R2", "2"], ["gnd", "0"]),
      ],
    );
    expect(wired, JSON.stringify(wired)).toMatchObject({ ok: true });
    const netlist = workspaceNetlist(local.editor.project);
    expect(netlist.status, netlist.messages.join("; ")).toBe("ready");
    // Another Process exports its own devices and leaves the Project alone.
    const before = local.editor.project;
    const sg13 = workspaceNetlist(before, "spectre", "sg13g2");
    expect(sg13.status, sg13.messages.join("; ")).toBe("ready");
    expect(sg13.text).toContain("rppd");
    expect(netlist.text).not.toContain("rppd");
    expect(
      workspaceNetlistFormats(before, ["spice", "spectre"], "sg13g2"),
    ).toEqual({
      spice: workspaceNetlist(before, "spice", "sg13g2"),
      spectre: sg13,
    });
    expect(savedWorkspaceNetlistFormats(before, ["spice", "spectre"])).toEqual({
      spice: savedWorkspaceNetlist(before, "spice"),
      spectre: savedWorkspaceNetlist(before, "spectre"),
    });
    expect(local.editor.project).toBe(before);
    expect(await workspaceSvg(local.editor.project)).toContain("<svg");
    // By name, as MCP verify compares a drawing with an expected netlist.
    const reference = [
      ".subckt dut VSS IN OUT",
      "R1 IN OUT 1k",
      "R2 OUT VSS 2k",
      ".ends dut",
    ].join("\n");
    expect(await compareNetlists(netlist.text!, reference)).toMatchObject({
      status: "match",
    });
    const wrong = reference.replace("R2 OUT VSS 2k", "R2 IN VSS 2k");
    expect(await compareNetlists(netlist.text!, wrong)).toMatchObject({
      status: "mismatch",
    });
    await local.close();
  });

  it("commits what the editor commits for the same calls", async () => {
    const dir = await workspaceDir();
    await createWorkspace(dir);
    const local = await openLocalWorkspace(dir, { process: "abstract" });
    const live = liveAgentEditor({ project: local.editor.project });
    for (const handle of [
      local.editor.circuit as never,
      live.service.handle as never,
    ])
      expect(transact(handle, 0, DIVIDER)).toMatchObject({ ok: true });
    expect(serializeProject(local.editor.project)).toBe(
      serializeProject(live.controller.project),
    );
    await local.close();
  });

  it("places a transistor in the editor's default Process, as a person would", async () => {
    const dir = await workspaceDir();
    await createWorkspace(dir);
    const local = await openLocalWorkspace(dir);
    // A Process fill is a structural edit, so the call names the structure.
    const placed = transact(
      local.editor.circuit as never,
      0,
      [
        {
          kind: "place-component",
          symbol: "nmos",
          reference: "M1",
          position: { x: 200, y: 200 },
        },
      ],
      local.editor.project.structureRevision,
    );
    expect(placed, JSON.stringify(placed)).toMatchObject({
      ok: true,
      applied: true,
    });
    const nmos = local.editor.project.documents[0]!.instances.find(
      (instance) => instance.reference === "M1",
    );
    // Bound to the Process's reviewed model, which the Project now carries.
    const binding = nmos?.netlist?.binding;
    const model = local.editor.project.externalSubcircuitDefinitions.find(
      (definition) =>
        binding?.kind === "external-subcircuit" &&
        definition.id === binding.definitionId,
    );
    expect(model?.name).toMatch(/sky130.*nfet/u);
    await local.close();
  });

  it("keeps explicit ideal loads through IHP placement, save and netlist export", async () => {
    const dir = await workspaceDir();
    await createWorkspace(dir);
    const local = await openLocalWorkspace(dir, { process: "sg13g2" });
    const run = workspaceActions(local);
    const place = (symbol: string, id: string, x: number, value?: string) => ({
      kind: "place-component",
      symbol,
      id,
      position: { x, y: 100 },
      ...(symbol === "port" ? { reference: id } : {}),
      ...(value === undefined ? {} : { parameters: { value } }),
    });
    run([
      place("nmos", "M1", 0),
      place("capacitor", "C1", 200, "1p"),
      place("capacitor", "C2", 400, "2p"),
      place("capacitor", "C3", 600),
      place("port", "OUT", 800),
      place("ground", "gnd", 1000),
    ]);
    const binding = local.editor.controller.document.instances.find(
      (part) => part.id === "C3",
    )!.netlist!.binding;
    run([
      {
        kind: "place-components",
        instances: [
          {
            id: "C4",
            reference: "C4",
            symbolId: "capacitor",
            placement: {
              position: { x: 1200, y: 100 },
              rotation: 0,
              mirror: "none",
            },
            netlist: {
              binding,
              parameters: { w: "36.46u", l: "36.46u", m: "1" },
            },
          },
        ],
      },
    ]);
    const wire = (id: string, pin: string, ground = false) => ({
      kind: "connect",
      from: { kind: "pin", instance: id, pin },
      to: {
        kind: "pin",
        instance: ground ? "gnd" : "OUT",
        pin: ground ? "0" : "P",
      },
    });
    run([
      wire("M1", "D"),
      wire("M1", "G", true),
      wire("M1", "S", true),
      ...["C1", "C2", "C3", "C4"].flatMap((id) => [
        wire(id, "1"),
        wire(id, "2", true),
      ]),
    ]);
    await local.close();
    const saved = await readWorkspace(dir);
    const before = serializeProject(saved);
    const spice = workspaceNetlist(saved);
    expect(spice.status, spice.messages.join("\n")).toBe("ready");
    expect(spice.text).toMatch(/^C1 OUT VSS 1p$/mu);
    expect(spice.text).toMatch(/^C2 OUT VSS 2p$/mu);
    expect(spice.text).toMatch(/^XC3 OUT VSS cap_cmim /mu);
    expect(spice.text).toMatch(/^XM1 .* sg13_lv_nmos /mu);
    expect(savedWorkspaceNetlist(saved).text).toBe(spice.text);
    const circuit = await prepareIhpCircuit(saved);
    expect(circuit).toMatch(/^C1 OUT 0 1p$/imu);
    expect(circuit).toMatch(/^C2 OUT 0 2p$/imu);
    expect(serializeProject(saved)).toBe(before);

    const resumed = await openLocalWorkspace(dir);
    const { editor } = resumed;
    const convert = (dryRun: boolean) =>
      transact(
        editor.circuit as never,
        editor.controller.document.revision,
        [
          {
            kind: "set-model",
            instanceId: "C2",
            model: "cap_cmim",
            preserveValue: true,
          },
        ],
        editor.project.structureRevision,
        dryRun,
      );
    const preview = convert(true);
    expect(preview, JSON.stringify(preview)).toMatchObject({ ok: true });
    expect(JSON.stringify(preview)).toContain(
      "C2: ideal 2p → cap_cmim w=36.46u l=36.46u m=1",
    );
    expect(workspaceNetlist(editor.project).text).toBe(spice.text);
    expect(convert(false)).toMatchObject({ ok: true, applied: true });
    const parts = editor.controller.document.instances;
    expect(parts.find((part) => part.id === "C2")!.netlist).toEqual(
      parts.find((part) => part.id === "C4")!.netlist,
    );
    const converted = await prepareIhpCircuit(editor.project);
    for (const ref of ["XC2", "XC4"])
      expect(converted.split(/\r?\n/u)).toContain(
        `${ref} OUT 0 cap_cmim w=36.46u l=36.46u m=1`,
      );
    expect(editor.controller.transact([{ kind: "undo" }]).ok).toBe(true);
    expect(workspaceNetlist(editor.project).text).toBe(spice.text);
    await resumed.close();
  });

  it("refuses a workspace another live process holds, and takes one left behind", async () => {
    const dir = await workspaceDir();
    await createWorkspace(dir);
    // The parent of this test process is alive and is not this process.
    await writeFile(join(dir, ".lock"), String(process.ppid));
    await expect(lockWorkspace(dir)).rejects.toThrow(
      `in use by process ${process.ppid}`,
    );
    await writeFile(join(dir, ".lock"), "999999999");
    const release = await lockWorkspace(dir);
    await release();
    await expect(createWorkspace(dir)).rejects.toThrow("already holds");
  });

  it("passes only instance overrides to an external model drawn as a resistor", async () => {
    const dir = await workspaceDir();
    await createWorkspace(dir);
    const local = await openLocalWorkspace(dir);
    const run = workspaceActions(local);
    run([
      {
        kind: "apply-component-definition",
        edit: {
          kind: "apply_model_source",
          source: {
            id: "models",
            language: "spice",
            entry: "load.sp",
            revision: 0,
            files: [
              {
                path: "load.sp",
                text: [
                  ".subckt load 1 2 scale=2 trim=1",
                  "Rbody 1 2 1k",
                  ".ends load",
                  ".subckt railLoad 1 2 BIAS",
                  "Rbody 1 2 1k",
                  ".ends railLoad",
                  ".subckt varLoad P1 P2",
                  "Cbody P1 P2 1p",
                  ".ends varLoad",
                  "",
                ].join("\n"),
              },
            ],
          },
          definitions: [
            { definitionId: "load", entry: "load" },
            { definitionId: "railLoad", entry: "railLoad" },
            { definitionId: "varLoad", entry: "varLoad" },
          ],
        },
      },
    ]);
    run([
      {
        kind: "place-components",
        instances: [
          {
            id: "R1",
            reference: "R1",
            symbolId: "resistor",
            placement: {
              position: { x: 0, y: 0 },
              rotation: 0,
              mirror: "none",
            },
            netlist: {
              binding: { kind: "external-subcircuit", definitionId: "load" },
              parameters: { trim: "0" },
            },
          },
        ],
      },
      ...["A", "B"].map((reference, index) => ({
        kind: "place-component",
        symbol: "port",
        reference,
        position: { x: 200 * (index + 1), y: 0 },
      })),
    ]);
    run([
      {
        kind: "place-component",
        symbol: "resistor",
        id: "R2",
        position: { x: 600, y: 0 },
      },
      { kind: "set-model", instanceId: "R2", model: "load" },
    ]);
    const r1 = local.editor.controller.document.instances.find(
      (part) => part.id === "R1",
    )!;
    const rejectPlacement = (
      definitionId: string,
      parameters: Record<string, string>,
    ) =>
      run(
        [
          {
            kind: "place-components",
            instances: [
              {
                ...r1,
                id: "R3",
                reference: "R3",
                netlist: {
                  binding: { kind: "external-subcircuit", definitionId },
                  parameters,
                },
              },
            ],
          },
        ],
        false,
      );
    expect(JSON.stringify(rejectPlacement("load", { value: "1k" }))).toMatch(
      /unknown parameter.*value/iu,
    );
    expect(JSON.stringify(rejectPlacement("railLoad", {}))).toMatch(/BIAS/iu);
    expect(
      JSON.stringify(
        run(
          [
            {
              kind: "place-components",
              instances: [
                {
                  ...r1,
                  id: "VC1",
                  reference: "C1",
                  symbolId: "variable-capacitor",
                  netlist: {
                    binding: {
                      kind: "external-subcircuit",
                      definitionId: "varLoad",
                    },
                    parameters: {},
                  },
                },
              ],
            },
          ],
          false,
        ),
      ),
    ).toMatch(/does not accept.*model/iu);
    const varCap = run(
      [
        {
          kind: "place-component",
          symbol: "variable-capacitor",
          id: "VC",
          position: { x: 1000, y: 0 },
        },
        { kind: "set-model", instanceId: "VC", model: "varLoad" },
      ],
      false,
    );
    expect(JSON.stringify(varCap)).toMatch(/does not accept.*model/iu);
    const changeModel = (model: string) =>
      run([{ kind: "set-model", instanceId: "R2", model }]);
    const hasMasterLabel = () =>
      local.editor.controller.document.annotations.some(
        (item) => item.id === "instance-master-R2",
      );
    for (const model of ["", "rppd"]) {
      expect(hasMasterLabel()).toBe(true);
      changeModel(model);
      expect(hasMasterLabel()).toBe(false);
      changeModel("load");
    }
    run(
      ["A", "B"].flatMap((instance, index) =>
        ["R1", "R2"].map((part) => ({
          kind: "connect",
          from: { kind: "pin", instance, pin: "P" },
          to: { kind: "pin", instance: part, pin: String(index + 1) },
        })),
      ),
    );
    await local.close();
    const saved = await readWorkspace(dir);
    const result = workspaceNetlist(saved);
    expect(result.status, result.messages.join("\n")).toBe("ready");
    expect(result.text).toMatch(/^XR1 A B load trim=0$/mu);
    expect(result.text).toMatch(/^XR2 A B load$/mu);
    const historical = structuredClone(saved);
    const legacy = historical.documents[0]!.instances.find(
      (part) => part.id === "R1",
    )!;
    // Files saved before #2847 could carry an unrelated catalog value.
    legacy.netlist!.parameters.value = "1k";
    const legacyExport = workspaceNetlist(historical);
    expect(legacyExport.status).toBe("blocked");
    expect(legacyExport.messages.join("\n")).toMatch(/R1.*value/iu);
    expect(legacy.netlist!.parameters.value).toBe("1k");
  });
});
