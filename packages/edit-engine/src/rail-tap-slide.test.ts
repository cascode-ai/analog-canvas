import { resolveRouteGeometry } from "@icm/derived";
import { createEmptyDocument, createRoutePath } from "@icm/model";
import { InMemorySymbolResolver, builtInSymbols } from "@icm/symbols";
import { describe, expect, it } from "vitest";

import { proposeWireSegmentMove } from "./routing-planner.js";
import { executeTransaction } from "./transaction.js";

const resolver = new InMemorySymbolResolver(builtInSymbols);

function railWithHiddenTapLeg() {
  const document = createEmptyDocument("rail", "Rail");
  document.nets.push({ id: "VDD", terminals: [] });
  document.annotations.push({
    id: "vdd-label",
    kind: "power-label",
    binding: { kind: "net-name", netId: "VDD" },
    netId: "VDD",
    anchor: { kind: "free", position: { x: 0, y: -20 } },
    alignment: "start",
    rotation: 0,
    locked: false,
  });
  document.connectivityEvidence.push({
    id: "claim-vdd",
    kind: "name-claim",
    netId: "VDD",
    name: "VDD",
    scope: "global",
    owner: { kind: "power-marker", objectId: "vdd-label" },
  });
  const junction = (id: string, x: number, y: number) => ({
    id,
    netId: "VDD",
    position: { x, y },
    role: "route-anchor" as const,
  });
  document.junctions.push(
    junction("start", 0, 0),
    { ...junction("tap", 100, 0), role: "branch" as const },
    junction("end", 200, 0),
    { ...junction("down", 40, 100), role: "branch" as const },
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
    rail("rail-left", "start", "tap"),
    rail("rail-right", "tap", "end"),
  );
  // The tap leaves at x 100, runs 60 along the rail, then drops at x 40.
  const branch = createRoutePath({
    id: "branch",
    netId: "VDD",
    start: { kind: "junction", junctionId: "tap" },
    end: { kind: "junction", junctionId: "down" },
    bends: [{ x: 40, y: 0 }],
    modes: ["manual", "manual"],
  });
  document.routes.push(branch);
  return { document, branch };
}

describe("a tap wire never hides inside its power rail (#2890)", () => {
  it("slides the tap to where the wire leaves the rail on the next edit of that wire", () => {
    const { document, branch } = railWithHiddenTapLeg();
    const result = executeTransaction(
      document,
      {
        transactionId: "touch",
        documentId: document.id,
        expectedRevision: 0,
        actor: { kind: "human", id: "test" },
        edits: [{ kind: "set_route_path", route: branch }],
      },
      { symbolResolver: resolver },
    );
    expect(result.ok, JSON.stringify(!result.ok && result.error)).toBe(true);
    if (!result.ok) return;
    const after = result.document;
    expect(after.junctions.find(({ id }) => id === "tap")!.position).toEqual({
      x: 40,
      y: 0,
    });
    expect(
      resolveRouteGeometry(
        after,
        resolver,
        after.routes.find(({ id }) => id === "branch")!,
      )?.centerline,
    ).toEqual([
      { x: 40, y: 0 },
      { x: 40, y: 100 },
    ]);
  });

  it("lets a dragged tap wire slide past a neighbouring rail tap onto another rail segment", () => {
    const { document } = railWithHiddenTapLeg();
    // Replace branch with a clean vertical tap at x=100, and add a second tap at x=150
    document.junctions = [
      {
        id: "start",
        netId: "VDD",
        position: { x: 0, y: 0 },
        role: "route-anchor",
      },
      { id: "tap1", netId: "VDD", position: { x: 100, y: 0 }, role: "branch" },
      { id: "tap2", netId: "VDD", position: { x: 150, y: 0 }, role: "branch" },
      {
        id: "end",
        netId: "VDD",
        position: { x: 300, y: 0 },
        role: "route-anchor",
      },
      {
        id: "down1",
        netId: "VDD",
        position: { x: 100, y: 100 },
        role: "branch",
      },
      {
        id: "down2",
        netId: "VDD",
        position: { x: 150, y: 100 },
        role: "branch",
      },
    ];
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
    document.routes = [
      rail("rail-1", "start", "tap1"),
      rail("rail-2", "tap1", "tap2"),
      rail("rail-3", "tap2", "end"),
      createRoutePath({
        id: "branch-1",
        netId: "VDD",
        start: { kind: "junction", junctionId: "tap1" },
        end: { kind: "junction", junctionId: "down1" },
        bends: [],
        modes: ["manual"],
      }),
      createRoutePath({
        id: "branch-2",
        netId: "VDD",
        start: { kind: "junction", junctionId: "tap2" },
        end: { kind: "junction", junctionId: "down2" },
        bends: [],
        modes: ["manual"],
      }),
    ];

    const plan = proposeWireSegmentMove(document, resolver, "branch-1", 0, {
      x: 220,
      y: 50,
    });
    const result = executeTransaction(
      document,
      {
        transactionId: "drag-past-neighbor",
        documentId: document.id,
        expectedRevision: document.revision,
        actor: { kind: "human", id: "test" },
        edits: plan.edits,
      },
      { symbolResolver: resolver },
    );
    expect(result.ok, JSON.stringify(!result.ok && result.error)).toBe(true);
    if (!result.ok) return;
    const after = result.document;
    const branch1 = after.routes.find(({ id }) => id === "branch-1")!;
    const points = resolveRouteGeometry(after, resolver, branch1)?.centerline;
    // First segment of branch-1 meets the rail at (220, 0), never running along y = 0
    expect(points?.[0]).toEqual({ x: 220, y: 0 });
    expect(points?.[1]).toEqual({ x: 220, y: 100 });
  });

  it("absorbs a hidden collinear tap leg even when another branch shares the old rail junction", () => {
    const { document, branch } = railWithHiddenTapLeg();
    document.junctions.push({
      id: "up",
      netId: "VDD",
      position: { x: 100, y: -60 },
      role: "branch",
    });
    document.routes.push(
      createRoutePath({
        id: "other-branch",
        netId: "VDD",
        start: { kind: "junction", junctionId: "tap" },
        end: { kind: "junction", junctionId: "up" },
        bends: [],
        modes: ["manual"],
      }),
    );

    const result = executeTransaction(
      document,
      {
        transactionId: "split-shared-tap",
        documentId: document.id,
        expectedRevision: document.revision,
        actor: { kind: "human", id: "test" },
        edits: [{ kind: "set_route_path", route: branch }],
      },
      { symbolResolver: resolver },
    );
    expect(result.ok, JSON.stringify(!result.ok && result.error)).toBe(true);
    if (!result.ok) return;
    const after = result.document;
    // Original tap stays at (100, 0) for other-branch, while branch now taps cleanly at (40, 0)
    expect(after.junctions.find(({ id }) => id === "tap")?.position).toEqual({
      x: 100,
      y: 0,
    });
    expect(
      resolveRouteGeometry(
        after,
        resolver,
        after.routes.find(({ id }) => id === "branch")!,
      )?.centerline,
    ).toEqual([
      { x: 40, y: 0 },
      { x: 40, y: 100 },
    ]);
  });

  it("extends an untapped power-rail end when a tap wire slides past the rail end", () => {
    const { document } = railWithHiddenTapLeg();
    // Reshape branch so it runs right to x = 260 (past end at x = 200) then drops to (260, 100)
    document.junctions.find((j) => j.id === "down")!.position = {
      x: 260,
      y: 100,
    };
    const reshaped = createRoutePath({
      id: "branch",
      netId: "VDD",
      start: { kind: "junction", junctionId: "tap" },
      end: { kind: "junction", junctionId: "down" },
      bends: [{ x: 260, y: 0 }],
      modes: ["manual", "manual"],
    });
    document.routes = document.routes.map((r) =>
      r.id === "branch" ? reshaped : r,
    );

    const result = executeTransaction(
      document,
      {
        transactionId: "extend-free-rail-end",
        documentId: document.id,
        expectedRevision: document.revision,
        actor: { kind: "human", id: "test" },
        edits: [{ kind: "set_route_path", route: reshaped }],
      },
      { symbolResolver: resolver },
    );
    expect(result.ok, JSON.stringify(!result.ok && result.error)).toBe(true);
    if (!result.ok) return;
    const after = result.document;
    expect(
      resolveRouteGeometry(
        after,
        resolver,
        after.routes.find(({ id }) => id === "branch")!,
      )?.centerline,
    ).toEqual([
      { x: 260, y: 0 },
      { x: 260, y: 100 },
    ]);
    const railMaxX = Math.max(
      ...after.routes
        .filter((r) => r.presentation === "power-rail")
        .flatMap(
          (r) => resolveRouteGeometry(after, resolver, r)?.centerline ?? [],
        )
        .map((p) => p.x),
    );
    expect(railMaxX).toBeGreaterThanOrEqual(260);
  });

  it("absorbs a 1-leg collinear tap wire onto its same-Net power rail", () => {
    const { document } = railWithHiddenTapLeg();
    const down = document.junctions.find((j) => j.id === "down");
    if (!down) throw new Error("Missing down junction");
    down.position = { x: 160, y: 0 };
    const subBranch = createRoutePath({
      id: "sub-branch",
      netId: "VDD",
      start: { kind: "junction", junctionId: "down" },
      end: { kind: "junction", junctionId: "leaf" },
      bends: [],
      modes: ["manual"],
    });
    document.junctions.push({
      id: "leaf",
      netId: "VDD",
      position: { x: 160, y: 80 },
      role: "route-anchor",
    });
    const oneLegCollinear = createRoutePath({
      id: "branch",
      netId: "VDD",
      start: { kind: "junction", junctionId: "tap" },
      end: { kind: "junction", junctionId: "down" },
      bends: [],
      modes: ["manual"],
    });
    document.routes = [
      ...document.routes.map((r) => (r.id === "branch" ? oneLegCollinear : r)),
      subBranch,
    ];

    const result = executeTransaction(
      document,
      {
        transactionId: "absorb-1-leg-collinear",
        documentId: document.id,
        expectedRevision: document.revision,
        actor: { kind: "human", id: "test" },
        edits: [{ kind: "set_route_path", route: oneLegCollinear }],
      },
      { symbolResolver: resolver },
    );
    expect(result.ok, JSON.stringify(!result.ok && result.error)).toBe(true);
    if (!result.ok) return;
    const after = result.document;
    expect(after.routes.some((r) => r.id === "branch")).toBe(false);
    const updatedSub = after.routes.find((r) => r.id === "sub-branch");
    expect(updatedSub).toBeDefined();
    if (!updatedSub) return;
    expect(
      resolveRouteGeometry(after, resolver, updatedSub)?.centerline,
    ).toEqual([
      { x: 160, y: 0 },
      { x: 160, y: 80 },
    ]);
  });
});
