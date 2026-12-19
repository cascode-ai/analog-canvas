import { createRoutePath, freezeSnapshot } from "@icm/model";
import {
  deriveVisibleConnectivity,
  createElectricalContactResolver,
  resolveDocumentRoutingGeometry,
  resolveEndpointConnection,
} from "@icm/derived";
import {
  executeTransaction,
  proposeWireCommitThroughContacts,
  type WireSource,
} from "@icm/edit-engine";
import { createEmptyDocument } from "@icm/model";
import { builtInSymbols, InMemorySymbolResolver } from "@icm/symbols";
import { describe, expect, it } from "vitest";

import { visibleBulkWireSources } from "../../app/use-editor-derived-model";
import { buildEndpointObjectIndex } from "./route-interaction-geometry";
import { applyDefaultMosBulkClearEdits } from "./use-wire-interaction";
import {
  buildWireCanvasSnapIndex,
  resolveWireCanvasSnap,
  type WireCanvasSnapContext,
} from "./wire-canvas-snap";

const resolver = new InMemorySymbolResolver(builtInSymbols);

function source(
  contactPoint: { x: number; y: number } = { x: 0, y: 0 },
  instanceId = "R1",
): WireSource {
  const endpoint = {
    kind: "terminal" as const,
    instanceId,
    pinName: "1",
  };
  return {
    endpoint,
    netId: null,
    connection: {
      endpoint,
      contactPoint,
      gridLanding: contactPoint,
      escapePath: [],
      outward: null,
    },
    preludeEdits: [],
  };
}

describe("wire canvas snap", () => {
  it.each(["before", "after"])(
    "keeps contacts fresh when delegated definitions become mutable %s warming",
    (when) => {
      const definition = structuredClone(
        builtInSymbols.find((symbol) => symbol.id === "resistor")!,
      );
      definition.pins.find((pin) => pin.name === "1")!.at = { x: 0, y: 0 };
      let catalog = new InMemorySymbolResolver([definition]);
      const base = new InMemorySymbolResolver([definition]);
      const delegate = () => {
        base.resolve = (...args) => catalog.resolve(...args);
      };
      if (when === "before") delegate();
      const overlay = new InMemorySymbolResolver(
        [],
        new InMemorySymbolResolver([], base),
      );
      const input = conductorContext();
      input.document.instances.push({
        id: "R1",
        symbolId: "resistor",
        placement: { position: { x: 100, y: 0 }, rotation: 0, mirror: "none" },
      });
      input.document.nets[0]!.terminals.push({
        instanceId: "R1",
        pinName: "1",
      });
      input.document.routes.push(
        createRoutePath({
          id: "second",
          netId: "net",
          start: { kind: "junction", junctionId: "a" },
          end: { kind: "terminal", instanceId: "R1", pinName: "1" },
          bends: [],
          modes: ["manual"],
        }),
      );
      const document = freezeSnapshot(input.document);
      const routing = resolveDocumentRoutingGeometry(document, overlay);
      const context: WireCanvasSnapContext = {
        ...input,
        document,
        resolver: overlay,
        routeGeometryRecords: document.routes.map((route) => ({
          route,
          geometry: routing.routes.get(route.id)!,
        })),
        contactResolver: createElectricalContactResolver(document, overlay, []),
      };
      expect(
        resolveWireCanvasSnap(context, { x: 50, y: 0 }, false).route?.routeId,
      ).toBe("route");
      if (when === "after") delegate();
      definition.pins.find((pin) => pin.name === "1")!.at = { x: 0, y: 20 };
      catalog = new InMemorySymbolResolver([definition]);

      expect(resolveWireCanvasSnap(context, { x: 50, y: 0 }, false)).toEqual({
        point: { x: 50, y: 0 },
        ambiguous: true,
        guides: [],
      });
    },
  );
  it("keeps a prepared conductor read across pointer hits without resolving all Routes again", () => {
    const input = conductorContext();
    input.document.instances.push({
      id: "R1",
      symbolId: "resistor",
      placement: { position: { x: 300, y: 100 }, rotation: 0, mirror: "none" },
    });
    input.document.nets[0]!.terminals.push({ instanceId: "R1", pinName: "1" });
    const route = createRoutePath({
      id: "remote",
      netId: "net",
      start: { kind: "terminal", instanceId: "R1", pinName: "1" },
      end: { kind: "junction", junctionId: "b" },
      bends: [{ x: 300, y: 0 }],
      modes: ["manual", "manual"],
    });
    input.document.routes.push(route);
    const document = freezeSnapshot(input.document);
    const components = deriveVisibleConnectivity(document, resolver).flatMap(
      (net) => net.components,
    );
    const localResolver = new InMemorySymbolResolver(builtInSymbols);
    const originalGet = Map.prototype.get;
    let symbolReads = 0;
    const context = {
      ...input,
      document,
      resolver: localResolver,
      contactComponents: components,
      snapIndex: buildWireCanvasSnapIndex([], input.routeGeometryRecords),
      contactResolver: createElectricalContactResolver(
        document,
        localResolver,
        components,
      ),
    };
    let answer: ReturnType<typeof resolveWireCanvasSnap>;
    Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
      const result = originalGet.call(this, key);
      if (key === "resistor" && result?.schemaVersion === 1 && result.pins)
        symbolReads++;
      return result;
    };
    try {
      resolveWireCanvasSnap(context, { x: 30, y: 1 }, false);
      expect(symbolReads).toBeGreaterThan(0);
      symbolReads = 0;
      answer = resolveWireCanvasSnap(context, { x: 60, y: 1 }, false);
    } finally {
      Map.prototype.get = originalGet;
    }
    expect(answer.point).toEqual({ x: 60, y: 0 });
    expect(answer.route).toEqual({
      routeId: "route",
      segmentIndex: 0,
      point: { x: 60, y: 0 },
    });
    expect(answer.ambiguous).toBeUndefined();
    expect(symbolReads).toBe(0);
  });
  it("selects each dense AND pin independently without joining its neighbors", () => {
    const document = createEmptyDocument("fine-snap", "Fine snap");
    document.instances.push({
      id: "X1",
      symbolId: "and-gate-4",
      placement: { position: { x: 200, y: 100 }, rotation: 0, mirror: "none" },
    });
    const wiringEndpoints = ["A", "B", "C", "D"].map((pinName) => {
      const endpoint = { kind: "terminal" as const, instanceId: "X1", pinName };
      return {
        endpoint,
        netId: null,
        connection: resolveEndpointConnection(document, resolver, endpoint)!,
        preludeEdits: [],
      } satisfies WireSource;
    });
    const context: WireCanvasSnapContext = {
      document,
      resolver,
      wiringEndpoints,
      routeGeometryRecords: [],
      contactComponents: [],
      wireSource: null,
      wireWaypoints: [],
      captureTolerance: 5,
    };
    for (const [index, pinName] of ["A", "B", "C", "D"].entries()) {
      const y = [88, 96, 104, 112][index]!;
      const result = resolveWireCanvasSnap(context, { x: 170, y }, false);
      expect(result.point).toEqual({ x: 170, y });
      expect(result.endpoint?.endpoint).toEqual({
        kind: "terminal",
        instanceId: "X1",
        pinName,
      });
      expect(result.ambiguous).toBeUndefined();
    }
  });
  function conductorContext(diagonal = false): WireCanvasSnapContext {
    const document = createEmptyDocument("snap", "Snap");
    document.presentation.grid = 10;
    document.nets.push({ id: "net", terminals: [] });
    document.junctions.push(
      { id: "a", netId: "net", position: { x: 0, y: 0 } },
      { id: "b", netId: "net", position: { x: 100, y: diagonal ? 100 : 0 } },
    );
    const route = createRoutePath({
      id: "route",
      netId: "net",
      start: { kind: "junction", junctionId: "a" },
      end: { kind: "junction", junctionId: "b" },
      bends: [],
      modes: ["manual"],
    });
    document.routes.push(route);
    return {
      document,
      resolver,
      wiringEndpoints: [],
      contactComponents: [],
      routeGeometryRecords: [
        {
          route,
          geometry: resolveDocumentRoutingGeometry(
            document,
            resolver,
          ).routes.get(route.id)!,
        },
      ],
      wireSource: null,
      wireWaypoints: [],
      captureTolerance: 1,
    };
  }

  it.each([false, true])(
    "captures between grid points before quantizing (diagonal=%s)",
    (diagonal) => {
      const result = resolveWireCanvasSnap(
        conductorContext(diagonal),
        { x: 45, y: diagonal ? 45 : 0 },
        false,
      );
      expect(result.route?.point).toEqual({ x: 50, y: diagonal ? 50 : 0 });
    },
  );

  it("preserves a straight arrival without using that offset as the capture distance", () => {
    const context = conductorContext();
    context.wireSource = source({ x: 40, y: -100 });
    const result = resolveWireCanvasSnap(context, { x: 45, y: 0.5 }, false);
    expect(result.route?.point).toEqual({ x: 40, y: 0 });
  });

  it("does not capture a wire outside the radius even if its grid landing is nearby", () => {
    expect(
      resolveWireCanvasSnap(conductorContext(), { x: 45, y: 2 }, false).route,
    ).toBeUndefined();
  });

  it.each([false, true])(
    "keeps different nets ambiguous at the landing (crossing=%s)",
    (crossing) => {
      const context = conductorContext();
      const second = conductorContext();
      second.document.nets[0]!.id = "other";
      for (const junction of second.document.junctions) {
        junction.id += "-other";
        junction.netId = "other";
      }
      if (crossing) {
        second.document.junctions[0]!.position = { x: 50, y: -100 };
        second.document.junctions[1]!.position = { x: 50, y: 100 };
      }
      const route = createRoutePath({
        id: "other-route",
        netId: "other",
        start: { kind: "junction", junctionId: "a-other" },
        end: { kind: "junction", junctionId: "b-other" },
        bends: [],
        modes: ["manual"],
      });
      context.document.nets.push(...second.document.nets);
      context.document.junctions.push(...second.document.junctions);
      context.document.routes.push(route);
      context.routeGeometryRecords = [
        ...context.routeGeometryRecords,
        {
          route,
          geometry: resolveDocumentRoutingGeometry(
            context.document,
            resolver,
          ).routes.get(route.id)!,
        },
      ];
      expect(
        resolveWireCanvasSnap(
          context,
          { x: crossing ? 49.8 : 45, y: 0.1 },
          false,
        ).ambiguous,
      ).toBe(true);
    },
  );

  it.each([false, true])(
    "captures an existing T-Junction as one endpoint (active wire=%s)",
    (activeWire) => {
      const document = createEmptyDocument("tee", "Tee");
      document.presentation.grid = 10;
      document.nets.push({ id: "net", terminals: [] });
      document.junctions.push({
        id: "tee",
        netId: "net",
        position: { x: 50, y: 0 },
        role: "branch",
      });
      for (const [id, position] of [
        ["west", { x: 0, y: 0 }],
        ["east", { x: 100, y: 0 }],
        ["south", { x: 50, y: 50 }],
      ] as const) {
        document.junctions.push({
          id: `${id}-end`,
          netId: "net",
          position,
          role: "route-anchor",
        });
        document.routes.push(
          createRoutePath({
            id,
            netId: "net",
            start: { kind: "junction", junctionId: "tee" },
            end: { kind: "junction", junctionId: `${id}-end` },
            bends: [],
            modes: ["manual"],
          }),
        );
      }
      const endpoint = { kind: "junction" as const, junctionId: "tee" };
      const junction: WireSource = {
        endpoint,
        netId: "net",
        preludeEdits: [],
        connection: resolveEndpointConnection(document, resolver, endpoint)!,
      };
      const routing = resolveDocumentRoutingGeometry(document, resolver);
      const result = resolveWireCanvasSnap(
        {
          document,
          resolver,
          wiringEndpoints: [junction],
          routeGeometryRecords: document.routes.map((route) => ({
            route,
            geometry: routing.routes.get(route.id)!,
          })),
          contactComponents: deriveVisibleConnectivity(
            document,
            resolver,
          ).flatMap((net) => net.components),
          wireSource: activeWire ? source({ x: 200, y: -100 }) : null,
          wireWaypoints: [],
          captureTolerance: 7,
        },
        { x: 51, y: 1 },
        false,
      );
      // Its two collinear arms are the same conductor as the Junction.
      expect(result.ambiguous).toBeUndefined();
      expect(result.point).toEqual({ x: 50, y: 0 });
      expect(result.endpoint?.endpoint).toEqual(endpoint);
    },
  );

  it("uses only the grid while snap suppression is active", () => {
    const document = createEmptyDocument("document", "Document");
    document.presentation.grid = 10;

    expect(
      resolveWireCanvasSnap(
        {
          document,
          resolver,
          wiringEndpoints: [],
          routeGeometryRecords: [],
          contactComponents: [],
          wireSource: null,
          wireWaypoints: [],
          captureTolerance: 7,
        },
        { x: 24, y: 36 },
        true,
      ),
    ).toEqual({ point: { x: 20, y: 40 }, guides: [] });
  });

  it("snaps to a routed conductor and returns its segment address", () => {
    const document = createEmptyDocument("document", "Document");
    document.presentation.grid = 10;
    document.nets.push({ id: "net", terminals: [] });
    document.junctions.push(
      {
        id: "j1",
        netId: "net",
        position: { x: 0, y: 0 },
        role: "route-anchor",
      },
      {
        id: "j2",
        netId: "net",
        position: { x: 100, y: 0 },
        role: "route-anchor",
      },
    );
    document.routes.push(
      createRoutePath({
        id: "route",
        netId: "net",
        start: { kind: "junction", junctionId: "j1" },
        end: { kind: "junction", junctionId: "j2" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const routing = resolveDocumentRoutingGeometry(document, resolver);
    const geometry = routing.routes.get("route")!;

    const result = resolveWireCanvasSnap(
      {
        document,
        resolver,
        wiringEndpoints: [],
        routeGeometryRecords: [{ route: document.routes[0]!, geometry }],
        contactComponents: [],
        wireSource: null,
        wireWaypoints: [],
        captureTolerance: 8,
      },
      { x: 43, y: 3 },
      false,
    );

    expect(result.route).toEqual({
      routeId: "route",
      segmentIndex: 0,
      point: { x: 40, y: 0 },
    });
    expect(result.ambiguous).toBeUndefined();
  });

  it("excludes the active wire source from endpoint capture", () => {
    const document = createEmptyDocument("document", "Document");
    document.presentation.grid = 10;
    const active = source();

    const result = resolveWireCanvasSnap(
      {
        document,
        resolver,
        wiringEndpoints: [active],
        routeGeometryRecords: [],
        contactComponents: [],
        wireSource: active,
        wireWaypoints: [],
        captureTolerance: 8,
      },
      { x: 2, y: 2 },
      false,
    );

    expect(result.endpoint).toBeUndefined();
    expect(result.point).toEqual({ x: 0, y: 0 });
  });

  it("keeps a one-grid offset exactly where it was put", () => {
    // Offsetting a wire a single grid is ordinary drawing, not a wobble to be
    // corrected. An earlier axis hold straightened these away.
    const document = createEmptyDocument("document", "Document");
    document.presentation.grid = 10;
    const context = {
      document,
      resolver,
      wiringEndpoints: [],
      routeGeometryRecords: [],
      contactComponents: [],
      wireSource: source(),
      wireWaypoints: [{ x: -20, y: 0 }],
      captureTolerance: 7,
    };

    expect(
      resolveWireCanvasSnap(context, { x: -10, y: 40 }, false).point,
    ).toEqual({ x: -10, y: 40 });
    expect(
      resolveWireCanvasSnap(context, { x: 40, y: 10 }, false).point,
    ).toEqual({ x: 40, y: 10 });
  });

  it("does not create an axis snap from a remote electrical endpoint", () => {
    const document = createEmptyDocument("document", "Document");
    document.presentation.grid = 10;
    const remote = source({ x: 1000, y: 50 }, "R2");

    const result = resolveWireCanvasSnap(
      {
        document,
        resolver,
        wiringEndpoints: [remote],
        routeGeometryRecords: [],
        contactComponents: [],
        wireSource: null,
        wireWaypoints: [],
        captureTolerance: 8,
      },
      { x: 2, y: 44 },
      false,
    );

    expect(result.endpoint).toBeUndefined();
    expect(result.point).toEqual({ x: 0, y: 40 });
  });
  it("pulls a wire end onto a drafted block's entry and connects nothing there", () => {
    const document = createEmptyDocument("block-entry", "Block entry");
    // Edges at x 50 and 150, y 70 and 130: the left edge's entries are the
    // grid points (50, 90), (50, 100) and (50, 110).
    document.drafting = {
      objects: [
        {
          id: "block",
          kind: "rectangle",
          locked: false,
          zIndex: 0,
          anchor: { kind: "free", position: { x: 100, y: 100 } },
          center: { x: 100, y: 100 },
          width: 100,
          height: 60,
          rotation: 0,
          lineStyle: "solid",
        },
      ],
    };
    const context: WireCanvasSnapContext = {
      document,
      resolver,
      wiringEndpoints: [],
      routeGeometryRecords: [],
      contactComponents: [],
      wireSource: null,
      wireWaypoints: [],
      captureTolerance: 7,
    };
    // Plain grid rounding would take (50, 80); the entry a third of the way
    // down the edge is within reach and wins.
    const entry = resolveWireCanvasSnap(context, { x: 53, y: 84.5 }, false);
    expect(entry.point).toEqual({ x: 50, y: 90 });
    expect(entry.endpoint).toBeUndefined();
    expect(entry.route).toBeUndefined();
    // Away from the block the grid decides as before.
    expect(
      resolveWireCanvasSnap(context, { x: 74, y: 41 }, false).point,
    ).toEqual({ x: 70, y: 40 });
  });

  it("exposes hidden MOS bulk terminals only while bulk wiring is active and preserves explicit bulk routes (#3037)", () => {
    const document = createEmptyDocument(
      "mos-bulk-sources",
      "MOS bulk sources",
    );
    document.presentation.grid = 10;
    document.nets.push(
      {
        id: "net-vss",
        terminals: [
          { instanceId: "M1", pinName: "B" },
          { instanceId: "M2", pinName: "B" },
        ],
      },
      {
        id: "net-explicit",
        terminals: [{ instanceId: "M4", pinName: "B" }],
      },
    );
    document.instances.push(
      {
        id: "M1",
        symbolId: "nmos",
        placement: {
          position: { x: 100, y: 100 },
          rotation: 0,
          mirror: "none",
        },
        mosBulkBinding: { origin: "cell-default", netId: "net-vss" },
      },
      {
        id: "M2",
        symbolId: "nmos",
        placement: {
          position: { x: 200, y: 100 },
          rotation: 0,
          mirror: "none",
        },
        mosBulkBinding: { origin: "cell-default", netId: "net-vss" },
      },
      {
        id: "M4",
        symbolId: "nmos",
        placement: {
          position: { x: 300, y: 100 },
          rotation: 0,
          mirror: "none",
        },
        // Stale mosBulkBinding alongside an explicit bulk route must keep the
        // explicit netId and must not emit clear_mos_bulk_default.
        mosBulkBinding: { origin: "cell-default", netId: "net-vss" },
      },
      {
        id: "Q1",
        symbolId: "npn",
        placement: {
          position: { x: 400, y: 100 },
          rotation: 0,
          mirror: "none",
        },
      },
    );
    document.junctions.push({
      id: "j-explicit",
      netId: "net-explicit",
      position: { x: 340, y: 100 },
    });
    document.routes.push(
      createRoutePath({
        id: "r-explicit",
        netId: "net-explicit",
        start: { kind: "terminal", instanceId: "M4", pinName: "B" },
        end: { kind: "junction", junctionId: "j-explicit" },
        bends: [],
        modes: ["manual"],
        presentation: "bulk-dashed",
      }),
    );
    document.noConnects.push({
      id: "nc-m2-b",
      endpoint: { kind: "terminal", instanceId: "M2", pinName: "B" },
    });

    const index = buildEndpointObjectIndex(document);
    // Inactive (idle, pointer tool, or normal non-bulk wire): never exposes hidden B pins.
    expect(visibleBulkWireSources(document, resolver, false, index)).toEqual(
      [],
    );

    // Active bulk wire exposes MOS bulk terminals (excluding BJT Q1 and hiddenGroupObjects).
    const hidden = new Set(["M1"]);
    const bulkSources = visibleBulkWireSources(
      document,
      resolver,
      true,
      index,
      hidden,
    );
    expect(
      bulkSources.map((item) =>
        item.endpoint.kind === "terminal"
          ? `${item.endpoint.instanceId}.${item.endpoint.pinName}`
          : "",
      ),
    ).toEqual(["M2.B", "M4.B"]);
    const m2 = bulkSources[0]!;
    const m4 = bulkSources[1]!;
    expect(m2.netId).toBeNull();
    expect(m2.preludeEdits).toEqual([
      { kind: "remove_no_connect", noConnectId: "nc-m2-b" },
    ]);
    // M4 already has an explicit bulk route, so its real netId is preserved and
    // applyDefaultMosBulkClearEdits does not emit a failing clear_mos_bulk_default.
    expect(m4.netId).toBe("net-explicit");
    expect(
      applyDefaultMosBulkClearEdits(document, m2.endpoint, m4.endpoint, []),
    ).toEqual([{ kind: "clear_mos_bulk_default", instanceId: "M2" }]);
  });

  it("snaps to another MOS back bulk within 2 grid units and flags coincident route/endpoint ambiguity (#3037)", () => {
    const document = createEmptyDocument("mos-bulk-snap", "MOS bulk snap");
    document.presentation.grid = 10;
    document.nets.push({
      id: "net-vss",
      terminals: [
        { instanceId: "M1", pinName: "B" },
        { instanceId: "M2", pinName: "B" },
      ],
    });
    document.instances.push(
      {
        id: "M1",
        symbolId: "nmos",
        placement: {
          position: { x: 100, y: 100 },
          rotation: 0,
          mirror: "none",
        },
        mosBulkBinding: { origin: "cell-default", netId: "net-vss" },
      },
      {
        id: "M2",
        symbolId: "nmos",
        placement: {
          position: { x: 200, y: 100 },
          rotation: 0,
          mirror: "none",
        },
        mosBulkBinding: { origin: "cell-default", netId: "net-vss" },
      },
    );

    const index = buildEndpointObjectIndex(document);
    const bulkSources = visibleBulkWireSources(document, resolver, true, index);
    const m1Bulk = bulkSources[0]!;
    const m2Bulk = bulkSources[1]!;
    const m2Source: WireSource = {
      endpoint: { kind: "terminal", instanceId: "M2", pinName: "S" },
      connection: resolveEndpointConnection(
        document,
        resolver,
        { kind: "terminal", instanceId: "M2", pinName: "S" },
        index,
      )!,
      netId: null,
      preludeEdits: [],
    };
    const m2Drain: WireSource = {
      endpoint: { kind: "terminal", instanceId: "M2", pinName: "D" },
      connection: resolveEndpointConnection(
        document,
        resolver,
        { kind: "terminal", instanceId: "M2", pinName: "D" },
        index,
      )!,
      netId: null,
      preludeEdits: [],
    };

    const context: WireCanvasSnapContext = {
      document,
      resolver,
      wiringEndpoints: [m1Bulk, m2Bulk, m2Source, m2Drain],
      routeGeometryRecords: [],
      contactComponents: [],
      wireSource: m1Bulk,
      wireWaypoints: [{ x: 150, y: 140 }],
      captureTolerance: 7,
    };

    const behind = {
      x: m2Bulk.connection.contactPoint.x + 18,
      y: m2Bulk.connection.contactPoint.y,
    };
    // Within 2 grid units behind M2.B (even after intermediate waypoints): snaps to M2.B.
    const snapped = resolveWireCanvasSnap(context, behind, false);
    expect(snapped.endpoint?.endpoint).toEqual({
      kind: "terminal",
      instanceId: "M2",
      pinName: "B",
    });
    expect(snapped.point).toEqual(m2Bulk.connection.contactPoint);

    // Alt (suppressSnap) disables proximity snap cleanly.
    const suppressed = resolveWireCanvasSnap(context, behind, true);
    expect(suppressed.endpoint).toBeUndefined();

    // Beyond 2 grid units: falls back to normal grid.
    expect(
      resolveWireCanvasSnap(
        context,
        {
          x: m2Bulk.connection.contactPoint.x + 24,
          y: m2Bulk.connection.contactPoint.y,
        },
        false,
      ).endpoint,
    ).toBeUndefined();

    // Closer to M2.S than M2.B: does not hijack to M2.B.
    expect(
      resolveWireCanvasSnap(
        context,
        {
          x: m2Source.connection.contactPoint.x,
          y: m2Source.connection.contactPoint.y - 4,
        },
        false,
      ).endpoint?.endpoint,
    ).toEqual({ kind: "terminal", instanceId: "M2", pinName: "S" });

    // Normal (non-bulk) wire does not get 2-grid proximity capture to M2.B.
    expect(
      resolveWireCanvasSnap({ ...context, wireSource: m2Drain }, behind, false)
        .endpoint,
    ).toBeUndefined();

    // An unrelated route crossing directly over M2.B must trigger ambiguity
    // even when snapped from 18 units away (beyond normal captureTolerance).
    const withCrossing = structuredClone(document);
    withCrossing.nets.push({ id: "net-other", terminals: [] });
    withCrossing.junctions.push(
      {
        id: "j-top",
        netId: "net-other",
        position: {
          x: m2Bulk.connection.contactPoint.x,
          y: m2Bulk.connection.contactPoint.y - 40,
        },
      },
      {
        id: "j-bot",
        netId: "net-other",
        position: {
          x: m2Bulk.connection.contactPoint.x,
          y: m2Bulk.connection.contactPoint.y + 40,
        },
      },
    );
    const crossingRoute = createRoutePath({
      id: "r-cross",
      netId: "net-other",
      start: { kind: "junction", junctionId: "j-top" },
      end: { kind: "junction", junctionId: "j-bot" },
      bends: [],
      modes: ["manual"],
    });
    withCrossing.routes.push(crossingRoute);
    const routing = resolveDocumentRoutingGeometry(withCrossing, resolver);
    const ambiguous = resolveWireCanvasSnap(
      {
        ...context,
        document: withCrossing,
        routeGeometryRecords: [
          { route: crossingRoute, geometry: routing.routes.get("r-cross")! },
        ],
        contactComponents: deriveVisibleConnectivity(
          withCrossing,
          resolver,
        ).flatMap((net) => net.components),
      },
      behind,
      false,
    );
    expect(ambiguous.ambiguous).toBe(true);
    expect(ambiguous.endpoint).toBeUndefined();
  });

  it("commits body-to-body MOS bulk wires cleanly without merging default VSS (#3037)", () => {
    const document = createEmptyDocument("mos-bulk-commit", "MOS bulk commit");
    document.presentation.grid = 10;
    document.nets.push({
      id: "net-vss",
      terminals: [
        { instanceId: "M1", pinName: "B" },
        { instanceId: "M2", pinName: "B" },
      ],
    });
    document.instances.push(
      {
        id: "M1",
        symbolId: "nmos",
        placement: {
          position: { x: 100, y: 100 },
          rotation: 0,
          mirror: "none",
        },
        mosBulkBinding: { origin: "cell-default", netId: "net-vss" },
      },
      {
        id: "M2",
        symbolId: "nmos",
        placement: {
          position: { x: 200, y: 100 },
          rotation: 0,
          mirror: "none",
        },
        mosBulkBinding: { origin: "cell-default", netId: "net-vss" },
      },
    );
    document.noConnects.push({
      id: "nc-m2-b",
      endpoint: { kind: "terminal", instanceId: "M2", pinName: "B" },
    });

    const index = buildEndpointObjectIndex(document);
    const [m1Bulk, m2Bulk] = visibleBulkWireSources(
      document,
      resolver,
      true,
      index,
    );
    const proposal = proposeWireCommitThroughContacts(
      m1Bulk!,
      m2Bulk!,
      [{ x: 150, y: 140 }],
      [],
      1,
      { routingMode: "orthogonal", cornerOrder: "auto" },
    );
    const edits = applyDefaultMosBulkClearEdits(
      document,
      m1Bulk!.endpoint,
      m2Bulk!.endpoint,
      proposal.edits,
    );
    const applied = executeTransaction(
      document,
      {
        transactionId: "tx-bulk-pair",
        documentId: document.id,
        expectedRevision: document.revision,
        actor: { kind: "human", id: "test" },
        edits,
      },
      { symbolResolver: resolver },
    );
    expect(applied.ok ? "ok" : applied.error).toBe("ok");
    if (!applied.ok) return;
    expect(
      applied.document.instances.find((i) => i.id === "M1")!.mosBulkBinding,
    ).toBeUndefined();
    expect(
      applied.document.instances.find((i) => i.id === "M2")!.mosBulkBinding,
    ).toBeUndefined();
    expect(applied.document.noConnects).toEqual([]);
    const bulkRoute = applied.document.routes.find(
      (route) => route.presentation === "bulk-dashed",
    );
    expect(bulkRoute).toBeDefined();
    expect(bulkRoute!.netId).not.toBe("net-vss");
    const sharedNet = applied.document.nets.find(
      (net) => net.id === bulkRoute!.netId,
    )!;
    expect(sharedNet.terminals).toEqual(
      expect.arrayContaining([
        { instanceId: "M1", pinName: "B" },
        { instanceId: "M2", pinName: "B" },
      ]),
    );

    // Connecting a third default-bound MOS body M3.B onto the explicit M1.B/M2.B
    // net clears M3's default VSS binding and joins M1/M2's net without merging VSS.
    const withM3 = structuredClone(applied.document);
    withM3.instances.push({
      id: "M3",
      symbolId: "nmos",
      placement: {
        position: { x: 200, y: 200 },
        rotation: 0,
        mirror: "none",
      },
      mosBulkBinding: { origin: "cell-default", netId: "net-vss" },
    });
    withM3.nets
      .find((net) => net.id === "net-vss")!
      .terminals.push({ instanceId: "M3", pinName: "B" });
    const sourcesWithM3 = visibleBulkWireSources(
      withM3,
      resolver,
      true,
      buildEndpointObjectIndex(withM3),
    );
    const m2Explicit = sourcesWithM3.find(
      (s) => s.endpoint.kind === "terminal" && s.endpoint.instanceId === "M2",
    )!;
    const m3Default = sourcesWithM3.find(
      (s) => s.endpoint.kind === "terminal" && s.endpoint.instanceId === "M3",
    )!;
    expect(m2Explicit.netId).toBe(sharedNet.id);
    expect(m3Default.netId).toBeNull();
    const proposal2 = proposeWireCommitThroughContacts(
      m2Explicit,
      m3Default,
      [],
      [],
      2,
      { routingMode: "orthogonal", cornerOrder: "auto" },
    );
    const applied2 = executeTransaction(
      withM3,
      {
        transactionId: "tx-bulk-third",
        documentId: withM3.id,
        expectedRevision: withM3.revision,
        actor: { kind: "human", id: "test" },
        edits: applyDefaultMosBulkClearEdits(
          withM3,
          m2Explicit.endpoint,
          m3Default.endpoint,
          proposal2.edits,
        ),
      },
      { symbolResolver: resolver },
    );
    expect(applied2.ok ? "ok" : applied2.error).toBe("ok");
    if (!applied2.ok) return;
    expect(
      applied2.document.instances.find((i) => i.id === "M3")!.mosBulkBinding,
    ).toBeUndefined();
    expect(
      applied2.document.nets.find((net) => net.id === "net-vss")?.terminals ??
        [],
    ).toEqual([]);
    expect(
      applied2.document.nets.find((net) => net.id === sharedNet.id)!.terminals,
    ).toEqual(
      expect.arrayContaining([
        { instanceId: "M1", pinName: "B" },
        { instanceId: "M2", pinName: "B" },
        { instanceId: "M3", pinName: "B" },
      ]),
    );
  });
});
