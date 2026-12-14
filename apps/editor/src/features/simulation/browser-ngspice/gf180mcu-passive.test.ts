import {
  savedInverter,
  schematic,
  checkInverterCalls,
  effectiveCalls,
} from "./gf180mcu-inverter.test-support";
import { parseProject, serializeProject } from "@icm/project-protocol";
import {
  emptyAgentProject,
  liveAgentEditor,
} from "../../../agent/live-agent-editor.test-support";
import { createDefaultNetlistExportPreferences } from "../../netlist-export/netlist-export-preferences";
import { preferencesForProject } from "../../netlist-export/global-models";
import {
  placementModelTarget,
  placementProcessFill,
} from "../../netlist-export/netlist-process";
import { it, expect } from "vitest";
import { reviewedExternalBindingForMaster } from "@icm/devices";
import type { CircuitProject } from "@icm/model";
import reference from "../../../../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/poly.json";
import inverter from "../../../../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/inverter.json";
import {
  compare,
  experiment,
  exported,
  importCircuit,
} from "./gf180mcu.test-support";

const resistors = [
  "Xr1 a 0 sub1 ppolyf_u_1k r_length=10u r_width=2u",
  "Xr2 b 0 sub2 ppolyf_u_1k r_length=18u r_width=3u",
];
const stimulus = [
  "Va a 0 1 ac 1",
  "Vb b 0 1 ac 1",
  "Vs1 sub1 0 0",
  "Vs2 sub2 0 0",
  ".control",
  "op",
  "write out.raw i(va) i(vb)",
  "set appendwrite",
  "ac lin 1 1meg 1meg",
  "write out.raw i(vs1) i(vs2)",
  ".endc",
];

async function load(calls: string[], extra: string[] = []) {
  const project = await importCircuit(calls);
  const simulate = await experiment(project, [...extra, ...stimulus]);
  return async (corner: string) => {
    const { plots, prepared } = await simulate(corner);
    const op = plots.find((p) => p.analysis === "op")!;
    const ac = plots.find((p) => p.analysis === "ac")!;
    expect(ac.frequencyHz).toEqual([reference.frequencyHz]);
    const ohm = ["i(va)", "i(vb)"].map(
      (name) => -1 / op.probes.find((p) => p.name === name)!.value,
    );
    function current(name: string) {
      const data = ac.probes.find((p) => p.name === name)!;
      return [data.real[0]!, data.imag[0]!];
    }
    return {
      ohm,
      substrate1A: current("i(vs1)"),
      substrate2A: current("i(vs2)"),
      deck: prepared.input.netlist,
    };
  };
}

it("uses native 1/2/3 order and independent per-instance property terminals", async () => {
  const binding = reviewedExternalBindingForMaster("ppolyf_u_1k");
  expect(
    binding?.terminals.map((t) => [t.targetName, t.pinName, t.interaction]),
  ).toEqual([
    ["1", "1", "canvas"],
    ["2", "2", "canvas"],
    ["3", "3", "property"],
  ]);
  const project = await importCircuit(resistors);
  for (const format of ["spice", "spectre"] as const) {
    const deck = exported(project, format).replace(/[()]/g, "");
    expect(deck).toContain("a VSS sub1 ppolyf_u_1k r_length=10u r_width=2u");
    expect(deck).toContain("b VSS sub2 ppolyf_u_1k r_length=18u r_width=3u");
  }
});

function compareCurrent(actual: number[], expected: number[]) {
  compare(actual, expected, reference.toleranceA, reference.relativeTolerance);
}
it(
  "checks both resistances and complex terminal 3 current against the native wrapper",
  { timeout: 60000 },
  async () => {
    const run = await load(resistors);
    for (const [corner, row] of Object.entries(reference.corners)) {
      const actual = await run(corner);
      expect(actual.deck).toMatch(/a (0|VSS) sub1 ppolyf_u_1k/);
      expect(actual.deck).toMatch(/b (0|VSS) sub2 ppolyf_u_1k/);
      compare(
        actual.ohm,
        row.ohm,
        reference.toleranceOhm,
        reference.relativeTolerance,
      );
      compareCurrent(actual.substrate1A, row.substrate1A);
      compareCurrent(actual.substrate2A, row.substrate2A);
    }
  },
);

it(
  "detects a swapped, floating or bypassed substrate even when DC resistance agrees",
  { timeout: 60000 },
  async () => {
    const expected = reference.corners.res_typical;
    for (const [first, second, extra] of [
      ["sub2", "sub1"],
      ["0", "sub2"],
      // Give the disconnected terminal a DC path only through a 1 TΩ leak.
      ["floating", "sub2", "Rleak floating 0 1T"],
    ] as const) {
      const run = await load(
        [
          resistors[0]!.replace("sub1", first),
          resistors[1]!.replace("sub2", second),
        ],
        extra ? [extra] : [],
      );
      const actual = await run("res_typical");
      compare(
        actual.ohm,
        expected.ohm,
        reference.toleranceOhm,
        reference.relativeTolerance,
      );
      expect(() =>
        compareCurrent(actual.substrate1A, expected.substrate1A),
      ).toThrow();
    }
  },
);

it("reports the singular floating node when terminal 3 has no DC path", async () => {
  const run = await load([
    resistors[0]!.replace("sub1", "floating"),
    resistors[1]!,
  ]);
  await expect(run("res_typical")).rejects.toThrow(
    /singular matrix:.*node floating/i,
  );
});

it("detects a three-decade width unit error in the native current", async () => {
  const run = await load([
    resistors[0]!.replace("r_width=2u", "r_width=2m"),
    resistors[1]!,
  ]);
  const actual = await run("res_typical");
  expect(() =>
    compareCurrent(
      actual.substrate1A,
      reference.corners.res_typical.substrate1A,
    ),
  ).toThrow();
});

async function transfer(project: CircuitProject) {
  const expected = checkInverterCalls(project);
  const simulate = await experiment(project, [
    "Vg vin 0 0",
    "Vdd vdd 0 3.3",
    ".control",
    "dc vg 0 3.3 0.3",
    "write out.raw v(out)",
    ".endc",
  ]);
  for (const [corner, row] of Object.entries(inverter.corners)) {
    const { plots, prepared } = await simulate(corner);
    expect(effectiveCalls(prepared.input.netlist)).toEqual(expected);
    const dc = plots.find((p) => p.analysis === "dc")!;
    compare(dc.sweep.values, inverter.inputV, 1e-12);
    compare(
      dc.probes.find((p) => p.name === "v(out)")!.value,
      row.outputV,
      inverter.toleranceV,
    );
  }
}
it(
  "loads the native MOS and resistor sections together for the complete imported inverter",
  { timeout: 60000 },
  async () => {
    await transfer(await importCircuit(schematic));
  },
);

async function agentInverter() {
  const original = emptyAgentProject("GF180");
  original.netlistSettings = { process: "gf180mcu", profiles: {} };
  const prefs = preferencesForProject(
    original.netlistSettings,
    createDefaultNetlistExportPreferences(),
  );
  const { controller, client } = liveAgentEditor({
    project: original,
    planning: {
      processProfile: () => prefs.profiles[prefs.selected],
      processModelTarget: (p, id) => placementModelTarget(p, prefs, id),
      processFill: (p, id, edits) => placementProcessFill(p, prefs, id, edits),
    },
  });
  await client.connect("session-1.code");
  const apply = async (actions: Parameters<typeof client.applyActions>[0]) => {
    const result = await client.applyActions(actions);
    expect(result.ok, result.message).toBe(true);
  };
  const pin = (instance: string, pin: string) => ({
    kind: "pin" as const,
    instance,
    pin,
  });
  await apply([
    {
      kind: "place-component",
      symbol: "nmos",
      reference: "M1",
      position: { x: 300, y: 360 },
    },
    {
      kind: "place-component",
      symbol: "pmos",
      reference: "M2",
      position: { x: 300, y: 140 },
    },
    {
      kind: "place-component",
      symbol: "resistor",
      reference: "R1",
      position: { x: 550, y: 350 },
    },
    {
      kind: "place-component",
      symbol: "ground",
      id: "ref-gnd",
      position: { x: 300, y: 500 },
    },
  ]);
  await apply([
    {
      kind: "set-property",
      target: { kind: "instance", reference: "M2" },
      set: { w: "8u" },
    },
    {
      kind: "set-property",
      target: { kind: "instance", reference: "R1" },
      set: { r_length: "50u" },
    },
  ]);
  await apply([
    { kind: "connect", from: pin("M1", "D"), to: pin("M2", "D") },
    { kind: "connect", from: pin("M2", "D"), to: pin("R1", "1") },
    { kind: "connect", from: pin("M1", "G"), to: pin("M2", "G") },
    { kind: "connect", from: pin("M1", "S"), to: pin("R1", "2") },
    {
      kind: "connect",
      from: pin("M2", "S"),
      to: { kind: "point", x: 300, y: 20 },
    },
    { kind: "add-label", target: pin("M1", "D"), text: "out" },
    { kind: "add-label", target: pin("M1", "G"), text: "vin" },
    { kind: "add-label", target: pin("M2", "S"), text: "VDD" },
    { kind: "connect", from: pin("M1", "S"), to: pin("ref-gnd", "0") },
  ]);
  const { snapshot } = await client.snapshot(undefined, { refresh: true });
  const ground = snapshot.document.nets.find((net) =>
    net.terminals.some((t) => t.instanceId === "ref-gnd" && t.pinName === "0"),
  )!;
  await apply([
    {
      kind: "set-terminal-net",
      target: { kind: "instance", reference: "R1" },
      pin: "3",
      net: { kind: "net", id: ground.id },
    },
  ]);
  return parseProject(serializeProject(controller.project));
}

it(
  "builds the loaded inverter with public Agent placement, properties and wiring",
  { timeout: 60000 },
  async () => {
    const project = await agentInverter();
    await transfer(project);
  },
);

it(
  "reopens the GUI-exported Project and replays its loaded transfer curves",
  { timeout: 60000 },
  async () => {
    const project = savedInverter();
    expect(project.netlistSettings?.process).toBe("gf180mcu");
    await transfer(project);
  },
);
