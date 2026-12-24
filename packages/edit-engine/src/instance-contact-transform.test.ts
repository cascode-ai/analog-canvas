import {
  createEmptyDocument,
  createRoutePath,
  type SchematicDocument,
} from "@icm/model";
import { builtInSymbols, InMemorySymbolResolver } from "@icm/symbols";
import {
  deriveDocumentContactEvidence,
  contactRequiresJunctionDot,
  resolveDocumentRoutingGeometry,
  resolveEndpointConnection,
  endpointKey,
  pointOnSegment,
} from "@icm/derived";
import { describe, expect, it } from "vitest";
import { planInstanceContactTransform } from "./instance-contact-transform.js";
import {
  gateRoutingOperationPlan,
  type RoutingOperationPlan,
} from "./routing-operation-plan.js";
import { planRoutingTransform } from "./routing-transform-planner.js";
import { executeTransaction } from "./transaction.js";
import {
  proposePlacementContact,
  placementWireSources,
} from "./instance-contact-planner.js";

const resolver = new InMemorySymbolResolver(builtInSymbols);
function fixture(): SchematicDocument {
  const d = createEmptyDocument("contact-transform", "Contact transform");
  for (const [id, x, y] of [
    ["L", 0, 20],
    ["R", 200, 20],
    ["X", 100, 120],
  ] as const) {
    d.instances.push({
      id,
      symbolId: "resistor",
      reference: id,
      netlist: { parameters: {} },
      placement: { position: { x, y }, rotation: 0, mirror: "none" },
    });
  }
  for (const pinName of ["1", "2"]) {
    const netId = "net-" + pinName;
    d.nets.push({
      id: netId,
      terminals: [
        { instanceId: "L", pinName },
        { instanceId: "R", pinName },
      ],
    });
    d.routes.push(
      createRoutePath({
        id: "wire-" + pinName,
        netId,
        start: { kind: "terminal", instanceId: "L", pinName },
        end: { kind: "terminal", instanceId: "R", pinName },
        bends: [],
        modes: ["manual"],
      }),
    );
  }
  return d;
}
function move(
  d: SchematicDocument,
  delta: { x: number; y: number },
  connect = true,
  junctionIds: string[] = [],
) {
  const plan = planInstanceContactTransform(
    d,
    resolver,
    { instanceIds: ["X"], routeIds: [], junctionIds },
    delta,
    connect,
  );
  const result = gateRoutingOperationPlan(d, plan, {
    symbolResolver: resolver,
  });
  if (!result.ok) throw new Error(result.message);
  const commit = executeTransaction(
    d,
    {
      transactionId: "commit",
      documentId: d.id,
      expectedRevision: d.revision,
      actor: { kind: "human", id: "test" },
      edits: [...plan.edits],
    },
    { symbolResolver: resolver },
  );
  if (!commit.ok) throw new Error(commit.error.message);
  expect(commit.document).toEqual(result.evaluated.finalDocument);
  return commit.document;
}
describe("final-position contact transform", () => {
  it("uses the shared visibility contract for explicitly shown MOS bulk pins", () => {
    const d = createEmptyDocument("bulk-contact", "Bulk contact");
    const instance = {
      id: "M",
      symbolId: "nmos",
      symbolVariantId: "textbook-3terminal",
      placement: {
        position: { x: 100, y: 100 },
        rotation: 0 as const,
        mirror: "none" as const,
      },
    };
    d.instances.push(instance);
    const body = (document: SchematicDocument) =>
      placementWireSources(document, resolver, instance).find(
        (s) => s.endpoint.kind === "terminal" && s.endpoint.pinName === "B",
      );
    expect(body(d)).toBeUndefined();
    d.nets.push({ id: "body", terminals: [{ instanceId: "M", pinName: "B" }] });
    expect(body(d)?.routePresentation).toBe("bulk-dashed");
  });
  it("connects every contacted pin across different wires, just like placement", () => {
    const d = fixture();
    const moved = move(d, { x: 0, y: -100 });
    for (const pinName of ["1", "2"]) {
      expect(
        moved.nets.find((n) => n.id === "net-" + pinName)!.terminals,
      ).toContainEqual({ instanceId: "X", pinName });
      const actual = deriveDocumentContactEvidence(
        moved,
        resolver,
      ).byEndpointKey.get(
        endpointKey({ kind: "terminal", instanceId: "X", pinName }),
      );
      expect(actual && contactRequiresJunctionDot(actual)).toBe(true);
    }
    const instance = structuredClone(d.instances.find((i) => i.id === "X")!);
    instance.placement!.position.y = 20;
    const proposal = proposePlacementContact(
      d,
      resolver,
      instance,
      d.instances
        .filter((i) => i.id !== "X")
        .flatMap((i) => placementWireSources(d, resolver, i)),
    );
    expect(proposal.matched).toBe(true);
    expect(
      proposal.edits.filter((e) => e.kind === "attach_endpoint_to_route"),
    ).toHaveLength(2);
  });
  it.each(["pin", "wire"])(
    "does not join a %s hidden under a filled body on drop",
    (target) => {
      const document = createEmptyDocument("covered-drop", "Covered drop");
      for (const [id, x, y] of [
        ["cover", 140, 20],
        ["X", 200, 100],
      ] as const)
        document.instances.push({
          id,
          symbolId: "adc",
          placement: { position: { x, y }, rotation: 0, mirror: "none" },
        });
      document.drawingOrder = [{ kind: "electrical" }];
      if (target === "pin") {
        document.instances.push({
          id: "rear",
          symbolId: "adc",
          placement: {
            position: { x: 100, y: 20 },
            rotation: 0,
            mirror: "none",
          },
        });
        document.nets.push({
          id: "target",
          terminals: [{ instanceId: "rear", pinName: "OUT" }],
        });
        document.drawingOrder.push({ kind: "instance", id: "rear" });
      } else {
        document.nets.push({ id: "target", terminals: [] });
        document.junctions.push(
          { id: "start", netId: "target", position: { x: 130, y: 20 } },
          { id: "end", netId: "target", position: { x: 150, y: 20 } },
        );
        document.routes.push(
          createRoutePath({
            id: "wire",
            netId: "target",
            start: { kind: "junction", junctionId: "start" },
            end: { kind: "junction", junctionId: "end" },
            bends: [],
            modes: ["manual"],
          }),
        );
      }
      document.drawingOrder.push(
        { kind: "instance", id: "cover" },
        { kind: "instance", id: "X" },
        { kind: "circuit-marks" },
      );
      const delta = { x: -10, y: -80 };
      const unfilled = move(document, delta);
      expect(unfilled.nets[0]!.terminals).toContainEqual({
        instanceId: "X",
        pinName: "IN",
      });

      document.instances[0]!.bodyFill = { kind: "background" };
      const filled = move(document, delta);
      expect(
        filled.instances.find((instance) => instance.id === "X")?.placement
          ?.position,
      ).toEqual({ x: 190, y: 20 });
      expect(filled.nets).toEqual(document.nets);
      expect(filled.routes).toEqual(document.routes);
    },
  );
  it("can leave and return to the original pin-on-wire contacts repeatedly", () => {
    let d = move(fixture(), { x: 0, y: -100 });
    for (let i = 0; i < 3; i++) {
      d = move(d, { x: 40, y: 30 });
      d = move(d, { x: -40, y: -30 });
      expect(
        d.instances.find((i) => i.id === "X")!.placement!.position,
      ).toEqual({ x: 100, y: 20 });
      for (const pinName of ["1", "2"])
        expect(
          d.nets.find((n) => n.id === "net-" + pinName)!.terminals,
        ).toContainEqual({ instanceId: "X", pinName });
    }
  });
  it("does not join a moved part's pin to the part's own stretched wire", () => {
    // A comparator typed a grid step higher stretched its IN- wire through
    // the place IN+ came to, and the move joined IN+ to it: a flash ADC's
    // input went onto a ladder tap.
    const d = createEmptyDocument("own-wire", "Own wire");
    d.instances.push(
      {
        id: "C",
        symbolId: "comparator",
        reference: "X1",
        netlist: { parameters: {} },
        placement: { position: { x: 120, y: 0 }, rotation: 0, mirror: "none" },
      },
      // The ladder resistor whose lower pin is the tap.
      {
        id: "R",
        symbolId: "resistor",
        reference: "R1",
        netlist: { parameters: {} },
        placement: { position: { x: 0, y: -30 }, rotation: 0, mirror: "none" },
      },
    );
    d.nets.push({
      id: "tap",
      terminals: [
        { instanceId: "R", pinName: "2" },
        { instanceId: "C", pinName: "IN-" },
      ],
    });
    d.routes.push(
      createRoutePath({
        id: "w",
        netId: "tap",
        start: { kind: "terminal", instanceId: "R", pinName: "2" },
        end: { kind: "terminal", instanceId: "C", pinName: "IN-" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const plan = planInstanceContactTransform(
      d,
      resolver,
      { instanceIds: ["C"], routeIds: [], junctionIds: [] },
      { x: 0, y: -20 },
      true,
    );
    const kinds = plan.edits.map((edit) => edit.kind);
    expect(kinds).toContain("set_route_path");
    expect(kinds).not.toContain("attach_endpoint_to_route");
    expect(kinds).not.toContain("merge_nets");
    expect(kinds).not.toContain("connect_endpoints");
  });
  it.each([10, 50])(
    "keeps a pin bonded to the carried end of a boundary wire moved down by %i",
    (y) => {
      const d = fixture();
      const pin = { instanceId: "X", pinName: "1" };
      d.nets.find((net) => net.id === "net-2")!.terminals.push(pin);
      d.junctions.push({
        id: "anchor",
        netId: "net-2",
        role: "route-anchor",
        position: { x: 100, y: 100 },
      });
      d.routes.push(
        createRoutePath({
          id: "branch",
          netId: "net-2",
          start: { kind: "terminal", instanceId: "R", pinName: "2" },
          end: { kind: "junction", junctionId: "anchor" },
          bends: [{ x: 200, y: 100 }],
          modes: ["manual", "manual"],
        }),
      );
      const moved = move(d, { x: 0, y }, true, ["anchor"]);
      expect(moved.nets).toEqual(d.nets);
      expect(moved.junctions).toHaveLength(1);
      const contact = deriveDocumentContactEvidence(
        moved,
        resolver,
      ).byEndpointKey.get(endpointKey({ kind: "terminal", ...pin }));
      expect(contact?.endpoints).toContainEqual({
        kind: "junction",
        junctionId: "anchor",
      });
      expect(moved.routes).toHaveLength(3);
      expect(
        resolveDocumentRoutingGeometry(moved, resolver).routes.get("branch")
          ?.centerline,
      ).toEqual([
        { x: 200, y: 40 },
        { x: 200, y: 100 + y },
        { x: 100, y: 100 + y },
      ]);
    },
  );
  it("does not connect a geometrically coincident passive move", () => {
    const d = move(fixture(), { x: 0, y: -100 }, false);
    expect(
      d.nets.every((n) => n.terminals.every((t) => t.instanceId !== "X")),
    ).toBe(true);
    expect(
      resolveEndpointConnection(d, resolver, {
        kind: "terminal",
        instanceId: "X",
        pinName: "1",
      })?.contactPoint,
    ).toEqual({ x: 100, y: 0 });
  });
  it("folds repeated Net joins before splitting several moved pins onto the same conductor", () => {
    const d = fixture();
    d.instances.push({
      ...structuredClone(d.instances[2]!),
      id: "Y",
      reference: "Y",
      placement: { position: { x: 150, y: 120 }, rotation: 0, mirror: "none" },
    });
    d.nets.push({
      id: "moving-net",
      terminals: [
        { instanceId: "X", pinName: "1" },
        { instanceId: "Y", pinName: "1" },
      ],
    });
    d.routes.push(
      createRoutePath({
        id: "moving-wire",
        netId: "moving-net",
        start: { kind: "terminal", instanceId: "X", pinName: "1" },
        end: { kind: "terminal", instanceId: "Y", pinName: "1" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const plan = planInstanceContactTransform(
      d,
      resolver,
      { instanceIds: ["X", "Y"], routeIds: [], junctionIds: [] },
      { x: 0, y: -100 },
      true,
    );
    const result = gateRoutingOperationPlan(d, plan, {
      symbolResolver: resolver,
    });
    if (!result.ok) throw new Error(result.message);
    expect(plan.diagnostics).toEqual([]);
    expect(plan.edits.filter((e) => e.kind === "merge_nets")).toHaveLength(1);
    for (const pinName of ["1", "2"]) {
      const net = result.evaluated.finalDocument.nets.find((n) =>
        n.terminals.some((t) => t.instanceId === "L" && t.pinName === pinName),
      )!;
      for (const instanceId of ["X", "Y"])
        expect(net.terminals).toContainEqual({ instanceId, pinName });
    }
  });
});

describe("Nets under a turned, flipped or moved part", () => {
  /** An inverter with feedback R1; IN and OUT meet at J-in and J-out. */
  function inverter(): SchematicDocument {
    const d = createEmptyDocument("inverter", "Inverter");
    for (const [id, symbolId, x, y, rotation] of [
      ["M1", "nmos", 200, 200, 0],
      ["M2", "pmos", 200, 100, 0],
      ["R1", "resistor", 160, 150, 270],
    ] as const)
      d.instances.push({
        id,
        symbolId,
        reference: id,
        netlist: { parameters: {} },
        placement: { position: { x, y }, rotation, mirror: "none" },
      });
    const at = (instanceId: string, pinName: string) =>
      resolveEndpointConnection(d, resolver, {
        kind: "terminal",
        instanceId,
        pinName,
      })!.contactPoint;
    const [left, right] =
      at("R1", "1").x < at("R1", "2").x ? ["1", "2"] : ["2", "1"];
    const nets = [
      {
        id: "in",
        position: { x: 120, y: 150 },
        pins: [
          ["M1", "G"],
          ["M2", "G"],
          ["R1", left!],
        ],
      },
      {
        id: "out",
        position: { x: at("M1", "D").x, y: 150 },
        pins: [
          ["M1", "D"],
          ["M2", "D"],
          ["R1", right!],
        ],
      },
    ] as const;
    for (const { id, position, pins } of nets) {
      d.nets.push({
        id,
        terminals: pins.map(([instanceId, pinName]) => ({
          instanceId: instanceId!,
          pinName: pinName!,
        })),
      });
      d.junctions.push({ id: `J-${id}`, netId: id, position, role: "branch" });
      for (const [instanceId, pinName] of pins) {
        const pin = at(instanceId!, pinName!);
        const bends =
          pin.x === position.x || pin.y === position.y
            ? []
            : [{ x: position.x, y: pin.y }];
        d.routes.push(
          createRoutePath({
            id: `${id}-${instanceId}`,
            netId: id,
            start: { kind: "junction", junctionId: `J-${id}` },
            end: {
              kind: "terminal",
              instanceId: instanceId!,
              pinName: pinName!,
            },
            bends,
            modes: [...bends.map(() => "manual" as const), "manual"],
          }),
        );
      }
    }
    return d;
  }

  const pins = (d: SchematicDocument) =>
    d.nets
      .map((net) =>
        net.terminals
          .map(({ instanceId, pinName }) => `${instanceId}.${pinName}`)
          .sort()
          .join(" "),
      )
      .sort();
  /** Pins and Junctions a wire of another Net lies on. */
  function touched(d: SchematicDocument) {
    const geometry = resolveDocumentRoutingGeometry(d, resolver);
    const points = [
      ...d.nets.flatMap((net) =>
        net.terminals.map((terminal) => ({
          name: `${terminal.instanceId}.${terminal.pinName}`,
          netId: net.id,
          point: resolveEndpointConnection(d, resolver, {
            kind: "terminal",
            ...terminal,
          })!.contactPoint,
        })),
      ),
      ...d.junctions.map(({ id, netId, position }) => ({
        name: id,
        netId,
        point: position,
      })),
    ];
    return d.routes.flatMap((route) =>
      points.flatMap(({ name, netId, point }) =>
        netId !== route.netId &&
        geometry.routes
          .get(route.id)!
          .segments.some(({ from, to }) => pointOnSegment(point, from, to))
          ? [`${route.id} on ${name}`]
          : [],
      ),
    );
  }
  function commit(d: SchematicDocument, plan: RoutingOperationPlan) {
    expect(plan.diagnostics).toEqual([]);
    const result = executeTransaction(
      d,
      {
        transactionId: "transform",
        documentId: d.id,
        expectedRevision: d.revision,
        actor: { kind: "human", id: "test" },
        edits: [...plan.edits],
      },
      { symbolResolver: resolver },
    );
    if (!result.ok) throw new Error(result.error.message);
    return result.document;
  }
  const only = (id: string) => ({
    instanceIds: [id],
    routeIds: [],
    junctionIds: [],
  });

  it("keeps IN and OUT apart however an inverter's transistor is turned or flipped, its wires drawn clear", () => {
    const d = inverter();
    for (const id of ["M1", "M2", "R1"])
      for (const operation of [
        { kind: "rotate", degrees: 90 },
        { kind: "rotate", degrees: 180 },
        { kind: "rotate", degrees: 270 },
        { kind: "mirror", axis: "x" },
        { kind: "mirror", axis: "y" },
      ] as const) {
        const after = commit(
          d,
          planRoutingTransform(d, resolver, only(id), operation),
        );
        const name = `${id} ${JSON.stringify(operation)}`;
        expect(pins(after), name).toEqual(pins(d));
        expect(touched(after), name).toEqual([]);
      }
  });

  it("draws a wire a drag stretches over another Net's pin clear of it, joining on or off", () => {
    // X's own wire to Y runs along y = 100; raising X by 50 slides it along
    // y = 50 through Z's pin.
    const d = fixture();
    for (const [id, x, y] of [
      ["Y", 300, 120],
      ["Z", 200, 70],
    ] as const)
      d.instances.push({
        id,
        symbolId: "resistor",
        reference: id,
        netlist: { parameters: {} },
        placement: { position: { x, y }, rotation: 0, mirror: "none" },
      });
    d.nets.push({ id: "z", terminals: [{ instanceId: "Z", pinName: "1" }] });
    d.nets.push({
      id: "xy",
      terminals: [
        { instanceId: "X", pinName: "1" },
        { instanceId: "Y", pinName: "1" },
      ],
    });
    d.routes.push(
      createRoutePath({
        id: "wire-xy",
        netId: "xy",
        start: { kind: "terminal", instanceId: "X", pinName: "1" },
        end: { kind: "terminal", instanceId: "Y", pinName: "1" },
        bends: [],
        modes: ["manual"],
      }),
    );
    for (const connect of [true, false]) {
      const after = move(d, { x: 0, y: -50 }, connect);
      expect(pins(after), `joining ${connect}`).toEqual(pins(d));
      expect(touched(after), `joining ${connect}`).toEqual([]);
    }
  });

  it("refuses a drag whose wire cannot leave another Net's pin alone, naming the pin and its place, unless the drop joins that Net", () => {
    // Raised by 100, X's top pin rests on L–R's wire, so X's wire to Y can
    // only leave it along that wire, over R's pin.
    const d = fixture();
    d.instances.push({
      id: "Y",
      symbolId: "resistor",
      reference: "Y",
      netlist: { parameters: {} },
      placement: { position: { x: 300, y: 120 }, rotation: 0, mirror: "none" },
    });
    d.nets.push({
      id: "xy",
      terminals: [
        { instanceId: "X", pinName: "1" },
        { instanceId: "Y", pinName: "1" },
      ],
    });
    d.routes.push(
      createRoutePath({
        id: "wire-xy",
        netId: "xy",
        start: { kind: "terminal", instanceId: "X", pinName: "1" },
        end: { kind: "terminal", instanceId: "Y", pinName: "1" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const plan = planInstanceContactTransform(
      d,
      resolver,
      only("X"),
      { x: 0, y: -100 },
      false,
    );
    expect(plan.edits).toEqual([]);
    expect(plan.diagnostics).toMatchObject([
      {
        code: "ROUTING_TRANSFORM_JOINS_NETS",
        severity: "error",
        message: expect.stringContaining("pin R.1 of another Net at (200, 0)"),
      },
    ]);
    expect(pins(move(d, { x: 0, y: -100 }, true))).toContain("L.1 R.1 X.1 Y.1");
  });

  it("lets a selection of wires alone join what it is dragged onto, and refuses it with joining off", () => {
    const d = fixture();
    d.nets.push({ id: "loose", terminals: [] });
    for (const [id, x] of [
      ["a", 150],
      ["b", 250],
    ] as const)
      d.junctions.push({
        id,
        netId: "loose",
        position: { x, y: -50 },
        role: "route-anchor",
      });
    d.routes.push(
      createRoutePath({
        id: "loose-wire",
        netId: "loose",
        start: { kind: "junction", junctionId: "a" },
        end: { kind: "junction", junctionId: "b" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const plan = (connect: boolean) =>
      planInstanceContactTransform(
        d,
        resolver,
        { instanceIds: [], routeIds: ["loose-wire"], junctionIds: ["a", "b"] },
        { x: 0, y: 50 },
        connect,
      );
    expect(commit(d, plan(true)).nets).toHaveLength(2);
    expect(plan(false).diagnostics).toMatchObject([
      { code: "ROUTING_TRANSFORM_JOINS_NETS" },
    ]);
  });
});
