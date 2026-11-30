import { describe, expect, it } from "vitest";
import {
  CircuitProjectSchema,
  type CircuitProject,
  type ExternalSubcircuitDefinition,
} from "@icm/model";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  externalSubcircuitSymbolId,
  withProjectComponentDefinitions,
} from "@icm/symbols";
import { createDesignNetlistExport } from "@icm/netlist";
import {
  buildProjectConnectivityIndex,
  resolveEndpointConnection,
  runErcChecks,
} from "@icm/derived";
import { parseProject } from "@icm/project-protocol";
import { encodeProjectFile } from "../../project-protocol/src/owned-project-file.js";
import {
  createFreeWireAnchor,
  proposeWireCommit,
  type WireSource,
} from "./wire-commit-planner.js";
import { selectWireExpression } from "./wire-member-choice.js";
import { signalEndpointMembers } from "./signal-endpoint.js";
import {
  executeProjectTransaction,
  type ProjectStructureEdit,
} from "./project-transaction.js";
import {
  artwork,
  bits,
  busExternalProject,
  dac8,
  dataMembers,
  drawBusWire,
  endpoint,
  documentEdit,
  transact,
} from "./bus-external-terminal.test-support.js";

function exportedCall(project: CircuitProject, format: "spice" | "spectre") {
  const exported = createDesignNetlistExport(project, {
    format,
    callsWithoutBodies: true,
  });
  expect(exported.status, JSON.stringify(exported.diagnostics)).toBe("ready");
  if (exported.status !== "ready") throw new Error("Export refused");
  return exported.file.text
    .split("\n")
    .find((line) => line.trim().startsWith("X1 "))!
    .trim();
}

describe("bus terminals on external subcircuit definitions", () => {
  it("draws a bus wire to the external block and, reopened at schema 88, calls the members in order in SPICE and Spectre", () => {
    // Written as the writer release will write it: release 1 writes 87.
    const project = parseProject(
      JSON.stringify(
        encodeProjectFile(
          withProjectComponentDefinitions(drawBusWire(busExternalProject())),
          88,
        ),
      ),
    );
    const top = project.documents.find((d) => d.id === "top")!;
    const memberNets = dataMembers.map(
      (member) =>
        top.nets.find((net) =>
          net.terminals.some(
            (terminal) =>
              terminal.instanceId === "X1" &&
              terminal.pinName === "D<7:0>" &&
              terminal.memberId === member.id,
          ),
        )?.id,
    );
    expect(memberNets.every(Boolean)).toBe(true);
    expect(new Set(memberNets).size).toBe(8);
    // Each dialect spells a member Net as it spells a Cell bus member.
    const spice = bits.map((bit) => `d_${bit}_`).join(" ");
    const spectre = bits.map((bit) => `d\\<${bit}\\>`).join(" ");
    expect(exportedCall(project, "spice")).toBe(`X1 ${spice} out dac8`);
    expect(exportedCall(project, "spectre")).toBe(`X1 (${spectre} out) dac8`);
  });

  it("taps one member of the external bus pin with a scalar wire", () => {
    const project = busExternalProject();
    const top = project.documents.find((d) => d.id === "top")!;
    const resolver = createProjectSymbolResolver(project, builtInSymbols);
    const pin = endpoint("X1", "D<7:0>");
    const members = signalEndpointMembers(top, resolver, pin)!;
    const source: WireSource = {
      endpoint: pin,
      connection: resolveEndpointConnection(top, resolver, pin)!,
      members,
      netId: members[0]!.netId,
      preludeEdits: [],
    };
    const bit = selectWireExpression(top, source, "D<3>");
    const tapped = documentEdit(
      project,
      proposeWireCommit(
        bit,
        createFreeWireAnchor({ x: 300, y: -200 }, bit.netId!, true, "tap-end"),
        [],
        { routeId: "tap", newNetId: "tap-net" },
      ).edits,
    );
    expect(
      tapped.documents
        .find((d) => d.id === "top")!
        .routes.find((route) => route.id === "tap")!.start,
    ).toEqual(endpoint("X1", "D<7:0>", "dac-d-3"));
  });

  it("draws the automatic external block with one bus pin", () => {
    const project = busExternalProject();
    const pin = createProjectSymbolResolver(project, builtInSymbols)
      .resolve(externalSubcircuitSymbolId("dac"))!
      .definition.pins.find((item) => item.name === "D<7:0>")!;
    expect(pin.signalMembers).toEqual(dataMembers);
  });

  it("marks one member No Connect and names each other unconnected member in ERC", () => {
    const project = documentEdit(busExternalProject(), [
      {
        kind: "add_no_connect",
        noConnect: {
          id: "unused-bit",
          endpoint: {
            kind: "terminal",
            instanceId: "X1",
            pinName: "D<7:0>",
            memberId: "dac-d-0",
          },
        },
      },
    ]);
    const resolver = createProjectSymbolResolver(project, builtInSymbols);
    const findings = runErcChecks(
      project,
      buildProjectConnectivityIndex(project, resolver),
      resolver,
    ).filter(
      (item) =>
        item.code === "ERC_UNCONNECTED_PIN" &&
        item.parameters.instanceId === "X1",
    );
    expect(findings.map((item) => item.parameters.memberName)).toEqual(
      dataMembers.slice(0, 7).map((member) => member.name),
    );
  });

  it.each([
    ["takes its members from the terminal", undefined],
    ["lists the terminal's members", dataMembers],
  ])(
    "maps the bus terminal to one drawn pin of custom artwork that %s",
    (_, drawn) => {
      const project = drawBusWire(
        busExternalProject(dac8(), artwork({ drawn })),
      );
      const pin = createProjectSymbolResolver(project, builtInSymbols)
        .resolve("dac-artwork")!
        .definition.pins.find((item) => item.name === "D<7:0>")!;
      expect(pin.signalMembers).toEqual(dataMembers);
      expect(pin.presentation.displayName).toBe("D");
      expect(exportedCall(project, "spice")).toBe(
        `X1 ${bits.map((bit) => `d_${bit}_`).join(" ")} out dac8`,
      );
    },
  );

  it.each([
    [
      "drawn members out of order",
      artwork({ drawn: dataMembers.toReversed() }),
      "must list bus terminal D<7:0>'s 8 member IDs in order",
    ],
    [
      "a bus drawn for a scalar terminal",
      artwork({ drawnOut: dataMembers }),
      "draws a bus, but terminal OUT is scalar",
    ],
    [
      "a bus terminal mapped to a supply",
      artwork({ supply: true }),
      "Bus terminal D<7:0> maps to one graphical pin, not a supply",
    ],
  ])("refuses custom artwork with %s", (_, edit, message) => {
    expect(() => busExternalProject(dac8(), edit)).toThrow(message);
  });

  it.each([
    [
      "members out of expression order",
      (definition: ExternalSubcircuitDefinition) =>
        definition.terminals[0]!.signal!.members.reverse(),
      "Signal member name and order must match its expression",
    ],
    [
      "a member count other than the width",
      (definition: ExternalSubcircuitDefinition) =>
        definition.terminals[0]!.signal!.members.pop(),
      "Signal member count must match its expression width",
    ],
    [
      "a name that is no signal expression",
      (definition: ExternalSubcircuitDefinition) => {
        definition.terminals[0]!.name = "D<7:0";
      },
      "Signal expression is invalid",
    ],
    [
      "a member named like another port",
      (definition: ExternalSubcircuitDefinition) =>
        definition.terminals.push({
          id: "dac-d0",
          name: "D<0>",
          direction: "input",
        }),
      "Duplicate external subcircuit ports name: D<0>",
    ],
  ])("refuses a bus terminal with %s", (_, edit, message) => {
    const definition = dac8();
    edit(definition);
    expect(() => busExternalProject(definition)).toThrow(message);
  });

  it.each([
    ["a member on a scalar terminal", "OUT", "dac-d-7"],
    ["no member on a bus terminal", "D<7:0>", undefined],
    ["an unknown member", "D<7:0>", "dac-d-8"],
  ])("refuses a caller endpoint with %s", (_, pinName, memberId) => {
    const project = busExternalProject();
    const top = project.documents.find((d) => d.id === "top")!;
    top.nets.push({
      id: "stray",
      terminals: [
        { instanceId: "X1", pinName, ...(memberId ? { memberId } : {}) },
      ],
    });
    expect(() => CircuitProjectSchema.parse(project)).toThrow(
      "Terminal endpoint must select an existing scalar member of its declared interface",
    );
  });

  it("applies a model source that lists the bus members in place, keeping the terminal and its callers", () => {
    const wired = drawBusWire(busExternalProject());
    const ports = [...dataMembers.map((member) => member.name), "OUT"];
    const applied = transact(wired, [modelSource(ports)]);
    const definition = applied.externalSubcircuitDefinitions[0]!;
    expect(definition.terminals.map((terminal) => terminal.id)).toEqual([
      "dac-d",
      "dac-out",
    ]);
    expect(definition.terminals[0]!.signal!.members).toEqual(dataMembers);
    const exported = createDesignNetlistExport(applied, { format: "spice" });
    expect(exported.status, JSON.stringify(exported.diagnostics)).toBe("ready");
    if (exported.status !== "ready") return;
    expect(exported.file.text).toContain(
      `X1 ${bits.map((bit) => `d_${bit}_`).join(" ")} out dac8`,
    );
    // A source that no longer lists the members in place is no longer the
    // definition's implementation.
    const drifted = structuredClone(applied);
    drifted.modelSources![0]!.files[0]!.text = `.subckt dac8 ${[
      ...ports.slice(0, 8).toReversed(),
      "OUT",
    ].join(" ")}\n.ends dac8\n`;
    const mismatch = createDesignNetlistExport(drifted, { format: "spice" });
    expect(mismatch.status).toBe("blocked");
    expect(mismatch.diagnostics.map((item) => item.code)).toContain(
      "MODEL_INTERFACE_MISMATCH",
    );
    // Listed in another order, the members are other ports: the wired bus
    // terminal would go, and that needs an explicit remap or disconnect.
    const reordered = executeProjectTransaction(wired, {
      transactionId: "bus-external-reordered",
      projectId: wired.id,
      expectedStructureRevision: wired.structureRevision,
      actor: { kind: "human", id: "bus-external" },
      edits: [modelSource([...ports.slice(0, 8).toReversed(), "OUT"])],
    });
    expect(reordered.ok).toBe(false);
  });
});

/** Apply `.subckt dac8 <ports>` as the definition's Project-owned source. */
function modelSource(ports: readonly string[]): ProjectStructureEdit {
  return {
    kind: "apply_model_source",
    source: {
      id: "dac-source",
      revision: 0,
      language: "spice",
      entry: "dac8.spice",
      dependencies: [],
      files: [
        {
          path: "dac8.spice",
          text: `.subckt dac8 ${ports.join(" ")}\n.ends dac8\n`,
        },
      ],
    },
    definitions: [{ definitionId: "dac", entry: "dac8" }],
  } as ProjectStructureEdit;
}
