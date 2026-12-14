import { parseProject, serializeProject } from "@icm/project-protocol";
import { liveAgentEditor } from "../../../agent/live-agent-editor.test-support";
import { it, expect } from "vitest";
import reference from "../../../../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/mos.json";
import {
  reviewedExternalBindingForMaster,
  reviewedParameterIssues,
} from "@icm/devices";
import {
  compare,
  experiment,
  exported,
  importCircuit,
} from "./gf180mcu.test-support";

const compareCurrent = (actual: number[], expected: number[]) =>
  compare(actual, expected, reference.toleranceA, reference.relativeTolerance);

const calls = [
  "Xn dn g 0 0 nfet_03v3 w=4u l=0.6u nf=2 m=1 par=3 ad=2p as=1p pd=6u ps=5u",
  "Xp dp p 0 0 pfet_03v3 w=4u l=0.6u nf=2 m=1 par=3 ad=2p as=1p pd=6u ps=5u",
  "Xn2 dn2 g 0 0 nfet_03v3 w=4u l=0.6u nf=2 m=2 par=3 ad=2p as=1p pd=6u ps=5u",
  "Xp2 dp2 p 0 0 pfet_03v3 w=4u l=0.6u nf=2 m=2 par=3 ad=2p as=1p pd=6u ps=5u",
];
it("resolves native 3.3 V four-terminal wrappers and rejects invalid geometry", () => {
  for (const master of ["nfet_03v3", "pfet_03v3"]) {
    const binding = reviewedExternalBindingForMaster(master);
    expect(binding?.terminals.map((t) => [t.pinName, t.targetName])).toEqual([
      ["D", "D"],
      ["G", "G"],
      ["S", "S"],
      ["B", "B"],
    ]);
    expect(binding?.terminals.map((t) => t.nativeName)).toEqual([
      "d",
      "g",
      "s",
      "b",
    ]);
    for (const overrides of [
      { l: "200n" },
      { nf: "1.5" },
      { w: "4" },
      { par: "0" },
    ])
      expect(
        reviewedParameterIssues(binding!, overrides, "X1").length,
      ).toBeGreaterThan(0);
  }
});

it(
  "replays GF180 signed current, electrical multiplication and transconductance on the browser executor",
  { timeout: 90000 },
  async () => {
    const original = await importCircuit(
      calls.map((line) => line.replace("w=4u", "w=3u")),
    );
    const { client, controller } = liveAgentEditor({ project: original });
    await client.connect("session-1.code");
    const result = await client.applyActions(
      ["Xn", "Xp", "Xn2", "Xp2"].map((reference) => ({
        kind: "set-property" as const,
        target: { kind: "instance" as const, reference },
        set: { w: "4u" },
      })),
    );
    expect(result.ok, result.message).toBe(true);
    const project = parseProject(serializeProject(controller.project));
    const design = exported(project);
    expect(design).toMatch(/dn g VSS VSS nfet_03v3/i);
    expect(exported(project, "spectre")).toMatch(/\(dp p VSS VSS\) pfet_03v3/i);
    const run = await experiment(project, [
      "Vg g 0 1.5 AC 1",
      "Ep p 0 0 g 1",
      "Vdn dn 0 1.8",
      "Vdp dp 0 -1.8",
      "Vdn2 dn2 0 1.8",
      "Vdp2 dp2 0 -1.8",
      ".control",
      "dc vg 1 2.5 0.5",
      "write out.raw i(vdn) i(vdp) i(vdn2) i(vdp2)",
      "set appendwrite",
      "ac lin 1 1 1",
      "write out.raw i(vdn) i(vdp)",
      ".endc",
    ]);
    for (const [corner, row] of Object.entries(reference.corners)) {
      const { plots, prepared } = await run(corner);
      for (const call of calls) {
        const [instance, , , , , master, ...args] = call.split(" ");
        const actual = prepared.input.netlist
          .split("\n")
          .find((l) => l.startsWith(instance + " "))!
          .trim()
          .split(/\s+/);
        expect(actual[5]).toBe(master);
        expect(actual.slice(6).sort()).toEqual(args.sort());
      }
      const dc = plots.find((p) => p.analysis === "dc")!;
      const ac = plots.find((p) => p.analysis === "ac")!;
      expect(dc.sweep.values).toEqual(reference.gateMagnitudeV);
      expect(ac.frequencyHz).toEqual([reference.gmFrequencyHz]);
      const current = (pin: string) =>
        dc.probes
          .find((p) => p.name === "i(" + pin + ")")!
          .value.map((v) => -v);
      for (const [name, expected, twice] of [
        ["vdn", row.nDrainA, row.nParallelA],
        ["vdp", row.pDrainA, row.pParallelA],
      ] as const) {
        const drain = current(name);
        compareCurrent(drain, expected);
        compareCurrent(current(name + "2"), twice);
        compareCurrent(
          current(name + "2"),
          drain.map((v) => v * 2),
        );
      }
      if (corner === "ff") {
        // Wrong corner must not satisfy the typical acceptance interval.
        expect(() =>
          compareCurrent(current("vdn"), reference.corners.typical.nDrainA),
        ).toThrow();
      }
      const real = (pin: string) =>
        ac.probes.find((p) => p.name === "i(" + pin + ")")!.real[0]!;
      compare(
        [-real("vdn"), real("vdp")],
        [row.gmN_S, row.gmP_S],
        reference.toleranceS,
        reference.relativeTolerance,
      );
    }
  },
);

it("retains omitted geometry independently of explicit zeros and expressions", async () => {
  const saved = await importCircuit([
    "Xomit d g 0 0 nfet_03v3",
    "Xzero d g 0 0 pfet_03v3 ad=0 as={1p+1p} nrs=0",
  ]);
  for (const format of ["spice", "spectre"] as const) {
    const lines = exported(saved, format).split("\n");
    expect(lines.find((l) => l.startsWith("Xomit "))).toMatch(/nfet_03v3$/);
    const zero = lines.find((l) => l.startsWith("Xzero "))!;
    expect(zero).toContain("ad=0");
    expect(zero).toContain("nrs=0");
    expect(zero).toContain("1p+1p");
  }
});

it("preserves separate source and well connections in both dialects and the prepared deck", async () => {
  const separate = [
    "Xn dn gn sn bn nfet_03v3 w=4u l=0.6u",
    "Xp dp gp sp bp pfet_03v3 w=4u l=0.6u",
  ];
  const project = await importCircuit(separate);
  const run = await experiment(project, [
    "Vgn gn 0 1.5",
    "Vgp gp 0 -1.5",
    "Vdn dn 0 1.8",
    "Vdp dp 0 -1.8",
    "Vsn sn 0 0",
    "Vsp sp 0 0",
    "Vbn bn 0 -0.1",
    "Vbp bp 0 0.1",
    ".control",
    "dc vgn 1 2 0.5",
    "write out.raw i(vdn) i(vdp)",
    ".endc",
  ]);
  const { prepared } = await run("typical");
  for (const deck of [
    exported(project),
    exported(project, "spectre"),
    prepared.input.netlist,
  ]) {
    const lines = deck.replace(/[()]/g, "").split("\n");
    for (const input of separate) {
      const tokens = input.split(" ");
      const actual = lines.find((l) => l.startsWith(tokens[0] + " "))!;
      expect(actual.trim().split(/\s+/).slice(1, 6)).toEqual(
        tokens.slice(1, 6),
      );
    }
  }
});
