import { resolveRouteGeometry } from "@icm/derived";
import { createEmptyDocument, createRoutePath } from "@icm/model";
import { InMemorySymbolResolver, builtInSymbols } from "@icm/symbols";
import { describe, expect, it } from "vitest";

import { gateRoutingOperationPlan } from "./routing-operation-plan.js";
import { planRoutingTransform } from "./routing-transform-planner.js";
import { executeTransaction } from "./transaction.js";

const resolver = new InMemorySymbolResolver(builtInSymbols);

function twoBranchRailCircuit() {
  const document = createEmptyDocument("cell", "Cell");
  document.presentation.grid = 10;
  document.instances.push(
    {
      id: "R1",
      reference: "R1",
      symbolId: "resistor",
      placement: { position: { x: 100, y: 80 }, rotation: 0, mirror: "none" },
    },
    {
      id: "R2",
      reference: "R2",
      symbolId: "resistor",
      placement: { position: { x: 200, y: 80 }, rotation: 0, mirror: "none" },
    },
  );
  document.nets.push({
    id: "VDD",
    terminals: [
      { instanceId: "R1", pinName: "1" },
      { instanceId: "R2", pinName: "1" },
    ],
  });
  document.annotations.push({
    id: "vdd-label",
    kind: "power-label",
    binding: { kind: "net-name", netId: "VDD" },
    netId: "VDD",
    anchor: {
      kind: "object",
      objectId: "j-start",
      localOffset: { x: -10, y: 0 },
      fallbackPosition: { x: -10, y: 0 },
    },
    alignment: "end",
    rotation: 0,
    locked: false,
  });
  document.connectivityEvidence.push({
    id: "claim-vdd",
    kind: "name-claim",
    netId: "VDD",
    name: "VDD",
    powerDomain: "vdd",
    scope: "local",
    owner: { kind: "power-marker", objectId: "vdd-label" },
  });
  document.junctions.push(
    {
      id: "j-start",
      netId: "VDD",
      position: { x: 0, y: 0 },
      role: "route-anchor",
    },
    {
      id: "j-tap1",
      netId: "VDD",
      position: { x: 100, y: 0 },
      role: "branch",
    },
    {
      id: "j-tap2",
      netId: "VDD",
      position: { x: 200, y: 0 },
      role: "branch",
    },
    {
      id: "j-end",
      netId: "VDD",
      position: { x: 240, y: 0 },
      role: "route-anchor",
    },
  );
  const rail = (id: string, from: string, to: string) =>
    createRoutePath({
      id,
      netId: "VDD",
      start: { kind: "junction", junctionId: from },
      end: { kind: "junction", junctionId: to },
      bends: [],
      modes: ["manual"],
      presentation: "power-rail",
    });
  document.routes.push(
    rail("rail-1", "j-start", "j-tap1"),
    rail("rail-2", "j-tap1", "j-tap2"),
    rail("rail-3", "j-tap2", "j-end"),
    createRoutePath({
      id: "tap-1",
      netId: "VDD",
      start: { kind: "junction", junctionId: "j-tap1" },
      end: { kind: "terminal", instanceId: "R1", pinName: "1" },
      bends: [],
      modes: ["manual"],
    }),
    createRoutePath({
      id: "tap-2",
      netId: "VDD",
      start: { kind: "junction", junctionId: "j-tap2" },
      end: { kind: "terminal", instanceId: "R2", pinName: "1" },
      bends: [],
      modes: ["manual"],
    }),
  );
  return document;
}

describe("stretching a partial selection overlapping a VDD power rail (#2809)", () => {
  it("stretches selected devices outward and slides selected rail junctions along the rail without bending it", () => {
    const document = twoBranchRailCircuit();
    // Crossing marquee around R2 catches rail-2, rail-3, j-tap2, j-end, tap-2
    const plan = planRoutingTransform(
      document,
      resolver,
      {
        instanceIds: ["R2"],
        routeIds: ["tap-2", "rail-2", "rail-3"],
        junctionIds: ["j-tap2", "j-end"],
      },
      { kind: "translate", delta: { x: 60, y: 20 } },
    );
    expect(plan.diagnostics).toEqual([]);
    const gate = gateRoutingOperationPlan(document, plan, {
      symbolResolver: resolver,
    });
    expect(gate.ok, JSON.stringify(!gate.ok && gate)).toBe(true);
    if (!gate.ok) return;
    const tx = executeTransaction(
      document,
      {
        transactionId: "stretch-right",
        documentId: document.id,
        expectedRevision: document.revision,
        actor: { kind: "human", id: "test" },
        edits: [...gate.edits],
      },
      { symbolResolver: resolver },
    );
    expect(tx.ok, JSON.stringify(!tx.ok && tx.error)).toBe(true);
    if (!tx.ok) return;

    const after = tx.document;
    expect(
      after.instances.find((i) => i.id === "R2")?.placement?.position,
    ).toEqual({
      x: 260,
      y: 100,
    });
    // Rail stays strictly horizontal at y = 0; unselected left junctions stay put
    expect(after.junctions.find((j) => j.id === "j-start")?.position).toEqual({
      x: 0,
      y: 0,
    });
    expect(after.junctions.find((j) => j.id === "j-tap1")?.position).toEqual({
      x: 100,
      y: 0,
    });
    // Selected right rail junctions stretch along x by +60 while keeping y = 0
    expect(after.junctions.find((j) => j.id === "j-tap2")?.position).toEqual({
      x: 260,
      y: 0,
    });
    expect(after.junctions.find((j) => j.id === "j-end")?.position).toEqual({
      x: 300,
      y: 0,
    });
    // Tap wire drops straight from (260, 0) to R2.1 at (260, 80)
    const tap2 = after.routes.find((r) => r.id === "tap-2");
    expect(
      tap2 && resolveRouteGeometry(after, resolver, tap2)?.centerline,
    ).toEqual([
      { x: 260, y: 0 },
      { x: 260, y: 80 },
    ]);
  });

  it("translates the whole power rail off-axis when every rail segment is selected", () => {
    const document = twoBranchRailCircuit();
    const plan = planRoutingTransform(
      document,
      resolver,
      {
        instanceIds: ["R1", "R2"],
        routeIds: ["rail-1", "rail-2", "rail-3", "tap-1", "tap-2"],
        junctionIds: ["j-start", "j-tap1", "j-tap2", "j-end"],
      },
      { kind: "translate", delta: { x: 20, y: -40 } },
    );
    const gate = gateRoutingOperationPlan(document, plan, {
      symbolResolver: resolver,
    });
    expect(gate.ok, JSON.stringify(!gate.ok && gate)).toBe(true);
    if (!gate.ok) return;
    const tx = executeTransaction(
      document,
      {
        transactionId: "move-whole-rail",
        documentId: document.id,
        expectedRevision: document.revision,
        actor: { kind: "human", id: "test" },
        edits: [...gate.edits],
      },
      { symbolResolver: resolver },
    );
    expect(tx.ok, JSON.stringify(!tx.ok && tx.error)).toBe(true);
    if (!tx.ok) return;
    for (const id of ["j-start", "j-tap1", "j-tap2", "j-end"]) {
      expect(tx.document.junctions.find((j) => j.id === id)?.position.y).toBe(
        -40,
      );
    }
  });

  it("extends an unselected free rail end when a selected tap slides outward past it", () => {
    const document = twoBranchRailCircuit();
    // Window marquee around R2 + j-tap2 leaves j-end (240, 0) unselected
    const plan = planRoutingTransform(
      document,
      resolver,
      {
        instanceIds: ["R2"],
        routeIds: ["tap-2"],
        junctionIds: ["j-tap2"],
      },
      { kind: "translate", delta: { x: 80, y: 0 } },
    );
    const gate = gateRoutingOperationPlan(document, plan, {
      symbolResolver: resolver,
    });
    expect(gate.ok, JSON.stringify(!gate.ok && gate)).toBe(true);
    if (!gate.ok) return;
    const tx = executeTransaction(
      document,
      {
        transactionId: "stretch-past-free-end",
        documentId: document.id,
        expectedRevision: document.revision,
        actor: { kind: "human", id: "test" },
        edits: [...gate.edits],
      },
      { symbolResolver: resolver },
    );
    expect(tx.ok, JSON.stringify(!tx.ok && tx.error)).toBe(true);
    if (!tx.ok) return;

    const after = tx.document;
    const tap2Pos = after.junctions.find((j) => j.id === "j-tap2")?.position;
    const endPos = after.junctions.find((j) => j.id === "j-end")?.position;
    expect(tap2Pos?.y).toBe(0);
    expect(tap2Pos?.x).toBe(280);
    if (endPos) {
      expect(endPos.y).toBe(0);
      expect(endPos.x).toBeGreaterThanOrEqual(280);
    }
  });

  it("keeps the rail intact and doglegs the tap when dragged inward past an unselected tap", () => {
    const document = twoBranchRailCircuit();
    const plan = planRoutingTransform(
      document,
      resolver,
      {
        instanceIds: ["R2"],
        routeIds: ["tap-2", "rail-2", "rail-3"],
        junctionIds: ["j-tap2", "j-end"],
      },
      { kind: "translate", delta: { x: -140, y: 20 } },
    );
    const gate = gateRoutingOperationPlan(document, plan, {
      symbolResolver: resolver,
    });
    expect(gate.ok, JSON.stringify(!gate.ok && gate)).toBe(true);
    if (!gate.ok) return;
    const tx = executeTransaction(
      document,
      {
        transactionId: "drag-inward",
        documentId: document.id,
        expectedRevision: document.revision,
        actor: { kind: "human", id: "test" },
        edits: [...gate.edits],
      },
      { symbolResolver: resolver },
    );
    expect(tx.ok, JSON.stringify(!tx.ok && tx.error)).toBe(true);
    if (!tx.ok) return;
    expect(
      tx.document.instances.find((i) => i.id === "R2")?.placement?.position,
    ).toEqual({ x: 60, y: 100 });
    expect(
      tx.document.junctions.find((j) => j.id === "j-tap1")?.position,
    ).toEqual({ x: 100, y: 0 });
  });

  it("rotates a partial selection overlapping a VDD rail without bending the rail", () => {
    const document = twoBranchRailCircuit();
    const plan = planRoutingTransform(
      document,
      resolver,
      {
        instanceIds: ["R2"],
        routeIds: ["tap-2", "rail-2", "rail-3"],
        junctionIds: ["j-tap2", "j-end"],
      },
      { kind: "rotate", degrees: 90 },
    );
    const gate = gateRoutingOperationPlan(document, plan, {
      symbolResolver: resolver,
    });
    expect(gate.ok, JSON.stringify(!gate.ok && gate)).toBe(true);
    if (!gate.ok) return;
    const tx = executeTransaction(
      document,
      {
        transactionId: "rotate-partial",
        documentId: document.id,
        expectedRevision: document.revision,
        actor: { kind: "human", id: "test" },
        edits: [...gate.edits],
      },
      { symbolResolver: resolver },
    );
    expect(tx.ok, JSON.stringify(!tx.ok && tx.error)).toBe(true);
    if (!tx.ok) return;
    for (const id of ["j-start", "j-tap1", "j-tap2", "j-end"]) {
      expect(tx.document.junctions.find((j) => j.id === id)?.position.y).toBe(
        0,
      );
    }
  });

  it("refuses partial rail slide when an affected rail segment is locked", () => {
    const document = twoBranchRailCircuit();
    document.routes = document.routes.map((r) =>
      r.id === "rail-2"
        ? {
            ...r,
            legs: r.legs.map((leg) => ({ ...leg, mode: "locked" as const })),
          }
        : r,
    );
    const plan = planRoutingTransform(
      document,
      resolver,
      {
        instanceIds: ["R2"],
        routeIds: ["tap-2"],
        junctionIds: ["j-tap2"],
      },
      { kind: "translate", delta: { x: 40, y: 0 } },
    );
    expect(plan.diagnostics.map((d) => d.code)).toContain(
      "ROUTING_TRANSFORM_PROTECTED",
    );
  });

  it("does not push a rail end off a stationary direct pin contact", () => {
    const document = twoBranchRailCircuit();
    const endJunction = document.junctions.find((j) => j.id === "j-end");
    if (!endJunction) throw new Error("Missing j-end");
    document.instances.push({
      id: "R3",
      symbolId: "resistor",
      reference: "R3",
      placement: { position: { x: 240, y: 20 }, rotation: 0, mirror: "none" },
    });
    const vddNet = document.nets.find((n) => n.id === "VDD");
    vddNet?.terminals.push({ instanceId: "R3", pinName: "1" });
    endJunction.contactAnchor = { instanceId: "R3", pinName: "1" };

    // Even if the far-left stationary rail label is locked, stretching R2 on the right succeeds
    const leftLabel = document.annotations.find((a) => a.id === "vdd-label");
    if (leftLabel) leftLabel.locked = true;

    const plan = planRoutingTransform(
      document,
      resolver,
      {
        instanceIds: ["R2"],
        routeIds: ["tap-2"],
        junctionIds: ["j-tap2"],
      },
      { kind: "translate", delta: { x: 80, y: 0 } },
    );
    const gate = gateRoutingOperationPlan(document, plan, {
      symbolResolver: resolver,
    });
    expect(gate.ok, JSON.stringify(!gate.ok && gate)).toBe(true);
    if (!gate.ok) return;
    const endMove = gate.edits.find(
      (e) => e.kind === "move_junction" && e.junctionId === "j-end",
    );
    expect(endMove).toBeUndefined();
  });
});
