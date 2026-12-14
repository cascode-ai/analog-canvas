import { expect, it } from "vitest";
import { reviewedExternalBindingForMaster } from "@icm/devices";
import { createDesignNetlistExport } from "@icm/netlist";
import { convertNetlist, importSpiceSources } from "@icm/spice";
import { parseProject, serializeProject } from "@icm/project-protocol";
import {
  emptyAgentProject,
  liveAgentEditor,
} from "../../../agent/live-agent-editor.test-support";
import { createDefaultNetlistExportPreferences } from "../../netlist-export/netlist-export-preferences";
import { preferencesForProject } from "../../netlist-export/global-models";
import { deviceModelChoices } from "../../netlist-export/model-catalog";
import {
  placementModelTarget,
  placementProcessFill,
} from "../../netlist-export/netlist-process";
import { experiment, exported, importCircuit } from "./gf180mcu.test-support";
import conditions from "../../../../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/diode-conditions.json";

it("imports and reopens every reviewed D card with its anode, cathode and dimensions", async () => {
  for (const master of conditions.masters) {
    const definition = reviewedExternalBindingForMaster(master);
    expect(definition?.invocationKind).toBe("external-model");
    const project = await importCircuit([
      "D1 anode cathode " + master + " area=4p pj=8u m=2",
    ]);
    const instance = project.documents[0]!.instances[0]!;
    expect(instance.symbolId).toBe(
      master === "sc_diode" ? "schottky-diode" : "diode",
    );
    expect(project.externalSubcircuitDefinitions[0]?.nativeDeviceClass).toBe(
      "diode",
    );
    expect(exported(project)).toContain(
      "D1 anode cathode " + master + " area=4p pj=8u m=2",
    );
    expect(exported(project, "spectre")).toContain(
      "D1 (anode cathode) " + master + " area=4p pj=8u m=2",
    );
  }
});

it("round-trips the structural Spectre diode call through the normal import path", async () => {
  const master = "sc_diode";
  const project = await importCircuit(["D1 anode cathode sc_diode area=49.6p"]);
  const text = exported(project, "spectre");
  const converted = convertNetlist({
    text,
    source: "spectre",
    target: "spice",
  });
  if (converted.status !== "converted")
    throw Error(JSON.stringify(converted.issues));
  const path = "schottky.scs";
  const imported = await importSpiceSources(
    [{ path, bytes: new TextEncoder().encode(converted.text) }],
    path,
  );
  expect(
    imported.project?.documents
      .flatMap((d) => d.instances)
      .find((i) => i.reference === "D1")?.symbolId,
  ).toBe("schottky-diode");
  expect(exported(imported.project!)).toContain(
    "D1 anode cathode " + master + " area=49.6p",
  );
});

it("preserves omitted parameters, a literal zero and a symbolic W/L pair", async () => {
  const master = "diode_nw2ps_03v3";
  const cards = [
    "D1 anode cathode " + master + " area=4p",
    "D2 anode cathode " + master + " area=4p pj=0",
    "D3 anode cathode " + master + " w={2*1u} l=2u",
  ];
  const deck = exported(await importCircuit(cards));
  for (const card of cards) expect(deck.split("\n")).toContain(card);
});

it.each([
  ["area=-4p pj=8u", "area"],
  ["area=4p pj=-1u", "pj"],
  ["area=4p m=0", "m"],
  ["w=2u", "w"],
  ["area=4p w=2u l=2u", "area"],
])("rejects invalid native dimensions (%s)", async (parameters, name) => {
  const project = await importCircuit([
    "D1 anode cathode diode_nw2ps_03v3 " + parameters,
  ]);
  const result = createDesignNetlistExport(project, { format: "spice" });
  expect(result.status).not.toBe("ready");
  expect(result.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        severity: "error",
        message: expect.stringMatching(new RegExp("D1.*" + name, "i")),
      }),
    ]),
  );
});

it("keeps SKY130 junctions on their X interface and the Project's same-name .model authoritative", async () => {
  const sky = await importCircuit([
    "X1 anode cathode sky130_fd_pr__diode_pw2nd_05v5",
  ]);
  expect(exported(sky)).toContain(
    "X1 anode cathode sky130_fd_pr__diode_pw2nd_05v5",
  );
  const local = await importCircuit([
    ".model sc_diode D (is=2e-15)",
    "D1 anode cathode sc_diode",
  ]);
  expect(local.documents[0]?.instances[0]?.symbolId).toBe("diode");
  expect(local.externalSubcircuitDefinitions).toHaveLength(0);
  expect(exported(local)).toMatch(/\.model sc_diode d\s*\(/i);
});

it("refuses X invocations for a direct model and unavailable diode corners", async () => {
  const master = "diode_nd2ps_03v3";
  const project = await importCircuit(["D1 anode 0 " + master + " area=4p"]);
  const stimulus = [
    "Va anode 0 0.1",
    ".control",
    "op",
    "write out.raw i(va)",
    ".endc",
  ];
  const simulate = await experiment(project, stimulus);
  await expect(simulate("diode_fs")).rejects.toThrow(/corner/i);
  const broken = await experiment(project, [
    ...stimulus,
    "Xwrong anode 0 " + master,
  ]);
  await expect(broken("diode_typical")).rejects.toThrow(/requires a D call/i);
});

it("uses the same model catalogue and native binding through public Agent actions", async () => {
  const project = emptyAgentProject("GF180 diodes");
  project.netlistSettings = { process: "gf180mcu", profiles: {} };
  const prefs = preferencesForProject(
    project.netlistSettings,
    createDefaultNetlistExportPreferences(),
  );
  const { client, controller } = liveAgentEditor({
    project,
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
  await apply(
    conditions.masters.map((model, index) => ({
      kind: "place-component",
      symbol: model === "sc_diode" ? "schottky-diode" : "diode",
      reference: "D" + (index + 1),
      position: { x: 100 + index * 100, y: 240 },
    })),
  );
  for (const [index, model] of conditions.masters.entries()) {
    const symbol = model === "sc_diode" ? "schottky-diode" : "diode";
    const projectChoices = deviceModelChoices(
      controller.project,
      project.topDocumentId,
      "gf180mcu",
      symbol,
    );
    expect(projectChoices.some((choice) => choice.value === model)).toBe(true);
    const reference = "D" + (index + 1);
    const target = { kind: "instance" as const, reference };
    await apply([
      { kind: "set-model", target, model },
      { kind: "set-property", target, set: { area: "16p", pj: "0", m: "2" } },
      {
        kind: "connect",
        from: { kind: "pin", instance: reference, pin: "A" },
        to: { kind: "point", x: 60 + index * 100, y: 240 },
      },
      {
        kind: "add-label",
        target: { kind: "pin", instance: reference, pin: "A" },
        text: "anode" + (index + 1),
      },
      {
        kind: "connect",
        from: { kind: "pin", instance: reference, pin: "K" },
        to: { kind: "point", x: 140 + index * 100, y: 240 },
      },
      {
        kind: "add-label",
        target: { kind: "pin", instance: reference, pin: "K" },
        text: "cathode" + (index + 1),
      },
    ]);
  }
  const reopened = parseProject(serializeProject(controller.project));
  const deck = exported(reopened);
  for (const [index, model] of conditions.masters.entries()) {
    const n = index + 1;
    expect(deck).toContain(
      ["D" + n, "anode" + n, "cathode" + n, model, "area=16p pj=0 m=2"].join(
        " ",
      ),
    );
  }
});

it("keeps direct D calls separate from same-name library bodies", async () => {
  const source = [
    "collision",
    ".subckt sc_diode A K",
    "R1 A K 200",
    ".ends",
    "D1 anode cathode sc_diode",
    ".end",
    "",
  ].join("\n");
  const load = (text: string) =>
    importSpiceSources(
      [{ path: "collision.sp", bytes: new TextEncoder().encode(text) }],
      "collision.sp",
      {},
      { libraryBodies: ["sc_diode"] },
    );
  const result = await load(source);
  const collision = await load(
    source.replace("\n.end\n", "\nX1 anode cathode sc_diode\n.end\n"),
  );
  expect(collision.project).toBeNull();
  expect(collision.diagnostics).toContainEqual(
    expect.objectContaining({
      message: expect.stringMatching(/D and X calls named sc_diode/i),
    }),
  );
  expect(exported(result.project!)).toMatch(/^D1 anode cathode sc_diode$/im);
  expect(
    result.project!.externalSubcircuitDefinitions[0]?.implementation,
  ).toBeUndefined();
});

it("rejects nested declarations as implementations of unrelated top-level D calls", async () => {
  const project = await importCircuit(["D1 anode 0 sc_diode"]);
  project.externalSubcircuitDefinitions[0]!.name = "vendor_junction";
  const simulate = await experiment(project, [
    ".subckt other a b",
    ".model vendor_junction D(is=1p)",
    ".ends",
    "Va anode 0 0.1",
    ".control",
    "op",
    "write out.raw i(va)",
    ".endc",
  ]);
  await expect(simulate("diode_typical")).rejects.toThrow(
    /MODEL_IMPLEMENTATION_MISSING|no resolvable implementation/,
  );
});

it("exports captured symbolic defaults after losing a library match", async () => {
  const project = await importCircuit([
    "Xc1 top0 bottom0 cap_nmos_03v3_b dtemp=0",
    "Xomit drain gate source body nfet_10v0_asym",
  ]);
  for (const definition of project.externalSubcircuitDefinitions)
    definition.name = "vendor_" + definition.name;
  const saved = parseProject(serializeProject(project));
  for (const format of ["spice", "spectre"] as const) {
    const text = exported(saved, format);
    expect(text).toContain("vendor_cap_nmos_03v3_b");
    expect(text).toContain("vendor_nfet_10v0_asym");
    expect(text).not.toMatch(/(c_length|c_width|ad|as)=/i);
  }
});
