import { expect, it } from "vitest";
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
import { exported } from "./gf180mcu.test-support";

it("draws a protected pad with IHP's ESD cells, their undrawn pins on their own rails (#3210)", async () => {
  const project = emptyAgentProject("Protected pad");
  project.netlistSettings = { process: "sg13g2", profiles: {} };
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
  expect(
    deviceModelChoices(
      controller.project,
      project.topDocumentId,
      "sg13g2",
      "diode",
    ).map((choice) => choice.value),
  ).toEqual([
    "diodevdd_2kv",
    "diodevdd_4kv",
    "diodevss_2kv",
    "diodevss_4kv",
    "nmoscl_2",
    "nmoscl_4",
  ]);

  const parts = [
    ["D1", "diodevdd_2kv", 300, 160],
    ["D2", "diodevss_2kv", 300, 280],
    ["D3", "nmoscl_2", 420, 220],
  ] as const;
  // Bound before any rail is drawn: the undrawn pins have to find it later.
  for (const [reference, model, x, y] of parts)
    await apply([
      {
        kind: "place-component",
        symbol: "diode",
        reference,
        position: { x, y },
        rotation: 270,
      },
      { kind: "set-model", target: { kind: "instance", reference }, model },
    ]);
  const pin = (reference: string, name: string) => ({
    kind: "pin" as const,
    instance: reference,
    pin: name,
  });
  const marker = (id: string, name: string) => ({
    kind: "pin" as const,
    instance: { kind: "instance" as const, id },
    pin: name,
  });
  await apply([
    {
      kind: "place-component",
      symbol: "vdd-port",
      id: "vdd1",
      reference: "VDD",
      pinAnchor: { pinName: "P", position: { x: 300, y: 100 } },
    },
    {
      kind: "place-component",
      symbol: "ground",
      id: "g1",
      pinAnchor: { pinName: "0", position: { x: 300, y: 340 } },
    },
    {
      kind: "place-component",
      symbol: "port",
      reference: "PAD",
      direction: "inout",
      pinAnchor: { pinName: "P", position: { x: 200, y: 220 } },
    },
    { kind: "connect", from: marker("vdd1", "P"), to: pin("D1", "K") },
    { kind: "connect", from: pin("D1", "A"), to: pin("D2", "K") },
    { kind: "connect", from: pin("PAD", "P"), to: pin("D2", "K") },
    { kind: "connect", from: pin("D2", "A"), to: marker("g1", "0") },
    { kind: "connect", from: marker("vdd1", "P"), to: pin("D3", "K") },
    { kind: "connect", from: pin("D3", "A"), to: marker("g1", "0") },
  ]);
  const reopened = parseProject(serializeProject(controller.project));
  expect(
    exported(reopened)
      .split("\n")
      .filter((line) => line.startsWith("XD")),
  ).toEqual([
    "XD1 VDD PAD VSS diodevdd_2kv m=1",
    "XD2 VDD PAD VSS diodevss_2kv m=1",
    "XD3 VDD VSS nmoscl_2 m=1",
  ]);
});
