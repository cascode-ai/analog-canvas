import {
  createEmptyDocument,
  createRoutePath,
  type SchematicDocument,
} from "@icm/model";
import { builtInSymbols, InMemorySymbolResolver } from "@icm/symbols";
import {
  deriveNetConnectivityContext,
  diagnoseVisualQuality,
  endpointKey,
  resolveRouteGeometry,
} from "@icm/derived";
import { describe, expect, it } from "vitest";
import { DocumentHistory } from "./history.js";
import { planWireBatch } from "./wire-batch-planner.js";
import { createRouteClearance } from "./route-clearance.js";
import type { WireIntent } from "./wire-intent-planner.js";

const resolver = new InMemorySymbolResolver(builtInSymbols);
const free = (x: number, y: number) => ({
  kind: "free" as const,
  point: { x, y },
});
const at = (x: number, y: number) => ({
  kind: "wire-at" as const,
  point: { x, y },
});
const wire = (
  id: string,
  from: WireIntent["from"],
  to: WireIntent["to"],
  waypoints: { x: number; y: number }[] = [],
): WireIntent => ({ id, from, to, waypoints });
function commit(history: DocumentHistory, intents: WireIntent[]) {
  const before = structuredClone(history.document);
  const plan = planWireBatch(history.document, resolver, intents);
  expect(typeof plan, JSON.stringify(plan)).not.toBe("string");
  if (typeof plan === "string") throw new Error(plan);
  expect(history.document).toEqual(before);
  const result = history.transact({
    transactionId: `test-${before.revision}`,
    documentId: before.id,
    expectedRevision: before.revision,
    actor: { kind: "agent", id: "test" },
    edits: plan.edits,
  });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return before;
}
function history(
  document: SchematicDocument = createEmptyDocument("doc", "Batch wires"),
) {
  return new DocumentHistory(document, { symbolResolver: resolver });
}
describe("wire batch replay", () => {
  it("identifies an off-grid via before resolving a nearby tap", () => {
    const h = history();
    commit(h, [wire("trunk", free(250, 500), free(250, 540))]);
    expect(
      planWireBatch(
        h.document,
        resolver,
        [wire("branch", free(320, 480), at(250, 515), [{ x: 320, y: 515 }])],
        { keepClear: true },
      ),
    ).toMatch(/via\[0\].*\(320, 515\).*grid 2/u);
  });

  it.each(["single", "batch"])(
    "explains a snapped tap before a %s route rejection",
    (mode) => {
      const h = history();
      commit(h, [wire("trunk", free(18, -30), free(18, 30))]);
      const branch = wire("branch", free(0, 0), at(19, 0), [{ x: 20, y: 0 }]);
      expect(
        planWireBatch(
          h.document,
          resolver,
          mode === "single" ? branch : [branch],
        ),
      ).toMatch(
        /wire-at \(19, 0\) is off the 2-unit tap grid and resolves to \(18, 0\).*folds back/u,
      );
    },
  );

  it("merges existing conductors and taps the merged geometry atomically", () => {
    const h = history();
    commit(h, [
      wire("a", free(0, 0), free(100, 0)),
      wire("b", free(200, 0), free(300, 0)),
    ]);
    const before = commit(h, [
      wire("join", at(100, 0), at(200, 0)),
      wire("tap", at(250, 0), free(250, 100)),
    ]);
    expect(h.document.nets).toHaveLength(1);
    expect(h.document.revision).toBe(before.revision + 1);
    h.transact({
      transactionId: "undo",
      documentId: h.document.id,
      expectedRevision: h.document.revision,
      actor: { kind: "agent", id: "test" },
      edits: [{ kind: "undo" }],
    });
    expect(h.document.routes).toEqual(before.routes);
    expect(h.document.nets).toEqual(before.nets);
  });
  it("merges an existing output conductor and then splits its earlier Route", () => {
    const h = history();
    commit(h, [
      wire("output", free(850, 180), free(850, 460)),
      wire("load", free(960, 360), free(1000, 360)),
    ]);
    commit(h, [
      wire("join", at(960, 360), at(850, 360)),
      wire("tap", free(780, 300), at(850, 300)),
    ]);
    expect(h.document.nets).toHaveLength(1);
  });
  it("still refuses taps at foreign crossings, including after prior batch work", () => {
    const h = history();
    commit(h, [
      wire("horizontal", free(0, 0), free(100, 0)),
      wire("vertical", free(50, -50), free(50, 50)),
    ]);
    const before = structuredClone(h.document);
    const plan = planWireBatch(h.document, resolver, [
      wire("elsewhere", free(200, 0), free(300, 0)),
      wire("bad-tap", free(50, 100), at(50, 0)),
    ]);
    expect(plan).toMatch(/Ambiguous wire crossing/);
    expect(h.document).toEqual(before);
  });
  it("taps a wire exactly at a wire-at point on the pin grid and snaps one off it onto the wire", () => {
    const h = history();
    commit(h, [wire("rail", free(80, 40), free(80, 80))]);
    commit(h, [wire("tap", free(0, 56), at(80, 56))]);
    expect(
      h.document.junctions.map((junction) => junction.position),
    ).toContainEqual({ x: 80, y: 56 });
    // (81, 65) is a unit off the 2-unit grid each way: of (80, 64), (80, 66),
    // (82, 64) and (82, 66) the first on the rail is tapped, and said.
    const plan = planWireBatch(h.document, resolver, [
      wire("snap", free(0, 64), at(81, 65)),
    ]);
    expect(plan).toMatchObject({
      notes: [
        {
          code: "TAP_SNAPPED",
          message:
            "Wire 1: wire-at (81, 65) is off the 2-unit tap grid and resolves to (80, 64)",
        },
      ],
    });
    commit(h, [wire("snap", free(0, 64), at(81, 65))]);
    expect(
      h.document.junctions.map((junction) => junction.position),
    ).toContainEqual({ x: 80, y: 64 });
    // A point whose nearest grid points miss every wire is still refused.
    expect(
      planWireBatch(h.document, resolver, [
        wire("miss", free(0, 0), at(85, 65)),
      ]),
    ).toMatch(
      /No wire at \(85, 65\) or the nearest point of the 2-unit tap grid/,
    );
  });
  it("taps a wire a later intent of the batch draws, and refuses a tap none draws", () => {
    const h = history();
    const before = commit(h, [
      wire("tap", free(250, 100), at(250, 0)),
      wire("a", free(0, 0), free(400, 0)),
    ]);
    expect(h.document.revision).toBe(before.revision + 1);
    expect(h.document.nets).toHaveLength(1);
    expect(
      h.document.junctions.map((junction) => junction.position),
    ).toContainEqual({ x: 250, y: 0 });
    expect(
      planWireBatch(h.document, resolver, [
        wire("lost", free(250, 300), at(250, 200)),
        wire("b", free(0, 400), free(400, 400)),
      ]),
    ).toBe(
      "Wire 1 ((250, 300) → (250, 200)): No wire at (250, 200) for this target",
    );
  });
  it("refuses a 45° via step unless a routing mode is named (#1437)", () => {
    const h = history();
    const via = [
      { x: 0, y: 40 },
      { x: 40, y: 40 },
      { x: 80, y: 80 },
      { x: 200, y: 80 },
    ];
    const step = wire("step", free(0, 20), free(200, 100), via);
    expect(planWireBatch(h.document, resolver, [step])).toMatch(
      /step \(40, 40\) → \(80, 80\) is 45°.*routingMode "octilinear"/,
    );
    // A first via point 45° from the start's landing reads the same way.
    expect(
      planWireBatch(h.document, resolver, [
        wire("lead", free(0, 0), free(200, 40), [{ x: 40, y: 40 }]),
      ]),
    ).toMatch(/step \(0, 0\) → \(40, 40\) is 45°/);
    commit(h, [{ ...step, routingMode: "octilinear" }]);
    const route = h.document.routes[0]!;
    expect(
      resolveRouteGeometry(h.document, resolver, route)!.centerline,
    ).toContainEqual({ x: 80, y: 80 });
    expect(
      resolveRouteGeometry(h.document, resolver, route)!.centerline,
    ).not.toContainEqual({ x: 80, y: 40 });
  });
  it("resolves successive bias taps without referencing normalized-away endpoints", () => {
    const h = history();
    commit(h, [
      wire("b1", free(140, 480), free(170, 460), [
        { x: 120, y: 480 },
        { x: 120, y: 420 },
        { x: 170, y: 420 },
      ]),
      wire("b2", free(80, 400), at(170, 460), [{ x: 170, y: 400 }]),
      wire("b3", free(410, 480), at(170, 420), [
        { x: 370, y: 480 },
        { x: 370, y: 420 },
      ]),
      wire("b4", free(820, 480), at(370, 420), [
        { x: 780, y: 480 },
        { x: 780, y: 420 },
      ]),
    ]);
    expect(h.document.nets).toHaveLength(1);
  });
  it("taps overlapping bias routes joined through an endpoint in the same batch", () => {
    const d = createEmptyDocument("bias", "Existing bias endpoints");
    for (const [id, x, y] of [
      ["gate", 140, 480],
      ["drain", 170, 460],
      ["input", 80, 400],
    ] as const) {
      d.nets.push({ id: `${id}-net`, terminals: [] });
      d.junctions.push({
        id,
        netId: `${id}-net`,
        position: { x, y },
        role: "route-anchor",
      });
    }
    const endpoint = (junctionId: string) => ({
      kind: "endpoint" as const,
      endpoint: { kind: "junction" as const, junctionId },
    });
    const h = history(d);
    commit(h, [
      wire("b1", endpoint("gate"), endpoint("drain"), [
        { x: 120, y: 480 },
        { x: 120, y: 420 },
        { x: 170, y: 420 },
      ]),
      wire("b2", endpoint("input"), endpoint("drain"), [{ x: 170, y: 400 }]),
      wire("b3", free(410, 480), at(170, 420), [
        { x: 370, y: 480 },
        { x: 370, y: 420 },
      ]),
      wire("b4", free(820, 480), at(370, 420), [
        { x: 780, y: 480 },
        { x: 780, y: 420 },
      ]),
    ]);
    expect(h.document.nets).toHaveLength(1);
  });
  it("leaves the original untouched when a later tap is invalid or over budget", () => {
    const d = createEmptyDocument("doc", "Reject atomically");
    const before = structuredClone(d);
    const intents = [
      wire("a", free(0, 0), free(100, 0)),
      wire("bad", at(300, 0), free(300, 100)),
    ];
    expect(planWireBatch(d, resolver, intents)).toMatch(
      /^Wire 2 \(\(300, 0\) → \(300, 100\)\): /u,
    );
    expect(d).toEqual(before);
  });
});

describe("via points on a pin-to-pin connect (#1265)", () => {
  const X = 2400;
  function twoResistors() {
    const document = createEmptyDocument("doc", "Detours");
    for (const [id, x] of [
      ["instance-ra", X],
      ["instance-rb", X + 100],
    ] as const)
      document.instances.push({
        id,
        symbolId: "resistor",
        reference: id === "instance-ra" ? "R1" : "R2",
        placement: { position: { x, y: 0 }, rotation: 0, mirror: "none" },
        netlist: { parameters: { value: "1k" } },
      });
    return history(document);
  }
  const pin = (instanceId: string, pinName: string) => ({
    kind: "endpoint" as const,
    endpoint: { kind: "terminal" as const, instanceId, pinName },
  });
  const centerline = (h: DocumentHistory) =>
    h.document.routes.map((route) =>
      resolveRouteGeometry(h.document, resolver, route)!.centerline.map(
        ({ x, y }) => `${x},${y}`,
      ),
    );
  const below = [
    { x: X, y: 60 },
    { x: X + 100, y: 60 },
  ];

  it("follows the detour from either end, in one call or a batch", () => {
    for (const batch of [false, true]) {
      const forward = twoResistors();
      const intent = wire(
        "w",
        pin("instance-ra", "2"),
        pin("instance-rb", "2"),
        below,
      );
      commit(forward, [intent]);
      expect(centerline(forward)).toEqual([
        ["2400,20", "2400,60", "2500,60", "2500,20"],
      ]);
      // The same points, listed against the direction: the same detour, not
      // a straight line between the pins.
      const backward = twoResistors();
      const plan = planWireBatch(
        backward.document,
        resolver,
        batch
          ? [wire("w", pin("instance-rb", "2"), pin("instance-ra", "2"), below)]
          : wire("w", pin("instance-rb", "2"), pin("instance-ra", "2"), below),
      );
      if (typeof plan === "string") throw new Error(plan);
      expect(
        backward.transact({
          transactionId: "t",
          documentId: backward.document.id,
          expectedRevision: backward.document.revision,
          actor: { kind: "agent", id: "test" },
          edits: plan.edits,
        }).ok,
      ).toBe(true);
      expect(centerline(backward)).toEqual([
        ["2500,20", "2500,60", "2400,60", "2400,20"],
      ]);
    }
  });

  it("refuses via points no order can follow, instead of committing another path", () => {
    const h = twoResistors();
    const before = structuredClone(h.document);
    const plan = planWireBatch(
      h.document,
      resolver,
      wire("w", pin("instance-ra", "2"), pin("instance-rb", "2"), [
        { x: X + 50, y: 60 },
        { x: X, y: 60 },
        { x: X + 100, y: 60 },
      ]),
    );
    expect(plan).toMatch(/folds back on itself/);
    expect(h.document).toEqual(before);
  });
});

describe("an Agent connect keeps clear of parts and other Nets (#1257)", () => {
  const resistor = (
    id: string,
    x: number,
    y: number,
    rotation: 0 | 90 | 180 | 270 = 0,
  ) => ({
    id,
    symbolId: "resistor",
    reference: id,
    placement: { position: { x, y }, rotation, mirror: "none" as const },
    netlist: { parameters: { value: "1k" } },
  });
  const pin = (instanceId: string, pinName: string) => ({
    kind: "endpoint" as const,
    endpoint: { kind: "terminal" as const, instanceId, pinName },
  });
  const ends = [pin("R1", "2").endpoint, pin("R2", "1").endpoint];
  function parts(obstacle?: { x: number; y: number; rotation: 0 | 90 }) {
    const document = createEmptyDocument("doc", "Clearance");
    document.instances.push(resistor("R1", 0, 0), resistor("R2", 200, 100));
    if (obstacle)
      document.instances.push(
        resistor("R3", obstacle.x, obstacle.y, obstacle.rotation),
      );
    return history(document);
  }
  const committedPath = (
    h: DocumentHistory,
    options: { keepClear?: boolean },
    waypoints?: { x: number; y: number }[],
  ) => {
    const plan = planWireBatch(
      h.document,
      resolver,
      wire("w", pin("R1", "2"), pin("R2", "1"), waypoints),
      options,
    );
    if (typeof plan === "string") return plan;
    const result = h.transact({
      transactionId: "t",
      documentId: h.document.id,
      expectedRevision: h.document.revision,
      actor: { kind: "agent", id: "test" },
      edits: plan.edits,
    });
    if (!result.ok) throw new Error(JSON.stringify(result));
    return resolveRouteGeometry(h.document, resolver, h.document.routes[0]!)!
      .centerline;
  };
  /** What the committed wire would read as touching, its own Net aside. */
  const conflict = (
    h: DocumentHistory,
    points: readonly { x: number; y: number }[],
  ) => {
    const context = deriveNetConnectivityContext(h.document, resolver);
    const own = h.document.routes.map(
      (route) =>
        context.logicalNetResolution.byBaseNetId.get(route.netId)?.id ??
        route.netId,
    );
    return createRouteClearance(h.document, resolver, context, {
      logicalIds: new Set(own),
      endpointKeys: new Set(ends.map(endpointKey)),
    }).conflict(points, ends);
  };

  it("never refuses its own detour as a 45° step (#1437)", () => {
    // Blocked both ways, the detour's last corner sits 45° from R2.1's
    // landing; the planner draws that step as a corner, as it chose to.
    const document = createEmptyDocument("doc", "Detour");
    document.instances.push(
      resistor("R1", 20, 90, 270),
      resistor("R2", 80, 40, 180),
      resistor("R3", 20, 60, 90),
      resistor("R4", 60, 90),
    );
    const cleared = committedPath(history(document), { keepClear: true });
    expect(typeof cleared, String(cleared)).not.toBe("string");
  });

  it("detours around a part its own path would cross, and refuses via points through it", () => {
    // Where the planner's own path runs, a part is then put in its way.
    const free = committedPath(parts(), {});
    if (typeof free === "string") throw new Error(free);
    const legs = free.slice(1).map((to, index) => [free[index]!, to] as const);
    const [a, b] = legs.sort(
      ([p, q], [r, s]) =>
        Math.abs(s.x - r.x) +
        Math.abs(s.y - r.y) -
        (Math.abs(q.x - p.x) + Math.abs(q.y - p.y)),
    )[0]!;
    const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    // Across the leg, so the wire would pass through its body.
    const obstacle = {
      ...middle,
      rotation: a.y === b.y ? (0 as const) : (90 as const),
    };

    const crossing = parts(obstacle);
    const before = committedPath(crossing, {});
    if (typeof before === "string") throw new Error(before);
    expect(conflict(crossing, before)).toMatch(/passes through R3/);

    const h = parts(obstacle);
    const cleared = committedPath(h, { keepClear: true });
    if (typeof cleared === "string") throw new Error(cleared);
    expect(conflict(h, cleared)).toBeNull();
    expect(cleared).not.toEqual(before);

    // A path the caller chose through the part is refused, not committed.
    const chosen = parts(obstacle);
    const refused = committedPath(
      chosen,
      { keepClear: true },
      before.slice(1, -1),
    );
    expect(refused).toMatch(/passes through R3/);
    expect(chosen.document.routes).toEqual([]);

    // The refusal names the leg that meets it and the clear path to send
    // instead (#1527); sent back as via points, that path is committed.
    const leg = before
      .slice(1)
      .map((to, index) => [before[index]!, to] as const)
      .find(([p, q]) => conflict(crossing, [p, q]))!;
    expect(refused).toContain(
      `passes through R3 between (${leg[0].x}, ${leg[0].y}) and (${leg[1].x}, ${leg[1].y}), so it would read as connected there. The editor finds a clear path: send via [`,
    );
    expect(refused).toContain("or omit via to let it route");
    const via = JSON.parse(
      String(refused).match(/send via (\[.*?\]) /)![1]!,
    ) as { x: number; y: number }[];
    expect(via).toEqual(cleared.slice(1, -1));
    const resent = parts(obstacle);
    expect(committedPath(resent, { keepClear: true }, via)).toEqual(cleared);
  });

  it("says to leave via out when the editor's straight path is clear (#1527)", () => {
    // R1.2 at (0,20) looks straight down at R2.1 at (0,80); the via points
    // take the wire out along x=100, over R3's pins.
    const document = createEmptyDocument("doc", "Straight");
    document.instances.push(
      resistor("R1", 0, 0),
      resistor("R2", 0, 100),
      resistor("R3", 100, 50),
    );
    const h = history(document);
    const refused = committedPath(h, { keepClear: true }, [
      { x: 100, y: 20 },
      { x: 100, y: 80 },
    ]);
    expect(refused).toBe(
      "the requested path passes over pin R3.1, which is on no Net, at (100, 30) between (100, 20) and (100, 80), so it would read as connected there. Omit via to let the editor route it clear",
    );
    expect(committedPath(h, { keepClear: true })).toEqual([
      { x: 0, y: 20 },
      { x: 0, y: 80 },
    ]);
  });

  it("says when leaving the route to the editor fails too (#1527)", () => {
    // Another Net's wire already runs over R2.1: no path helps.
    const h = parts();
    commit(h, [wire("foreign", free(180, 80), free(220, 80))]);
    const refused = committedPath(h, { keepClear: true }, [{ x: 0, y: 80 }]);
    expect(refused).toMatch(
      /^the requested path R2\.1 sits on Route \S+ of a different Net \(.+\), so it would read as connected there\. Leaving the route to the editor fails too: R2\.1 sits on Route \S+ of a different Net \(.+\); move that wire off the pin first$/,
    );
    expect(committedPath(h, { keepClear: true })).toMatch(
      /^R2\.1 sits on Route .+; move that wire off the pin first$/,
    );
  });

  it("keeps clear of an adder's sign marks, as visual diagnostics see them (#1324)", () => {
    // R1.2 points right at (40,90) and R2.1 down at (80,60). The planner's
    // L runs right along y=90 and up x=80: past the adder S1's circle, but
    // through the plus its subtracting B puts over input A, centred at
    // (78.5, 89.5).
    const drawn = (signB: "+" | "-") => {
      const document = createEmptyDocument("doc", "Signed adder");
      document.instances.push(
        resistor("R1", 20, 90, 270),
        resistor("R2", 80, 40, 180),
        {
          id: "S1",
          symbolId: "adder",
          reference: "S1",
          placement: {
            position: { x: 100, y: 100 },
            rotation: 0,
            mirror: "none",
          },
          netlist: {
            binding: { kind: "unresolved-subcircuit", name: "adder" },
            parameters: { signA: "+", signB },
          },
        },
      );
      return history(document);
    };
    const throughS1 = (h: DocumentHistory) =>
      diagnoseVisualQuality(h.document, resolver).filter(
        (item) =>
          item.code === "VISUAL_WIRE_THROUGH_SYMBOL" &&
          item.objectIds.includes("S1"),
      );
    // An adder whose inputs both add draws no marks: the L passes it.
    const adding = drawn("+");
    const direct = committedPath(adding, { keepClear: true });
    if (typeof direct === "string") throw new Error(direct);
    expect(direct).toEqual([
      { x: 40, y: 90 },
      { x: 80, y: 90 },
      { x: 80, y: 60 },
    ]);
    expect(throughS1(adding)).toEqual([]);

    // Once B subtracts, the same L runs through the plus: refused, and the
    // wire goes round by the other corner.
    expect(conflict(drawn("-"), direct)).toBe(
      "passes through S1 between (40, 90) and (80, 90)",
    );
    const h = drawn("-");
    const cleared = committedPath(h, { keepClear: true });
    expect(cleared).toEqual([
      { x: 40, y: 90 },
      { x: 40, y: 60 },
      { x: 80, y: 60 },
    ]);
    if (typeof cleared === "string") throw new Error(cleared);
    expect(conflict(h, cleared)).toBeNull();
    expect(throughS1(h)).toEqual([]);

    // Drawn anyway, the L is what visual diagnostics report: one view.
    const forced = drawn("-");
    const along = committedPath(forced, {}, direct.slice(1, -1));
    expect(along).toEqual(direct);
    expect(throughS1(forced)).not.toEqual([]);
  });

  it("keeps a wire to a Net, a tap on a wire or an open end clear too", () => {
    // R1.1 points right at (20,0). R3 lies across y=0 at x 80..120, and the
    // trunk from R2.2 runs down x=200 through (200,0). Every target below is
    // straight ahead through R3; the wire to a Net was drawn so, through four
    // transistors of an OTA.
    const drawn = (target: WireIntent["to"], single: boolean) => {
      const document = createEmptyDocument("doc", "Clearance to a tap");
      document.instances.push(
        resistor("R1", 0, 0, 90),
        resistor("R3", 100, 0, 90),
        resistor("R2", 200, -80),
      );
      const h = history(document);
      commit(h, [wire("trunk", pin("R2", "2"), free(200, 60))]);
      const trunkNet = h.document.nets[0]!.id;
      const intent = wire(
        "w",
        pin("R1", "1"),
        target.kind === "net" ? { kind: "net", net: trunkNet } : target,
      );
      const plan = planWireBatch(
        h.document,
        resolver,
        single ? intent : [intent],
        { keepClear: true },
      );
      if (typeof plan === "string") throw new Error(plan);
      const result = h.transact({
        transactionId: "t",
        documentId: h.document.id,
        expectedRevision: h.document.revision,
        actor: { kind: "agent", id: "test" },
        edits: plan.edits,
      });
      if (!result.ok) throw new Error(JSON.stringify(result));
      const route = h.document.routes.find(
        (item) =>
          item.start.kind === "terminal" && item.start.instanceId === "R1",
      )!;
      const points = resolveRouteGeometry(
        h.document,
        resolver,
        route,
      )!.centerline;
      const context = deriveNetConnectivityContext(h.document, resolver);
      const problem = createRouteClearance(h.document, resolver, context, {
        logicalIds: new Set(
          h.document.routes.map(
            (item) =>
              context.logicalNetResolution.byBaseNetId.get(item.netId)?.id ??
              item.netId,
          ),
        ),
        endpointKeys: new Set([endpointKey(route.start)]),
      }).conflict(points, [route.start, undefined]);
      return { points, problem };
    };
    for (const [target, single] of [
      [{ kind: "net", net: "" }, true],
      [at(200, 0), false],
      [free(160, 0), false],
    ] as const) {
      const { points, problem } = drawn(target, single);
      expect(problem, `${target.kind}: ${JSON.stringify(points)}`).toBeNull();
      expect(points.length).toBeGreaterThan(2);
    }
  });
});

describe("a batch connect from a pin an earlier connect reached (#1304)", () => {
  const part = (id: string, x: number, y: number, rotation: 0 | 90 = 0) => ({
    id,
    symbolId: "resistor",
    reference: id,
    placement: { position: { x, y }, rotation, mirror: "none" as const },
    netlist: { parameters: { value: "1k" } },
  });
  const pin = (instanceId: string, pinName: string) => ({
    kind: "endpoint" as const,
    endpoint: { kind: "terminal" as const, instanceId, pinName },
  });

  it("taps a wire onto a pin, then wires on from that pin, in one batch", () => {
    // R1.2 (0,20) to R2.1 (0,80) is a vertical trunk; R3.1 is at (100,50)
    // and R4.2 at (180,50).
    const document = createEmptyDocument("doc", "Tap then chain");
    document.instances.push(
      part("R1", 0, 0),
      part("R2", 0, 100),
      part("R3", 100, 70),
      part("R4", 200, 50, 90),
    );
    const h = history(document);
    const send = (intents: WireIntent[]) => {
      const plan = planWireBatch(h.document, resolver, intents, {
        keepClear: true,
      });
      if (typeof plan === "string") throw new Error(plan);
      const result = h.transact({
        transactionId: `t-${h.document.revision}`,
        documentId: h.document.id,
        expectedRevision: h.document.revision,
        actor: { kind: "agent", id: "test" },
        edits: plan.edits,
      });
      if (!result.ok) throw new Error(JSON.stringify(result));
    };
    send([wire("trunk", pin("R1", "2"), pin("R2", "1"))]);
    send([
      wire("tap", at(0, 50), pin("R3", "1")),
      wire("chain", pin("R3", "1"), pin("R4", "2")),
    ]);
    const nets = h.document.nets.filter((net) => net.terminals.length);
    expect(nets).toHaveLength(1);
    expect(
      nets[0]!.terminals.map((t) => `${t.instanceId}.${t.pinName}`).sort(),
    ).toEqual(["R1.2", "R2.1", "R3.1", "R4.2"]);
  });
});

describe("an Agent wire from a MOS body on its Cell's default", () => {
  const body = (keepClear: boolean) => {
    const document = createEmptyDocument("body", "Body wire");
    document.instances.push(
      {
        id: "M1",
        symbolId: "nmos",
        symbolVariantId: "textbook-3terminal",
        placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
        mosBulkBinding: { origin: "cell-default", netId: "net-vss" },
      },
      {
        id: "GND1",
        symbolId: "ground",
        placement: {
          position: { x: 200, y: 100 },
          rotation: 0,
          mirror: "none",
        },
      },
    );
    document.nets.push({
      id: "net-vss",
      terminals: [
        { instanceId: "M1", pinName: "B" },
        { instanceId: "GND1", pinName: "0" },
      ],
    });
    document.connectivityEvidence.push({
      id: "claim-ground",
      kind: "name-claim",
      netId: "net-vss",
      name: "0",
      scope: "global",
      powerDomain: "ground",
      owner: { kind: "power-marker", objectId: "GND1" },
    });
    document.mosBulkDefaults = { nmosNetId: "net-vss" };
    const h = history(document);
    const terminal = (pinName: string) => ({
      kind: "endpoint" as const,
      endpoint: { kind: "terminal" as const, instanceId: "M1", pinName },
    });
    // The body tied to the source, as a source follower is drawn.
    const plan = planWireBatch(
      h.document,
      resolver,
      [wire("body", terminal("B"), terminal("S"))],
      { keepClear },
    );
    if (typeof plan === "string") throw new Error(plan);
    const result = h.transact({
      transactionId: "body",
      documentId: h.document.id,
      expectedRevision: h.document.revision,
      actor: { kind: "agent", id: "test" },
      edits: plan.edits,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    return h.document;
  };

  it.each([true, false])(
    "takes the body off the default rather than joining the default's Net (keepClear %s)",
    (keepClear) => {
      const document = body(keepClear);
      const netOf = (instanceId: string, pinName: string) =>
        document.nets.find((net) =>
          net.terminals.some(
            (t) => t.instanceId === instanceId && t.pinName === pinName,
          ),
        )?.id;
      // Joined through the default, the source was on ground.
      expect(netOf("M1", "B")).toBe(netOf("M1", "S"));
      expect(netOf("M1", "S")).not.toBe(netOf("GND1", "0"));
      expect(
        document.instances.find((i) => i.id === "M1")?.mosBulkBinding,
      ).toBeUndefined();
      // Drawn as the GUI's Draw bulk connection draws it.
      expect(document.routes.map((route) => route.presentation)).toEqual([
        "bulk-dashed",
      ]);
    },
  );

  it("still joins the pin it was asked to when the other end's wire runs along the last leg", () => {
    // R1's Net has a wire standing at x = 100 where the wire to R2 comes
    // up into R2's lower pin. Ending on that wire would leave R2 unjoined.
    const document = createEmptyDocument("other-net", "Other end's wire");
    for (const [id, y] of [
      ["R1", 80],
      ["R2", 0],
    ] as const)
      document.instances.push({
        id,
        symbolId: "resistor",
        placement: {
          position: { x: id === "R1" ? 0 : 100, y },
          rotation: 0,
          mirror: "none",
        },
      });
    document.nets.push({
      id: "a",
      terminals: [{ instanceId: "R1", pinName: "1" }],
    });
    document.junctions.push(
      { id: "a-top", netId: "a", position: { x: 100, y: 30 } },
      { id: "a-bottom", netId: "a", position: { x: 100, y: 90 } },
    );
    document.routes.push(
      createRoutePath({
        id: "a-wire",
        netId: "a",
        start: { kind: "junction", junctionId: "a-top" },
        end: { kind: "junction", junctionId: "a-bottom" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const h = history(document);
    const terminal = (instanceId: string, pinName: string) => ({
      kind: "endpoint" as const,
      endpoint: { kind: "terminal" as const, instanceId, pinName },
    });
    const plan = planWireBatch(
      h.document,
      resolver,
      [
        wire("join", terminal("R1", "1"), terminal("R2", "2"), [
          { x: 100, y: 60 },
        ]),
      ],
      { keepClear: true },
    );
    if (typeof plan === "string") throw new Error(plan);
    const result = h.transact({
      transactionId: "join",
      documentId: h.document.id,
      expectedRevision: h.document.revision,
      actor: { kind: "agent", id: "test" },
      edits: plan.edits,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const netOf = (instanceId: string, pinName: string) =>
      h.document.nets.find((net) =>
        net.terminals.some(
          (t) => t.instanceId === instanceId && t.pinName === pinName,
        ),
      )?.id;
    expect(netOf("R2", "2")).toBeDefined();
    expect(netOf("R2", "2")).toBe(netOf("R1", "1"));
  });

  it("taps the source's output wire instead of running along it (#1337)", () => {
    // A source follower whose output leaves the source to the right: the
    // body wire came down beside the device and ran back along the output
    // wire into the source pin, two wires drawn over each other.
    const document = createEmptyDocument("follower", "Source follower");
    document.instances.push({
      id: "M1",
      symbolId: "nmos",
      symbolVariantId: "textbook-3terminal",
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    });
    const h = history(document);
    const terminal = (pinName: string) => ({
      kind: "endpoint" as const,
      endpoint: { kind: "terminal" as const, instanceId: "M1", pinName },
    });
    commit(h, [wire("out", terminal("S"), free(80, 20))]);
    const plan = planWireBatch(
      h.document,
      resolver,
      [wire("body", terminal("B"), terminal("S"))],
      { keepClear: true },
    );
    if (typeof plan === "string") throw new Error(plan);
    const result = h.transact({
      transactionId: "body",
      documentId: h.document.id,
      expectedRevision: h.document.revision,
      actor: { kind: "agent", id: "test" },
      edits: plan.edits,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const lines = h.document.routes.flatMap((route) => {
      const points =
        resolveRouteGeometry(h.document, resolver, route)?.centerline ?? [];
      return points.slice(1).map((to, index) => ({
        route: route.id,
        from: points[index]!,
        to,
      }));
    });
    // No two segments lie along each other.
    for (const [index, a] of lines.entries())
      for (const b of lines.slice(index + 1)) {
        const horizontal = a.from.y === a.to.y && b.from.y === b.to.y;
        const vertical = a.from.x === a.to.x && b.from.x === b.to.x;
        if (horizontal && a.from.y === b.from.y)
          expect(
            Math.min(Math.max(a.from.x, a.to.x), Math.max(b.from.x, b.to.x)) -
              Math.max(Math.min(a.from.x, a.to.x), Math.min(b.from.x, b.to.x)),
          ).toBeLessThanOrEqual(0);
        if (vertical && a.from.x === b.from.x)
          expect(
            Math.min(Math.max(a.from.y, a.to.y), Math.max(b.from.y, b.to.y)) -
              Math.max(Math.min(a.from.y, a.to.y), Math.min(b.from.y, b.to.y)),
          ).toBeLessThanOrEqual(0);
      }
    const netOf = (pinName: string) =>
      h.document.nets.find((net) =>
        net.terminals.some(
          (t) => t.instanceId === "M1" && t.pinName === pinName,
        ),
      )?.id;
    expect(netOf("B")).toBe(netOf("S"));
  });
});

describe("a second branch that leaves along its own wire (#1589)", () => {
  it("joins the Junction the first branch left from instead of splitting at it", () => {
    // A gate tie: an input wire into M2's gate, then branches up to M1's
    // gate and down to M3's, both leaving the input wire at x = 160.
    const document = createEmptyDocument("tie", "Gate tie");
    for (const [id, symbolId, y] of [
      ["M1", "pmos", 100],
      ["M2", "pmos", 200],
      ["M3", "nmos", 300],
    ] as const)
      document.instances.push({
        id,
        symbolId,
        placement: { position: { x: 200, y }, rotation: 0, mirror: "none" },
      });
    const h = history(document);
    const gate = (instanceId: string) => ({
      kind: "endpoint" as const,
      endpoint: { kind: "terminal" as const, instanceId, pinName: "G" },
    });
    const draw = (intent: WireIntent) => {
      const plan = planWireBatch(h.document, resolver, intent, {
        keepClear: true,
      });
      if (typeof plan === "string") throw new Error(plan);
      const result = h.transact({
        transactionId: intent.id,
        documentId: h.document.id,
        expectedRevision: h.document.revision,
        actor: { kind: "agent", id: "test" },
        edits: plan.edits,
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    };
    draw(wire("in", free(120, 200), gate("M2")));
    draw(
      wire("up", gate("M2"), gate("M1"), [
        { x: 160, y: 200 },
        { x: 160, y: 100 },
      ]),
    );
    draw(
      wire("down", gate("M2"), gate("M3"), [
        { x: 160, y: 200 },
        { x: 160, y: 300 },
      ]),
    );
    // One branch Junction where both branches leave, and every gate on
    // one Net.
    expect(
      h.document.junctions
        .filter((junction) => junction.role === "branch")
        .map((junction) => junction.position),
    ).toEqual([{ x: 160, y: 200 }]);
    const netOf = (instanceId: string) =>
      h.document.nets.find((net) =>
        net.terminals.some(
          (t) => t.instanceId === instanceId && t.pinName === "G",
        ),
      )?.id;
    expect(netOf("M1")).toBeDefined();
    expect(netOf("M2")).toBe(netOf("M1"));
    expect(netOf("M3")).toBe(netOf("M1"));
  });
});

describe("an Agent body wire along the via points it is given (#1514)", () => {
  // A three-terminal NMOS at the origin: its hidden body pin lands at the
  // origin, inside the channel, and leaves east; its source lands at
  // (10,20). A bias Net VB runs along y = 80.
  const drawn = (target: WireIntent["to"], via: { x: number; y: number }[]) => {
    const document = createEmptyDocument("bias", "Body bias");
    document.instances.push({
      id: "M1",
      symbolId: "nmos",
      symbolVariantId: "textbook-3terminal",
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    });
    const h = history(document);
    commit(h, [wire("vb", free(-60, 80), free(200, 80))]);
    const vb = h.document.nets[0]!.id;
    const body = {
      kind: "endpoint" as const,
      endpoint: { kind: "terminal" as const, instanceId: "M1", pinName: "B" },
    };
    const plan = planWireBatch(
      h.document,
      resolver,
      wire(
        "body",
        body,
        target.kind === "net" ? { ...target, net: vb } : target,
        via,
      ),
      { keepClear: true },
    );
    if (typeof plan === "string") throw new Error(plan);
    const result = h.transact({
      transactionId: "body",
      documentId: h.document.id,
      expectedRevision: h.document.revision,
      actor: { kind: "agent", id: "test" },
      edits: plan.edits,
    });
    if (!result.ok) throw new Error(JSON.stringify(result));
    const route = h.document.routes.find(
      (item) => item.start.kind === "terminal" && item.start.pinName === "B",
    )!;
    const netOf = (pinName: string) =>
      h.document.nets.find((net) =>
        net.terminals.some(
          (t) => t.instanceId === "M1" && t.pinName === pinName,
        ),
      )?.id;
    return {
      presentation: route.presentation,
      points: resolveRouteGeometry(h.document, resolver, route)!.centerline,
      body: netOf("B"),
      source: netOf("S"),
      vb: h.document.routes.find((item) => item !== route)!.netId,
    };
  };

  it("ties the body to its source by the stub and corner asked for", () => {
    // Refused before as passing through M1: read from the contact inside
    // the channel, every body wire did.
    const tied = drawn(
      {
        kind: "endpoint",
        endpoint: { kind: "terminal", instanceId: "M1", pinName: "S" },
      },
      [
        { x: 20, y: 0 },
        { x: 20, y: 20 },
      ],
    );
    expect(tied.presentation).toBe("bulk-dashed");
    expect(tied.points).toEqual([
      { x: -4, y: 0 },
      { x: 20, y: 0 },
      { x: 20, y: 20 },
      { x: 10, y: 20 },
    ]);
    expect(tied.body).toBe(tied.source);
  });

  it("reaches a Net at its nearest point from the last via point", () => {
    // Looked for nearest the body, the Net was met at (0,80), behind the
    // stub, and the wire was refused as doubling back.
    for (const target of [{ kind: "net", net: "" } as const, at(20, 80)]) {
      const biased = drawn(target, [{ x: 20, y: 0 }]);
      expect(biased.presentation).toBe("bulk-dashed");
      expect(biased.points).toEqual([
        { x: -4, y: 0 },
        { x: 20, y: 0 },
        { x: 20, y: 80 },
      ]);
      expect(biased.body).toBe(biased.vb);
    }
  });
});

describe("an Agent connect to an open point on another part's pin", () => {
  it("names the pin to connect to instead", () => {
    const document = createEmptyDocument("doc", "Point on a pin");
    document.instances.push(
      {
        id: "R1",
        symbolId: "resistor",
        reference: "R1",
        placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
        netlist: { parameters: { value: "1k" } },
      },
      {
        id: "G1",
        symbolId: "ground",
        placement: { position: { x: 0, y: 100 }, rotation: 0, mirror: "none" },
      },
    );
    document.nets.push({
      id: "net-gnd",
      terminals: [{ instanceId: "G1", pinName: "0" }],
    });
    document.connectivityEvidence.push({
      id: "claim-ground",
      kind: "name-claim",
      netId: "net-gnd",
      name: "0",
      scope: "global",
      powerDomain: "ground",
      owner: { kind: "power-marker", objectId: "G1" },
    });
    // (0, 90) is the ground's pin: the wire would end on it unjoined.
    const plan = planWireBatch(
      document,
      resolver,
      [
        wire(
          "w",
          {
            kind: "endpoint",
            endpoint: { kind: "terminal", instanceId: "R1", pinName: "2" },
          },
          free(0, 90),
        ),
      ],
      { keepClear: true },
    );
    expect(plan).toBe(
      'Wire 1 (R1.2 → (0, 90)): (0, 90) is pin 0 of the ground G1, on Net 0: to join it, connect to the pin itself, {kind:"pin",instance:{kind:"instance",id:"G1"},pin:"0"}',
    );
  });
});

describe("a batch of Agent connects keeps clear of the wires before it", () => {
  it("routes each wire clear of the earlier wires of the same batch", () => {
    // Two blocks wired pin to pin in one call: the batch's planning draft
    // changed in place under a cached view, so each wire was kept clear of
    // committed wiring only, and two Nets ran along one line with no dot.
    const document = createEmptyDocument("parallel", "Parallel blocks");
    for (const [id, x] of [
      ["A", 0],
      ["B", 260],
    ] as const)
      document.instances.push({
        id,
        symbolId: "comparator",
        reference: id,
        netlist: { parameters: {} },
        placement: { position: { x, y: 0 }, rotation: 0, mirror: "none" },
      });
    const h = history(document);
    const terminal = (instanceId: string, pinName: string) => ({
      kind: "endpoint" as const,
      endpoint: { kind: "terminal" as const, instanceId, pinName },
    });
    const plan = planWireBatch(
      h.document,
      resolver,
      ["IN-", "IN+", "OUT"].map((pin) =>
        wire(pin, terminal("A", pin), terminal("B", pin)),
      ),
      { keepClear: true },
    );
    if (typeof plan === "string") throw new Error(plan);
    const result = h.transact({
      transactionId: "parallel",
      documentId: h.document.id,
      expectedRevision: h.document.revision,
      actor: { kind: "agent", id: "test" },
      edits: plan.edits,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const lines = h.document.routes.map((route) => ({
      netId: route.netId,
      points: resolveRouteGeometry(h.document, resolver, route)!.centerline,
    }));
    expect(lines).toHaveLength(3);
    const onLine = (
      point: { x: number; y: number },
      a: { x: number; y: number },
      b: { x: number; y: number },
    ) =>
      (a.x === b.x &&
        point.x === a.x &&
        point.y >= Math.min(a.y, b.y) &&
        point.y <= Math.max(a.y, b.y)) ||
      (a.y === b.y &&
        point.y === a.y &&
        point.x >= Math.min(a.x, b.x) &&
        point.x <= Math.max(a.x, b.x));
    for (const line of lines)
      for (const other of lines)
        if (line.netId !== other.netId)
          expect(
            line.points.some((point) =>
              other.points
                .slice(1)
                .some((to, index) => onLine(point, other.points[index]!, to)),
            ),
            `${line.netId} meets ${other.netId}`,
          ).toBe(false);
  });

  /** R1 and R2 lying on y = 0, R3.2 (100, -100) above and R4.1 (100, 100)
   * below. R1.1 to R2.2 runs along y = 0 past x = 100; R3.2 joins R1.1 by
   * the via given; R3.2 to R4.1 then runs straight down across that first
   * wire of its Net, a crossing the commit leaves with no dot. */
  function across(r1: number, r2: number) {
    const document = createEmptyDocument("across", "Own crossing");
    for (const [id, x, y, rotation] of [
      ["R1", r1, 0, 90],
      ["R2", r2, 0, 90],
      ["R3", 100, -120, 0],
      ["R4", 100, 120, 0],
    ] as const)
      document.instances.push({
        id,
        symbolId: "resistor",
        reference: id,
        placement: { position: { x, y }, rotation, mirror: "none" },
      });
    const terminal = (instanceId: string, pinName: string) => ({
      kind: "endpoint" as const,
      endpoint: { kind: "terminal" as const, instanceId, pinName },
    });
    const plan = planWireBatch(
      document,
      resolver,
      [
        wire("a", terminal("R1", "1"), terminal("R2", "2")),
        wire("b", terminal("R1", "1"), terminal("R3", "2"), [
          { x: r1 + 20, y: -100 },
        ]),
        wire("c", terminal("R3", "2"), terminal("R4", "1")),
      ],
      { keepClear: true },
    );
    return { document, plan };
  }

  it("goes round an earlier wire of its own Net it would cross", () => {
    const { document, plan } = across(60, 140);
    if (typeof plan === "string") throw new Error(plan);
    const h = history(document);
    const result = h.transact({
      transactionId: "across",
      documentId: document.id,
      expectedRevision: document.revision,
      actor: { kind: "agent", id: "test" },
      edits: plan.edits,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(
      h.document.nets.map((net) =>
        net.terminals.map((pin) => `${pin.instanceId}.${pin.pinName}`).sort(),
      ),
    ).toEqual([["R1.1", "R2.2", "R3.2", "R4.1"]]);
    expect(
      h.document.routes.map(
        (route) =>
          resolveRouteGeometry(h.document, resolver, route)!.centerline,
      ),
    ).toContainEqual([
      { x: 100, y: -100 },
      { x: 170, y: -100 },
      { x: 170, y: 100 },
      { x: 100, y: 100 },
    ]);
    expect(plan.notes?.map((note) => note.message)).toContain(
      "Wire 3: the direct path crosses a wire of its own Net at (100, 0), where nothing would put a dot, so it goes round through (170, -100), (170, 100)",
    );
  });

  it("refuses, naming the pins, a wire that cannot keep off its own Net's wire", () => {
    // R1.1 to R2.2 now runs from x = -20 to x = 220, wider than any detour.
    expect(across(-40, 240).plan).toMatch(
      /^Wire 3 \(R3\.2 → R4\.1\): no clear path from R3\.2 to R4\.1: the direct one meets its own Net's wire at \(100, /u,
    );
  });
});
