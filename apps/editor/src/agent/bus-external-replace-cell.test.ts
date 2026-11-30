import { describe, expect, it } from "vitest";
import { createDesignNetlistExport } from "@icm/netlist";
import { resolveEndpointPoint } from "@icm/derived";
import { hierarchicalSymbolId } from "@icm/symbols";
import {
  createEmptyDocument,
  createEmptyProject,
  routeEndpoints,
  type CircuitProject,
} from "@icm/model";
import { createExternalSubcircuitInstance } from "@icm/edit-engine";
import { liveAgentEditor } from "./live-agent-editor.test-support";
import {
  artwork,
  bits,
  busExternalProject,
  dac8,
  dataMembers,
  documentEdit,
  drawBusWire,
  endpoint,
  withCellPins,
  withDacCell,
} from "../../../../packages/edit-engine/src/bus-external-terminal.test-support";

/** Run one Agent transaction in `documentId`. */
function act(
  editor: ReturnType<typeof liveAgentEditor>,
  documentId: string,
  actions: unknown[],
) {
  const { controller, service } = editor;
  const document = controller.project.documents.find(
    (cell) => cell.id === documentId,
  )!;
  return service.handle({
    apiVersion: "3.0",
    requestId: `bus-external-${documentId}-${document.revision}`,
    transactionId: `bus-external-${documentId}-${document.revision}`,
    operation: "transact",
    documentId,
    expectedRevision: document.revision,
    expectedStructureRevision: controller.project.structureRevision,
    actions,
  } as never);
}

/** X1 wired with a bus, X2 with a No Connect on D<0>, both drawn with custom artwork. */
function wiredCallers(): CircuitProject {
  const project = busExternalProject(dac8(), (draft) => {
    artwork({})(draft);
    const top = draft.documents[0]!;
    top.instances.push({
      ...createExternalSubcircuitInstance(
        "X2",
        draft.externalSubcircuitDefinitions[0]!,
        { position: { x: 300, y: 400 }, rotation: 0, mirror: "none" },
      ),
      symbolId: "dac-artwork",
    });
    top.noConnects.push({
      id: "x2-d0",
      endpoint: {
        kind: "terminal",
        instanceId: "X2",
        pinName: "D<7:0>",
        memberId: "dac-d-0",
      },
    });
  });
  return withDacCell(drawBusWire(project));
}

const top = (project: CircuitProject) =>
  project.documents.find((cell) => cell.id === "top")!;

describe("replace-cell for the callers of an external circuit (#2728)", () => {
  it("moves every caller to a Cell with the same Pins, keeping each member's Net, pin position and wire", () => {
    const editor = liveAgentEditor({ project: wiredCallers() });
    const { controller } = editor;
    const artworkSymbol = controller.project.componentDefinitions!.find(
      (component) => component.symbol.id === "dac-artwork",
    )!.symbol;
    // The plugin first draws the Cell with the callers' artwork.
    const drawn = act(editor, "dac-cell", [
      {
        kind: "set-cell-symbol-artwork",
        symbolMode: "custom",
        artworkText: JSON.stringify(artworkSymbol),
        pinMap: { "D<7:0>": { pinName: "D" }, OUT: { pinName: "Y" } },
      },
    ]);
    expect(drawn.ok, JSON.stringify(drawn).slice(0, 600)).toBe(true);

    const before = structuredClone(top(controller.project));
    const resolverBefore = controller.resolver;
    const ends = (project: CircuitProject) =>
      top(project).routes.flatMap((route) =>
        routeEndpoints(route).flatMap((end) =>
          end.kind === "terminal" && end.instanceId === "X1" ? [end] : [],
        ),
      );
    const pointsBefore = ends(controller.project).map((end) =>
      resolveEndpointPoint(before, resolverBefore, end),
    );
    const replaced = act(editor, "top", [
      {
        kind: "replace-cell",
        instanceIds: ["X1"],
        replacementId: "dac-cell",
        allUses: true,
      },
    ]);
    expect(replaced.ok, JSON.stringify(replaced).slice(0, 600)).toBe(true);

    const after = top(controller.project);
    for (const id of ["X1", "X2"])
      expect(after.instances.find((item) => item.id === id)).toMatchObject({
        symbolId: hierarchicalSymbolId("dac_cell"),
        netlist: {
          binding: { kind: "subcircuit", childDocumentId: "dac-cell" },
        },
      });
    const cellMembers = controller.project.documents
      .find((cell) => cell.id === "dac-cell")!
      .netlist!.terminals.find((terminal) => terminal.name === "D<7:0>")!
      .signal!.members;
    for (const [index, member] of dataMembers.entries()) {
      const net = before.nets.find((item) =>
        item.terminals.some(
          (terminal) =>
            terminal.instanceId === "X1" && terminal.memberId === member.id,
        ),
      )!;
      expect(
        after.nets.find((item) => item.id === net.id)!.terminals,
      ).toContainEqual({
        instanceId: "X1",
        pinName: "D<7:0>",
        memberId: cellMembers[index]!.id,
      });
    }
    expect(
      after.noConnects.find((mark) => mark.id === "x2-d0")!.endpoint.memberId,
    ).toBe(cellMembers.at(-1)!.id);
    // The wire keeps its path and lanes; only the pin's member IDs are the Cell's.
    const wire = (document: typeof before) =>
      document.routes.find((route) => route.id === "data-bus")!;
    expect(
      wire(after).legs.map((leg) => leg.to.kind === "bend" && leg.to.position),
    ).toEqual(
      wire(before).legs.map((leg) => leg.to.kind === "bend" && leg.to.position),
    );
    expect(wire(after).members!.map((lane) => lane.netId)).toEqual(
      wire(before).members!.map((lane) => lane.netId),
    );
    expect(wire(after).members!.map((lane) => lane.endMemberId)).toEqual(
      cellMembers.map((member) => member.id),
    );
    expect(
      ends(controller.project).map((end) =>
        resolveEndpointPoint(after, controller.resolver, end),
      ),
    ).toEqual(pointsBefore);

    // X2 is only there to be moved; X1's call is the one wired.
    const wired = structuredClone(controller.project);
    const parent = top(wired);
    parent.instances = parent.instances.filter((item) => item.id !== "X2");
    parent.noConnects = [];
    const exported = createDesignNetlistExport(wired, { format: "spice" });
    expect(exported.status, JSON.stringify(exported.diagnostics)).toBe("ready");
    if (exported.status !== "ready") return;
    expect(exported.file.text).toContain(
      `X1 ${bits.map((bit) => `d_${bit}_`).join(" ")} out dac_cell`,
    );
  });

  it.each([
    [
      "Pin names",
      (project: CircuitProject) =>
        withCellPins(withEmptyCell(project), "dac-cell", [
          ["cell-d", "D<0:7>", "input", 0],
          ["cell-out", "OUT", "output", 200],
        ]),
      "Pins differ: no D<7:0>, extra D<0:7>",
    ],
    [
      "a bus width",
      (project: CircuitProject) => {
        // A scalar terminal whose name only reads like a bus.
        delete project.externalSubcircuitDefinitions[0]!.terminals[0]!.signal;
        return withDacCell(project);
      },
      "Pins differ: D<7:0> is 1 wide, not 8",
    ],
  ])("refuses a Cell whose %s differ", (_, edit, message) => {
    const project = busExternalProject();
    const editor = liveAgentEditor({ project: edit(structuredClone(project)) });
    const before = structuredClone(editor.controller.project);
    const result = act(editor, "top", [
      { kind: "replace-cell", instanceIds: ["X1"], replacementId: "dac-cell" },
    ]);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain(message);
    expect(editor.controller.project).toEqual(before);
  });

  it("keeps each member's Net when a Cell replaces a Cell whose bus Pin has other member IDs", () => {
    let project = createEmptyProject("cells", "Cells", "top");
    project.documents[0]!.netlist!.name = "cells_top";
    for (const [id, name] of [
      ["pass-a", "pass_a"],
      ["pass-b", "pass_b"],
    ] as const) {
      const cell = createEmptyDocument(id, name);
      cell.netlist!.name = name;
      project = withCellPins(
        { ...project, documents: [...project.documents, cell] },
        id,
        [[`${id}-in`, "IN<1:0>", "input", 0]],
      );
    }
    project.documents[0]!.instances.push({
      id: "X",
      reference: "X1",
      symbolId: hierarchicalSymbolId("pass_a"),
      placement: { position: { x: 300, y: 0 }, rotation: 0, mirror: "none" },
      netlist: {
        binding: { kind: "subcircuit", childDocumentId: "pass-a" },
        parameters: {},
      },
    });
    project = withCellPins(project, "top", [["t-in", "T<1:0>", "input", 0]]);
    const members = (id: string) =>
      project.documents.find((cell) => cell.id === id)!.netlist!.terminals[0]!
        .signal!.members;
    project = documentEdit(
      project,
      members("top").map((member, index) => ({
        kind: "connect_endpoints",
        from: endpoint("t-in", "P", member.id),
        to: endpoint("X", "IN<1:0>", members("pass-a")[index]!.id),
      })),
    );
    const editor = liveAgentEditor({ project });
    const result = act(editor, "top", [
      { kind: "replace-cell", instanceIds: ["X"], replacementId: "pass-b" },
    ]);
    expect(result.ok, JSON.stringify(result).slice(0, 600)).toBe(true);
    const nets = top(editor.controller.project).nets;
    for (const [index, member] of members("top").entries())
      expect(
        nets.find((net) =>
          net.terminals.some((terminal) => terminal.memberId === member.id),
        )!.terminals,
      ).toContainEqual({
        instanceId: "X",
        pinName: "IN<1:0>",
        memberId: members("pass-b")[index]!.id,
      });
  });
});

function withEmptyCell(project: CircuitProject): CircuitProject {
  const cell = createEmptyDocument("dac-cell", "dac_cell");
  cell.netlist!.name = "dac_cell";
  return { ...project, documents: [...project.documents, cell] };
}
