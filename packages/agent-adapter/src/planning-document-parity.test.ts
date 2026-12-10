import { createEmptyProject } from "@icm/model";
import { InMemorySymbolResolver, builtInSymbols } from "@icm/symbols";
import { describe, expect, it, vi } from "vitest";

import { buildPlanningDocument } from "./authoring-helper.js";
import { planActions } from "./authoring-plan.js";
import { buildAgentSessionSnapshot } from "./snapshot.js";

describe("buildPlanningDocument (#2892)", () => {
  const resolver = new InMemorySymbolResolver(builtInSymbols);

  function sampleProject() {
    const project = createEmptyProject("proj-1", "SpeedTest");
    const doc = project.documents[0];
    if (!doc) throw new Error("missing initial document");
    doc.id = "main";
    doc.name = "Top";
    project.topDocumentId = "main";
    doc.instances.push(
      {
        id: "r1",
        reference: "R1",
        symbolId: "resistor",
        placement: {
          position: { x: 100, y: 100 },
          rotation: 0,
          mirror: "none",
        },
        netlist: { parameters: { r: "1k" } },
      },
      {
        id: "r2",
        reference: "R2",
        symbolId: "resistor",
        placement: {
          position: { x: 240, y: 100 },
          rotation: 0,
          mirror: "none",
        },
        netlist: { parameters: { r: "2k" } },
      },
      {
        id: "p_in",
        symbolId: "port",
        placement: { position: { x: 40, y: 100 }, rotation: 0, mirror: "none" },
      },
    );
    doc.netlist = {
      name: "Top",
      formalParameters: [],
      terminals: [
        {
          id: "term-in",
          name: "VIN",
          direction: "input",
          netId: "net-in",
          interfaceInstanceIds: ["p_in"],
        },
      ],
    };
    doc.nets.push(
      {
        id: "net-in",
        terminals: [
          { instanceId: "p_in", pinName: "P" },
          { instanceId: "r1", pinName: "1" },
        ],
      },
      {
        id: "net-mid",
        terminals: [{ instanceId: "r1", pinName: "2" }],
      },
    );
    doc.routes.push({
      id: "route-in",
      netId: "net-in",
      start: { kind: "terminal", instanceId: "p_in", pinName: "P" },
      legs: [
        {
          id: "leg-1",
          mode: "auto",
          to: {
            kind: "endpoint",
            endpoint: { kind: "terminal", instanceId: "r1", pinName: "1" },
          },
        },
      ],
    });
    doc.annotations.push({
      id: "ann-r1",
      kind: "instance-label",
      binding: { kind: "instance-reference", instanceId: "r1" },
      anchor: {
        kind: "object",
        objectId: "r1",
        localOffset: { x: 0, y: -20 },
        fallbackPosition: { x: 100, y: 80 },
      },
      rotation: 0,
      alignment: "middle",
      locked: false,
    });
    doc.drafting = {
      objects: [
        {
          id: "note-1",
          kind: "text",
          anchor: { kind: "free", position: { x: 80, y: 40 } },
          content: { runs: [{ kind: "text", value: "Input stage" }] },
          rotation: 0,
          alignment: "start",
          locked: false,
          zIndex: 0,
        },
      ],
    };
    project.externalSubcircuitDefinitions.push({
      id: "ext-buf",
      name: "ext_buf",
      interfaceStatus: "declared",
      formalParameters: [],
      terminals: [
        { id: "ext-a", name: "A", direction: "input" },
        { id: "ext-y", name: "Y", direction: "output" },
      ],
    });
    return { project, document: doc };
  }

  it("plans actions identically to buildAgentSessionSnapshot without invoking snapshot()", () => {
    const { project, document } = sampleProject();
    const cases: readonly unknown[][] = [
      [
        {
          kind: "place-component",
          symbol: "resistor",
          position: { x: 360, y: 100 },
        },
      ],
      [
        {
          kind: "place-component",
          symbol: "external-subcircuit:ext-buf",
          position: { x: 420, y: 160 },
        },
      ],
      [
        {
          kind: "connect",
          from: { kind: "pin", instance: "R1", pin: "2" },
          to: { kind: "pin", instance: "R2", pin: "1" },
        },
      ],
      [
        {
          kind: "connect",
          from: { kind: "pin", instance: "VIN", pin: "P" },
          to: { kind: "point", x: 60, y: 140 },
        },
      ],
      [
        {
          kind: "add-label",
          target: { kind: "pin", instance: "R1", pin: "1" },
          text: "VIN",
        },
      ],
      [
        {
          kind: "add-label",
          target: { kind: "pin", instance: "R1", pin: "2" },
          text: "VMID",
        },
      ],
      [
        {
          kind: "move",
          target: { kind: "instance", reference: "R2" },
          to: { x: 280, y: 120 },
        },
      ],
      [
        {
          kind: "edit-text",
          target: { kind: "drafting", id: "note-1" },
          text: "Updated note",
        },
      ],
      [
        {
          kind: "connect",
          from: { kind: "pin", instance: "R1", pin: "NO_SUCH_PIN" },
          to: { kind: "point", x: 100, y: 160 },
        },
      ],
    ];

    for (const actions of cases) {
      let seqA = 0;
      const expected = planActions(actions, {
        allocateId: (prefix) => `${prefix}-${++seqA}`,
        snapshot: () =>
          buildAgentSessionSnapshot({ project, document, resolver }),
      });

      let seqB = 0;
      const snapshotSpy = vi.fn(() =>
        buildAgentSessionSnapshot({ project, document, resolver }),
      );
      const actual = planActions(actions, {
        allocateId: (prefix) => `${prefix}-${++seqB}`,
        snapshot: snapshotSpy,
        planningDocument: () =>
          buildPlanningDocument({ project, document, resolver }),
      });

      expect(snapshotSpy).not.toHaveBeenCalled();
      expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    }
  });
});
