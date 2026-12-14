import { parseProject, serializeProject } from "@icm/project-protocol";
import {
  emptyAgentProject,
  liveAgentEditor,
} from "../../../agent/live-agent-editor.test-support";
import { preferencesForProject } from "../../netlist-export/global-models";
import { createDefaultNetlistExportPreferences } from "../../netlist-export/netlist-export-preferences";
import {
  instanceModelTarget,
  placementModelTarget,
  placementProcessFill,
} from "../../netlist-export/netlist-process";
import { reviewedExternalBindingForMaster } from "@icm/devices";
import { expect, it } from "vitest";
import { experiment, exported, importCircuit } from "./gf180mcu.test-support";

it("preserves native bipolar terminals and independent substrates across import, reopen and export", async () => {
  expect(
    reviewedExternalBindingForMaster("npn_00p54x02p00")?.terminals.map(
      ({ targetName, interaction }) => [targetName, interaction],
    ),
  ).toEqual([
    ["C", "canvas"],
    ["B", "canvas"],
    ["E", "canvas"],
    ["S", "property"],
  ]);
  const project = await importCircuit([
    "Xn1 c1 b1 e1 sub1 npn_00p54x02p00 dtemp=0",
    "Xn2 c2 b2 e2 sub2 npn_00p54x02p00",
    "Xp c3 b3 e3 pnp_05p00x00p42 par={1+1}",
  ]);
  for (const format of ["spice", "spectre"] as const) {
    const deck = exported(project, format).replace(/[()]/g, "");
    expect(deck).toMatch(/c1 b1 e1 sub1 npn_00p54x02p00 dtemp=0/i);
    expect(deck).toMatch(/c2 b2 e2 sub2 npn_00p54x02p00\s*$/im);
    expect(deck).toMatch(/c3 b3 e3 pnp_05p00x00p42 par=\{?1\+1\}?/i);
  }
});

it("places both GF180 bipolar polarities through the Agent and binds two NPN substrates independently", async () => {
  const original = emptyAgentProject("GF180 bipolar");
  original.netlistSettings = { process: "gf180mcu", profiles: {} };
  const prefs = preferencesForProject(
    original.netlistSettings,
    createDefaultNetlistExportPreferences(),
  );
  const { controller, client } = liveAgentEditor({
    project: original,
    planning: {
      processProfile: () => prefs.profiles[prefs.selected],
      processModelTarget: (project, symbolId) =>
        placementModelTarget(project, prefs, symbolId),
      processFill: (project, documentId, edits) =>
        placementProcessFill(project, prefs, documentId, edits),
    },
  });
  await client.connect("session-1.code");
  const apply = async (actions: Parameters<typeof client.applyActions>[0]) => {
    const result = await client.applyActions(actions);
    expect(result.ok, result.message).toBe(true);
  };
  await apply([
    {
      kind: "place-component",
      symbol: "npn",
      reference: "Q1",
      position: { x: 300, y: 200 },
    },
    {
      kind: "place-component",
      symbol: "npn",
      reference: "Q2",
      position: { x: 480, y: 200 },
    },
    {
      kind: "place-component",
      symbol: "pnp",
      reference: "Q3",
      position: { x: 650, y: 200 },
    },
  ]);
  const target = (reference: string) => ({
    kind: "instance" as const,
    reference,
  });
  const pin = (reference: string, pin: string) => ({
    kind: "pin" as const,
    instance: reference,
    pin,
  });
  await apply([
    { kind: "set-model", target: target("Q2"), model: "npn_00p54x08p00" },
    { kind: "set-property", target: target("Q2"), set: { m: "2", dtemp: "0" } },
    {
      kind: "connect",
      from: pin("Q1", "E"),
      to: { kind: "point", x: 300, y: 310 },
    },
    {
      kind: "connect",
      from: pin("Q2", "E"),
      to: { kind: "point", x: 480, y: 310 },
    },
  ]);
  const { snapshot } = await client.snapshot(undefined, { refresh: true });
  for (const reference of ["Q1", "Q2"]) {
    const instance = snapshot.document.instances.find(
      (item) => item.reference === reference,
    )!;
    const net = snapshot.document.nets.find((item) =>
      item.terminals.some(
        (terminal) =>
          terminal.instanceId === instance.id && terminal.pinName === "E",
      ),
    );
    expect(net).toBeDefined();
    await apply([
      {
        kind: "set-terminal-net",
        target: target(reference),
        pin: "S",
        net: { kind: "net", id: net!.id },
      },
    ]);
  }
  const reopened = parseProject(serializeProject(controller.project));
  const document = reopened.documents.find(
    ({ id }) => id === reopened.topDocumentId,
  )!;
  const parts = document.instances.filter(
    ({ symbolId }) => symbolId === "npn" || symbolId === "pnp",
  );
  expect(
    parts.map((instance) => instanceModelTarget(reopened, instance)),
  ).toEqual(["npn_00p54x02p00", "npn_00p54x08p00", "pnp_05p00x00p42"]);
  expect(parts[1]?.netlist?.parameters).toMatchObject({ m: "2", dtemp: "0" });
  const substrateNets = parts
    .slice(0, 2)
    .map(
      (part) =>
        document.nets.find((net) =>
          net.terminals.some(
            (terminal) =>
              terminal.instanceId === part.id && terminal.pinName === "S",
          ),
        )?.id,
    );
  expect(substrateNets.every(Boolean)).toBe(true);
  expect(new Set(substrateNets).size).toBe(2);
});

it("identifies a geometry argument on a fixed emitter and rejects an unqualified statistical section", async () => {
  const inputs = [
    "Vc c 0 1.2",
    "Vb b 0 0.65",
    "Vs sub 0 0",
    ".control",
    "op",
    "write out.raw i(vc)",
    ".endc",
  ];
  const invalid = await importCircuit(["Xq c b 0 sub npn_00p54x02p00 w=2u"]);
  const invalidRun = await experiment(invalid, inputs);
  await expect(invalidRun("bjt_typical")).rejects.toThrow(
    /UNKNOWN_SUBCIRCUIT_PARAMETER.*unknown formal parameter w/i,
  );
  const project = await importCircuit(["Xq c b 0 sub npn_00p54x02p00"]);
  const run = await experiment(project, inputs);
  await expect(run("bjt_statistical")).rejects.toThrow(
    /bjt_statistical|corner/i,
  );
});
