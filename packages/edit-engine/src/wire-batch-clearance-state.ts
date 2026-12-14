import {
  deriveNetConnectivityContext,
  endpointKey,
  resolveDocumentLogicalNets,
  resolveRouteGeometry,
  type NetConnectivityContext,
  type ResolvedDocumentLogicalNets,
  type ResolvedRouteGeometry,
} from "@icm/derived";
import {
  routeElectricalConnections,
  routeEndpoints,
  type SchematicDocument,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";
import type { SchematicEdit } from "./edit-schema.js";
import {
  createRouteClearanceScene,
  type RouteClearanceScene,
} from "./route-clearance-scene.js";

/**
 * Incremental obstacle and topology index maintained across wires in one
 * `planWireBatch` call so multi-wire batches update only newly routed or split
 * wires instead of rebuilding connectivity and clearance scenes per wire (#2698).
 */
export interface BatchClearanceState {
  readonly baseContext: NetConnectivityContext;
  readonly scene: RouteClearanceScene;
  readonly routesById: Map<string, SchematicDocument["routes"][number]>;
  readonly routeOrderById: Map<string, number>;
  readonly routeGeometryById: Map<string, ResolvedRouteGeometry>;
  readonly routesByEndpointKey: Map<string, Set<string>>;
  readonly routesByConnectionEndpointKey: Map<
    string,
    { routeId: string; netId: string }[]
  >;
  readonly routesByBaseNetId: Map<string, Set<string>>;
  readonly terminalBaseNetIds: Map<string, Set<string>>;
  readonly terminalMemberNetId: Map<string, string>;
  readonly junctionsById: Map<string, SchematicDocument["junctions"][number]>;
  getLogical(working: SchematicDocument): ResolvedDocumentLogicalNets;
  onEditApplied(working: SchematicDocument, edit: SchematicEdit): void;
}

export function terminalPinKey(instanceId: string, pinName: string): string {
  return `${instanceId}\0${pinName}`;
}

export function terminalMemberKey(
  instanceId: string,
  pinName: string,
  memberId: string,
): string {
  return `${instanceId}\0${pinName}\0${memberId}`;
}

function addSetEntry(
  map: Map<string, Set<string>>,
  key: string,
  value: string,
): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

function deleteSetEntry(
  map: Map<string, Set<string>>,
  key: string,
  value: string,
): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(value);
  if (set.size === 0) map.delete(key);
}

export function createBatchClearanceState(
  document: SchematicDocument,
  resolver: SymbolResolver,
): BatchClearanceState {
  const baseContext = deriveNetConnectivityContext(document, resolver);
  const scene = createRouteClearanceScene(document, resolver, baseContext);
  let logical = baseContext.logicalNetResolution;
  let logicalDirty = false;
  let nextAppendOrder = document.routes.length;

  const routesById = new Map<string, SchematicDocument["routes"][number]>();
  const routeOrderById = new Map<string, number>();
  const routeGeometryById = new Map<string, ResolvedRouteGeometry>();
  const routesByEndpointKey = new Map<string, Set<string>>();
  const routesByConnectionEndpointKey = new Map<
    string,
    { routeId: string; netId: string }[]
  >();
  const routesByBaseNetId = new Map<string, Set<string>>();
  const indexedRouteKeys = new Map<
    string,
    {
      endpointKeys: string[];
      baseNetIds: string[];
      connectionEndpointKeys: string[];
    }
  >();
  const terminalBaseNetIds = new Map<string, Set<string>>();
  const terminalMemberNetId = new Map<string, string>();
  const junctionsById = new Map<string, SchematicDocument["junctions"][number]>(
    document.junctions.map((junction) => [junction.id, junction]),
  );

  const rebuildTerminalMaps = (doc: SchematicDocument) => {
    terminalBaseNetIds.clear();
    terminalMemberNetId.clear();
    for (const net of doc.nets) {
      for (const terminal of net.terminals) {
        addSetEntry(
          terminalBaseNetIds,
          terminalPinKey(terminal.instanceId, terminal.pinName),
          net.id,
        );
        if (terminal.memberId !== undefined) {
          const key = terminalMemberKey(
            terminal.instanceId,
            terminal.pinName,
            terminal.memberId,
          );
          if (!terminalMemberNetId.has(key)) {
            terminalMemberNetId.set(key, net.id);
          }
        }
      }
    }
  };
  rebuildTerminalMaps(document);

  const removeRouteIndex = (routeId: string) => {
    const existing = routesById.get(routeId);
    if (!existing) return;
    routesById.delete(routeId);
    routeOrderById.delete(routeId);
    routeGeometryById.delete(routeId);
    scene.deleteRoute(routeId);
    const keys = indexedRouteKeys.get(routeId);
    indexedRouteKeys.delete(routeId);
    if (!keys) return;
    for (const key of keys.endpointKeys) {
      deleteSetEntry(routesByEndpointKey, key, routeId);
    }
    for (const netId of keys.baseNetIds) {
      deleteSetEntry(routesByBaseNetId, netId, routeId);
    }
    for (const key of keys.connectionEndpointKeys) {
      const list = routesByConnectionEndpointKey.get(key);
      if (!list) continue;
      const kept = list.filter((entry) => entry.routeId !== routeId);
      if (kept.length) routesByConnectionEndpointKey.set(key, kept);
      else routesByConnectionEndpointKey.delete(key);
    }
  };

  const addRouteIndex = (
    doc: SchematicDocument,
    route: SchematicDocument["routes"][number],
    geometry?: ResolvedRouteGeometry,
    explicitOrder?: number,
  ) => {
    const priorOrder = routeOrderById.get(route.id);
    removeRouteIndex(route.id);
    const order = explicitOrder ?? priorOrder ?? nextAppendOrder++;
    routesById.set(route.id, route);
    routeOrderById.set(route.id, order);
    const resolved = geometry ?? resolveRouteGeometry(doc, resolver, route);
    if (resolved) {
      routeGeometryById.set(route.id, resolved);
      scene.setRoute(route, resolved.centerline, order);
    }
    const endpointKeys: string[] = [];
    for (const end of routeEndpoints(route)) {
      const key = endpointKey(end);
      endpointKeys.push(key);
      addSetEntry(routesByEndpointKey, key, route.id);
    }
    const baseNetIds: string[] = [];
    const connectionEndpointKeys: string[] = [];
    for (const connection of routeElectricalConnections(route)) {
      baseNetIds.push(connection.netId);
      addSetEntry(routesByBaseNetId, connection.netId, route.id);
      for (const end of connection.endpoints) {
        const key = endpointKey(end);
        connectionEndpointKeys.push(key);
        let list = routesByConnectionEndpointKey.get(key);
        if (!list) {
          list = [];
          routesByConnectionEndpointKey.set(key, list);
        }
        list.push({ routeId: route.id, netId: connection.netId });
      }
    }
    indexedRouteKeys.set(route.id, {
      endpointKeys,
      baseNetIds,
      connectionEndpointKeys,
    });
  };

  const renumberRouteOrders = (doc: SchematicDocument) => {
    routeOrderById.clear();
    for (let i = 0; i < doc.routes.length; i += 1) {
      const route = doc.routes[i]!;
      routeOrderById.set(route.id, i);
      const geom = routeGeometryById.get(route.id);
      if (geom) {
        scene.setRoute(route, geom.centerline, i);
      }
    }
    nextAppendOrder = doc.routes.length;
  };

  for (let i = 0; i < document.routes.length; i += 1) {
    const route = document.routes[i]!;
    const geometry = baseContext.routingGeometry.routes.get(route.id);
    addRouteIndex(document, route, geometry, i);
  }

  const findRoute = (doc: SchematicDocument, routeId: string) => {
    for (let i = doc.routes.length - 1; i >= 0; i -= 1) {
      const candidate = doc.routes[i]!;
      if (candidate.id === routeId) return candidate;
    }
    return undefined;
  };

  const findJunction = (doc: SchematicDocument, junctionId: string) => {
    for (let i = doc.junctions.length - 1; i >= 0; i -= 1) {
      const candidate = doc.junctions[i]!;
      if (candidate.id === junctionId) return candidate;
    }
    return undefined;
  };

  return {
    baseContext,
    scene,
    routesById,
    routeOrderById,
    routeGeometryById,
    routesByEndpointKey,
    routesByConnectionEndpointKey,
    routesByBaseNetId,
    terminalBaseNetIds,
    terminalMemberNetId,
    junctionsById,
    getLogical(working) {
      if (logicalDirty) {
        logical = resolveDocumentLogicalNets(working);
        logicalDirty = false;
      }
      return logical;
    },
    onEditApplied(working, edit) {
      if (edit.kind === "set_route_path") {
        const route = findRoute(working, edit.route.id);
        if (route) addRouteIndex(working, route);
      } else if (edit.kind === "add_junction") {
        const junction = findJunction(working, edit.junctionId);
        if (junction) junctionsById.set(junction.id, junction);
        if (edit.createNet) logicalDirty = true;
        if (edit.split) {
          const parentOrder = routeOrderById.get(edit.split.routeId);
          removeRouteIndex(edit.split.routeId);
          const firstIdx = working.routes.findIndex(
            (r) => r.id === edit.split!.firstRouteId,
          );
          const first = firstIdx >= 0 ? working.routes[firstIdx] : undefined;
          const second =
            firstIdx >= 0 &&
            working.routes[firstIdx + 1]?.id === edit.split.secondRouteId
              ? working.routes[firstIdx + 1]
              : findRoute(working, edit.split.secondRouteId);
          const consecutive =
            firstIdx >= 0 &&
            working.routes[firstIdx + 1]?.id === edit.split.secondRouteId;
          const afterRoute = consecutive
            ? working.routes[firstIdx + 2]
            : undefined;
          const nextOrder = consecutive
            ? afterRoute
              ? routeOrderById.get(afterRoute.id)
              : nextAppendOrder
            : undefined;
          const midpoint =
            parentOrder !== undefined && nextOrder !== undefined
              ? (parentOrder + nextOrder) / 2
              : undefined;
          if (
            parentOrder !== undefined &&
            midpoint !== undefined &&
            midpoint > parentOrder &&
            midpoint < nextOrder!
          ) {
            if (first) addRouteIndex(working, first, undefined, parentOrder);
            if (second) addRouteIndex(working, second, undefined, midpoint);
          } else {
            if (first) addRouteIndex(working, first);
            if (second) addRouteIndex(working, second);
            renumberRouteOrders(working);
          }
        }
      } else if (edit.kind === "connect_endpoints") {
        logicalDirty = true;
        for (const endpoint of [edit.from, edit.to]) {
          if (endpoint.kind !== "terminal") continue;
          const pinKey = terminalPinKey(endpoint.instanceId, endpoint.pinName);
          for (let i = working.nets.length - 1; i >= 0; i -= 1) {
            const net = working.nets[i]!;
            const hit = net.terminals.some(
              (t) =>
                t.instanceId === endpoint.instanceId &&
                t.pinName === endpoint.pinName &&
                t.memberId === endpoint.memberId,
            );
            if (!hit) continue;
            addSetEntry(terminalBaseNetIds, pinKey, net.id);
            if (endpoint.memberId !== undefined) {
              terminalMemberNetId.set(
                terminalMemberKey(
                  endpoint.instanceId,
                  endpoint.pinName,
                  endpoint.memberId,
                ),
                net.id,
              );
            }
            scene.setPinBaseNet(endpointKey(endpoint), net.id);
            break;
          }
        }
      } else if (edit.kind === "clear_mos_bulk_default") {
        logicalDirty = true;
        const pinKey = terminalPinKey(edit.instanceId, "B");
        terminalBaseNetIds.delete(pinKey);
        let remainingNetId: string | undefined;
        for (const net of working.nets) {
          if (
            net.terminals.some(
              (t) => t.instanceId === edit.instanceId && t.pinName === "B",
            )
          ) {
            addSetEntry(terminalBaseNetIds, pinKey, net.id);
            remainingNetId = net.id;
          }
        }
        scene.setPinBaseNet(
          endpointKey({
            kind: "terminal",
            instanceId: edit.instanceId,
            pinName: "B",
          }),
          remainingNetId,
        );
      } else if (edit.kind === "merge_nets") {
        logicalDirty = true;
        rebuildTerminalMaps(working);
        scene.syncPinBaseNets(working);
        for (const junction of working.junctions) {
          junctionsById.set(junction.id, junction);
        }
        const affected = [...(routesByBaseNetId.get(edit.sourceNetId) ?? [])];
        for (const routeId of affected) {
          const existingOrder = routeOrderById.get(routeId);
          const route = findRoute(working, routeId);
          if (route) addRouteIndex(working, route, undefined, existingOrder);
          else removeRouteIndex(routeId);
        }
      } else if (edit.kind === "remove_connectivity_evidence") {
        logicalDirty = true;
      }
    },
  };
}
