import { resolveRouteGeometry } from "@icm/derived";
import { createEmptyDocument, createRoutePath } from "@icm/model";
import { InMemorySymbolResolver, builtInSymbols } from "@icm/symbols";
import { describe, expect, it } from "vitest";

import { planRouteSegmentDeletion } from "./route-segment-deletion.js";
import { executeTransaction } from "./transaction.js";

const resolver = new InMemorySymbolResolver(builtInSymbols);

function zWire() {
  const document = createEmptyDocument("cut", "Cut");
  document.nets.push({ id: "n", terminals: [] });
  for (const [id, x, y] of [
    ["a", 0, 0],
    ["b", 200, 100],
  ] as const)
    document.junctions.push({
      id,
      netId: "n",
      position: { x, y },
      role: "route-anchor",
    });
  document.routes.push(
    createRoutePath({
      id: "w",
      netId: "n",
      start: { kind: "junction", junctionId: "a" },
      end: { kind: "junction", junctionId: "b" },
      bends: [
        { x: 100, y: 0 },
        { x: 100, y: 100 },
      ],
      modes: ["manual", "manual", "manual"],
    }),
  );
  return document;
}

function apply(segmentIndex: number) {
  const document = zWire();
  const edits = planRouteSegmentDeletion(
    document,
    resolver,
    "w",
    segmentIndex,
    "1",
  );
  expect(edits).not.toBeNull();
  const result = executeTransaction(
    document,
    {
      transactionId: "cut",
      documentId: document.id,
      expectedRevision: 0,
      actor: { kind: "human", id: "test" },
      edits: edits!,
    },
    { symbolResolver: resolver },
  );
  expect(result.ok, JSON.stringify(!result.ok && result.error)).toBe(true);
  if (!result.ok) throw new Error("rejected");
  const after = result.document;
  return {
    lines: after.routes
      .map((route) => resolveRouteGeometry(after, resolver, route)!.centerline)
      .sort((left, right) => left[0]!.x - right[0]!.x),
    nets: new Set(after.routes.map((route) => route.netId)).size,
  };
}

describe("deleting one segment of a wire (#2891)", () => {
  it("keeps both sides of a middle segment, now on separate Nets", () => {
    const { lines, nets } = apply(1);
    expect(lines).toEqual([
      [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
      ],
      [
        { x: 100, y: 100 },
        { x: 200, y: 100 },
      ],
    ]);
    expect(nets).toBe(2);
  });

  it("keeps the rest when an end segment goes", () => {
    expect(apply(0).lines).toEqual([
      [
        { x: 100, y: 0 },
        { x: 100, y: 100 },
        { x: 200, y: 100 },
      ],
    ]);
    expect(apply(2).lines).toEqual([
      [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
      ],
    ]);
  });

  it("leaves a one-segment wire to whole-wire deletion", () => {
    const document = zWire();
    document.routes[0] = createRoutePath({
      id: "w",
      netId: "n",
      start: { kind: "junction", junctionId: "a" },
      end: { kind: "junction", junctionId: "b" },
      bends: [{ x: 200, y: 0 }],
      modes: ["manual", "manual"],
    });
    expect(
      planRouteSegmentDeletion(document, resolver, "w", 0, "1"),
    ).not.toBeNull();
    expect(
      planRouteSegmentDeletion(document, resolver, "missing", 0, "1"),
    ).toBeNull();
  });
});
