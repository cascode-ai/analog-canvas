import {
  resolveRouteGeometry,
  resolveSchematicStyleProfile,
} from "@icm/derived";
import {
  DocumentHistory,
  executeTransaction,
  planRoutingTransform,
  proposeGroupMoveEdits,
  type SchematicEdit,
} from "@icm/edit-engine";
import {
  createEmptyDocument,
  createRoutePath,
  type RouteEndpoint,
} from "@icm/model";
import { builtInSymbols, InMemorySymbolResolver } from "@icm/symbols";
import { expect, it } from "vitest";
import { marqueeSelection } from "./marquee-selection";
import { createSelectionMoveController } from "./selection-move-controller";
import { planSelectionMove } from "./selection-move-plan";

const resolver = new InMemorySymbolResolver(builtInSymbols);
const style = resolveSchematicStyleProfile("razavi-textbook-v1");

function twoRows() {
  const doc = createEmptyDocument("rows", "Rows");
  const terminals = [];
  for (const [id, x, y] of [
    ["U1", 0, 60],
    ["U2", 100, 60],
    ["L1", 100, 300],
    ["L2", 200, 300],
  ] as const) {
    doc.instances.push({
      id,
      symbolId: "resistor",
      reference: id,
      placement: { position: { x, y }, rotation: 0, mirror: "none" },
    });
    const pin = { instanceId: id, pinName: y === 60 ? "2" : "1" };
    terminals.push(pin);
    // L1 ends directly on its pin, L2 meets a route anchor at its pin.
    const end: RouteEndpoint =
      id === "L2"
        ? { kind: "junction", junctionId: "tip" }
        : { kind: "terminal", ...pin };
    const bends = x === 100 ? [] : [{ x, y: 110 }];
    doc.routes.push(
      createRoutePath({
        id: "arm-" + id,
        netId: "bus",
        start: { kind: "junction", junctionId: "upper" },
        end,
        bends,
        modes: bends.length ? ["manual", "manual"] : ["manual"],
      }),
    );
  }
  doc.nets.push({ id: "bus", terminals });
  doc.junctions.push(
    { id: "upper", netId: "bus", role: "branch", position: { x: 100, y: 110 } },
    {
      id: "tip",
      netId: "bus",
      role: "route-anchor",
      position: { x: 200, y: 280 },
    },
  );
  // The opposite case. The endpoint at the top is an anchor on U3's pin.
  for (const [id, y] of [
    ["U3", 60],
    ["L3", 300],
  ] as const) {
    doc.instances.push({
      id,
      symbolId: "resistor",
      reference: id,
      placement: { position: { x: 400, y }, rotation: 0, mirror: "none" },
    });
  }
  doc.nets.push({
    id: "return",
    terminals: [
      { instanceId: "U3", pinName: "2" },
      { instanceId: "L3", pinName: "1" },
    ],
  });
  doc.junctions.push({
    id: "upper-tip",
    netId: "return",
    role: "route-anchor",
    position: { x: 400, y: 80 },
  });
  doc.routes.push(
    createRoutePath({
      id: "return-wire",
      netId: "return",
      start: { kind: "terminal", instanceId: "L3", pinName: "1" },
      end: { kind: "junction", junctionId: "upper-tip" },
      bends: [],
      modes: ["manual"],
    }),
  );
  return doc;
}

it.each(["move_instance", "move_group", "rotate", "mirror"] as const)(
  "%s leaves the far end anchored to the stationary pin",
  (operation) => {
    const document = twoRows();
    const move = { instanceId: "L3", position: { x: 400, y: 310 } };
    const edits = (): readonly SchematicEdit[] => {
      if (operation === "move_instance")
        return [{ kind: "move_instance", ...move }];
      if (operation === "move_group")
        return proposeGroupMoveEdits(document, resolver, [move]).edits;
      return planRoutingTransform(
        document,
        resolver,
        { instanceIds: ["L3"], routeIds: [], junctionIds: [] },
        operation === "rotate"
          ? { kind: "rotate", degrees: 90, center: { x: 400, y: 300 } }
          : { kind: "mirror", axis: "y", center: { x: 450, y: 300 } },
      ).edits;
    };
    const result = executeTransaction(
      document,
      {
        transactionId: "transform",
        documentId: document.id,
        expectedRevision: document.revision,
        actor: { kind: "human", id: "test" },
        edits: edits(),
      },
      { symbolResolver: resolver },
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(
      result.document.instances.find((i) => i.id === "L3")!.placement,
    ).not.toEqual(document.instances.find((i) => i.id === "L3")!.placement);
    expect(result.document.junctions).toEqual(document.junctions);
  },
);

it.each(["window", "crossing"] as const)(
  "stretches the lower leads while the upper branch stays fixed in a %s marquee",
  (mode) => {
    const history = new DocumentHistory(twoRows(), {
      symbolResolver: resolver,
    });
    const document = history.document;
    const records = document.routes.map((route) => ({
      route,
      geometry: resolveRouteGeometry(document, resolver, route)!,
    }));
    const selection = marqueeSelection(
      document,
      resolver,
      records,
      style,
      { x: 40, y: 200, width: 460, height: 160 },
      mode,
    );
    expect(selection.instanceIds).toEqual(["L1", "L2", "L3"]);
    expect(selection.routeIds).toEqual(
      mode === "crossing" ? ["arm-L1", "arm-L2", "return-wire"] : [],
    );
    expect(selection.junctionIds).toEqual(["tip"]);
    const transact = (edits: readonly SchematicEdit[]) =>
      history.transact({
        transactionId: "drag-" + history.document.revision,
        documentId: document.id,
        expectedRevision: history.document.revision,
        actor: { kind: "human", id: "test" },
        edits,
      });
    const controller = createSelectionMoveController({
      document,
      resolver,
      routeGeometryRecords: records,
      visibleEndpoints: [],
      contactComponents: [],
      transactConnectivity: (_, edits) => transact(edits),
      setStatus: () => {},
      nextRoutingSuffix: () => 1,
    });
    const preview = {
      instanceIds: selection.instanceIds,
      primaryInstanceId: "L1",
      originalPositions: {
        L1: { x: 100, y: 300 },
        L2: { x: 200, y: 300 },
        L3: { x: 400, y: 300 },
      },
      pointerStart: { x: 100, y: 300 },
      movePlan: planSelectionMove(document, selection, resolver),
    };
    for (const y of [310, 350]) {
      const point = { x: 100, y };
      // Suppress drop contacts to test only what stretches.
      const resolved = controller.resolveSelectionMove(preview, point, 4, true);
      expect(resolved.preparationError).toBeUndefined();
      const projected = resolved.prepared!.previewDocument;
      expect(projected.junctions.map((j) => j.position)).toEqual([
        { x: 100, y: 110 },
        { x: 200, y: y - 20 },
        { x: 400, y: 80 },
      ]);
      expect(projected.instances.map((i) => i.placement!.position.y)).toEqual([
        60,
        60,
        y,
        y,
        60,
        y,
      ]);
      if (y === 310) continue;
      controller.completeSelectionMove(preview, point, 4, true, undefined, {
        document,
        prefixEdits: [],
        resolvedMove: resolved,
      });
      expect(history.document.junctions).toEqual(projected.junctions);
      expect(history.document.instances).toEqual(projected.instances);
      expect(history.document.nets).toEqual(document.nets);
      expect(history.document.routes).toEqual(document.routes);
      expect(transact([{ kind: "undo" }]).ok).toBe(true);
      expect(history.document.junctions).toEqual(document.junctions);
      expect(transact([{ kind: "redo" }]).ok).toBe(true);
      expect(history.document.junctions).toEqual(projected.junctions);
    }
  },
);
