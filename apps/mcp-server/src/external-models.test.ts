// PDK and custom parts bound to the Project's own external definitions,
// through the MCP local workspace and the editor's own planner (#2847, #2849,
// #2855).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseProject } from "@icm/project-protocol";
import { builtInSymbols } from "@icm/symbols";
import * as headless from "../../editor/src/headless/index";
import { openLocalMode, type LocalMode } from "./local-mode.js";
import { executeOperation, operationDefinitions } from "./operations.js";

beforeAll(() => void operationDefinitions(), 30_000);

const made: string[] = [];
const opened: LocalMode[] = [];
afterEach(async () => {
  for (const mode of opened.splice(0)) await mode.close();
  for (const dir of made.splice(0)) await rm(dir, { recursive: true });
});

async function open() {
  const dir = await mkdtemp(join(tmpdir(), "icm-mcp-external-"));
  made.push(dir);
  const mode = await openLocalMode(
    { dir: join(dir, "w"), process: "abstract", create: { name: "Ext" } },
    { headless },
  );
  opened.push(mode);
  const tool = (name: string, args: unknown = {}) =>
    executeOperation(name, args, mode.session) as Promise<
      Record<string, unknown>
    >;
  const act = (actions: unknown[], documentId?: string) =>
    tool("apply_actions", {
      actions,
      ...(documentId ? { documentId } : {}),
    });
  const netlist = async () =>
    (
      (await tool("netlist_code", { action: "read" })).netlist as {
        text: string | null;
      }
    ).text;
  const project = async () =>
    parseProject(
      (
        (await tool("project_code", { action: "read" })) as {
          projectCode: string;
        }
      ).projectCode,
    );
  return { tool, act, netlist, project };
}

const instance = (id: string) => ({ kind: "instance", id });
const pin = (part: string, name: string) => ({
  kind: "pin",
  instance: part,
  pin: name,
});
const wire = (from: [string, string], to: [string, string]) => ({
  kind: "connect",
  from: pin(...from),
  to: pin(...to),
});
const place = (symbol: string, id: string, x: number, y = 0) => ({
  kind: "place-component",
  symbol,
  id,
  position: { x, y },
});
const port = (name: string, x: number, y: number) => ({
  kind: "place-component",
  symbol: "port",
  reference: name,
  position: { x, y },
});
const stubs = (text: string, entries: string[]) => ({
  kind: "apply-component-definition",
  edit: {
    kind: "apply_model_source",
    source: {
      id: "stubs",
      language: "spice",
      entry: "stubs.spi",
      files: [{ path: "stubs.spi", text }],
      revision: 0,
    },
    definitions: entries.map((entry) => ({ definitionId: entry, entry })),
  },
});

describe("external models (#2847, #2855)", () => {
  it("binds a Library passive or winding to a declared PDK subcircuit, its substrate on ground", async () => {
    const { act, netlist } = await open();
    // A model no Project definition declares names the way to declare it.
    expect(
      await act([
        place("resistor", "r1", 0),
        { kind: "set-model", target: instance("r1"), model: "vendor_poly_u" },
      ]),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining(
        "Declare it with apply-component-definition (.subckt vendor_poly_u 1 2",
      ),
    });
    const declared = await act([
      stubs(
        [
          ".subckt vendor_poly_u 1 2 3 r_width=1u",
          ".ends vendor_poly_u",
          ".subckt cap_mim a b",
          ".ends cap_mim",
          ".subckt ind_sym a b ct sub l=1n",
          ".ends ind_sym",
          "",
        ].join("\n"),
        ["vendor_poly_u", "cap_mim", "ind_sym"],
      ),
    ]);
    expect(declared, JSON.stringify(declared)).toMatchObject({ ok: true });
    const bound = await act([
      place("resistor", "r1", 0),
      { kind: "set-model", target: instance("r1"), model: "vendor_poly_u" },
      { kind: "set-property", target: instance("r1"), set: { r_width: "2u" } },
      place("capacitor", "c1", 200),
      { kind: "set-model", target: instance("c1"), model: "cap_mim" },
      place("center-tap-inductor", "l1", 400),
      { kind: "set-model", target: instance("l1"), model: "ind_sym" },
      place("ground", "g", 0, 200),
      port("a", -100, -60),
      port("b", -100, 60),
      wire(["a", "P"], ["r1", "1"]),
      wire(["b", "P"], ["r1", "2"]),
      wire(["a", "P"], ["c1", "1"]),
      wire(["b", "P"], ["c1", "2"]),
      wire(["a", "P"], ["l1", "1"]),
      wire(["b", "P"], ["l1", "2"]),
      wire(["b", "P"], ["l1", "3"]),
      wire(["b", "P"], ["g", "0"]),
    ]);
    expect(bound, JSON.stringify(bound)).toMatchObject({ ok: true });
    // An X call on the passive's own pins, the substrate on the Cell's
    // ground, and no catalog value=1k.
    const text = await netlist();
    expect(text).toMatch(/^XR1 a b b vendor_poly_u r_width=2u$/mu);
    expect(text).toMatch(/^XC1 a b cap_mim$/mu);
    expect(text).toMatch(/^X\w+ a b b b ind_sym$/mu);
    // No model returns it to its ideal resistor.
    expect(
      await act([{ kind: "set-model", target: instance("r1"), model: "" }]),
    ).toMatchObject({ ok: true });
    expect(await netlist()).toMatch(/^R1 a b 1k$/mu);
  });

  it("places a resistor bound by place-components with the definition's parameters only", async () => {
    const { act, netlist, project } = await open();
    await act([stubs(".subckt stubA 1 2 w=1\n.ends stubA\n", ["stubA"])]);
    const definitionId = (await project()).externalSubcircuitDefinitions[0]!.id;
    const placed = await act([
      {
        kind: "place-components",
        instances: [
          {
            id: "r0",
            symbolId: "resistor",
            reference: "R0",
            placement: {
              position: { x: 0, y: 0 },
              rotation: 0,
              mirror: "none",
            },
            netlist: {
              binding: { kind: "external-subcircuit", definitionId },
              parameters: { w: "2" },
            },
          },
        ],
      },
      port("a", -100, -60),
      port("b", -100, 60),
      wire(["a", "P"], ["R0", "1"]),
      wire(["b", "P"], ["R0", "2"]),
    ]);
    expect(placed, JSON.stringify(placed)).toMatchObject({ ok: true });
    expect(await netlist()).toMatch(/^XR0 a b stubA w=2$/mu);
  });

  it("places a symbol the Project defines and wires it by the names its artwork draws", async () => {
    const { act, netlist } = await open();
    const resistor = builtInSymbols.find((symbol) => symbol.id === "resistor")!;
    const definition = (artworkText: string) => ({
      kind: "apply-component-definition",
      edit: {
        kind: "apply_model_source",
        source: {
          id: "gf",
          language: "spice",
          entry: "gf.spi",
          files: [
            {
              path: "gf.spi",
              text: ".subckt gf_ppolyf_u a b sub w=1u\n.ends gf_ppolyf_u\n",
            },
          ],
          revision: 0,
        },
        definitions: [
          {
            definitionId: "gf_ppolyf_u",
            entry: "gf_ppolyf_u",
            authoring: {
              symbolMode: "custom",
              artworkText,
              pinMap: {
                a: { pinName: "1" },
                b: { pinName: "2" },
                sub: { supply: "VSS" },
              },
            },
          },
        ],
      },
    });
    // The same bare Symbol JSON set-cell-symbol-artwork takes; a fault is
    // named by its field.
    expect(
      await act([
        definition(JSON.stringify({ ...resistor, id: "gf_ppolyf_u", pins: 1 })),
      ]),
    ).toMatchObject({
      ok: false,
      message: expect.stringMatching(
        /The artwork is not a valid Symbol: symbol\.pins: /u,
      ),
    });
    expect(
      await act([
        definition(JSON.stringify({ ...resistor, id: "gf_ppolyf_u" })),
      ]),
    ).toMatchObject({ ok: true });
    expect(
      await act([
        {
          kind: "place-component",
          symbol: "gf_ppolyf_u",
          reference: "R1",
          position: { x: 0, y: 0 },
        },
      ]),
    ).toMatchObject({ ok: true });
    const wired = await act([
      port("a", -100, -60),
      place("ground", "g", 0, 200),
      wire(["a", "P"], ["R1", "1"]),
      wire(["R1", "2"], ["g", "0"]),
    ]);
    expect(wired, JSON.stringify(wired)).toMatchObject({ ok: true });
    expect(await netlist()).toMatch(/^XR1 a VSS VSS gf_ppolyf_u$/mu);
  });

  it("verifies a Cell whose Project declares a definition it does not use", async () => {
    const { act, tool, netlist } = await open();
    await act([
      stubs(
        ".subckt stubA 1 2 w=1\n.ends stubA\n.subckt stubB 1 2 w=1\n.ends stubB\n",
        ["stubA", "stubB"],
      ),
    ]);
    expect(
      await act([
        place("resistor", "r1", 0),
        { kind: "set-model", target: instance("r1"), model: "stubA" },
        port("a", -100, -60),
        port("b", -100, 60),
        wire(["a", "P"], ["r1", "1"]),
        wire(["b", "P"], ["r1", "2"]),
      ]),
    ).toMatchObject({ ok: true });
    const text = (await netlist())!;
    expect(text).toContain(".subckt stubB");
    // The unused stubB is no root: the Cell's own netlist compares from dut.
    // (A parameterized stub still asks for its parameters by hand.)
    expect(await tool("verify", { expectedNetlist: { text } })).toMatchObject({
      comparison: {
        topology: "equal",
        reasons: ["stubA: parameterized hierarchy needs manual comparison"],
      },
    });
  });

  it("grows a gate to the input count of the Cell it is bound to (#2849)", async () => {
    const { act, project } = await open();
    expect(
      await act([{ kind: "create-cell", id: "nand3", name: "nand3" }]),
    ).toMatchObject({ ok: true });
    expect(
      await act(
        ["A", "B", "C", "Y"].map((name, index) => port(name, 0, index * 60)),
        "nand3",
      ),
    ).toMatchObject({ ok: true });
    const bound = await act([
      place("nand-gate", "x1", 0),
      { kind: "set-model", target: instance("x1"), model: "nand3" },
    ]);
    expect(bound, JSON.stringify(bound)).toMatchObject({ ok: true });
    const gate = (await project()).documents
      .find((document) => document.id === "main")!
      .instances.find((part) => part.id === "x1")!;
    expect(gate).toMatchObject({
      symbolId: "nand-gate-3",
      netlist: { binding: { kind: "subcircuit", childDocumentId: "nand3" } },
    });
  });
});
