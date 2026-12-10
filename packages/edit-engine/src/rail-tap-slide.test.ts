import { resolveRouteGeometry } from "@icm/derived";
import { createEmptyDocument, createRoutePath } from "@icm/model";
import { InMemorySymbolResolver, builtInSymbols } from "@icm/symbols";
import { describe, expect, it } from "vitest";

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
});
