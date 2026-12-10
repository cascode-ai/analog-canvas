import {
  resolveDocumentLogicalNets,
  resolveDocumentRoutingGeometry,
  resolveEndpointConnection,
  type ResolvedDocumentRoutingGeometry,
} from "@icm/derived";
import {
  SignalFlowParametersSchema,
  type Annotation,
  type CircuitProject,
  type ExternalSubcircuitDefinition,
  type InductorCoupling,
  type Orientation,
  type SchematicDocument,
} from "@icm/model";
import type { SymbolPin, SymbolResolver } from "@icm/symbols";
import type { z } from "zod";
import type { AgentSessionSnapshot } from "./schema.js";

export interface SnapshotInstance {
  id: string;
  reference: string | null;
  /** A Cell Pin marker's name, which a Reference target names it by. */
  cellPinName?: string;
  symbolId: string;
  placed: boolean;
  position: { x: number; y: number } | undefined;
  orientation: Orientation | undefined;
  pins: readonly {
    name: string;
    /** The name its artwork draws, where it differs (#2855). */
    drawnName?: string;
    connection: {
      contactPoint: { x: number; y: number };
      gridLanding: { x: number; y: number };
    } | null;
  }[];
  netlist?: {
    binding?: Record<string, unknown>;
    parameters: Record<string, string>;
    terminalMapping?: { sourcePosition: number; pinName: string }[];
  };
  signalFlowParameters?: z.infer<typeof SignalFlowParametersSchema>;
}

export interface PlanningDocument {
  /** The placement grid every Instance origin sits on. */
  grid: number;
  cellTerminalInstanceIds: Set<string>;
  externalSubcircuitDefinitions: readonly ExternalSubcircuitDefinition[];
  instances: SnapshotInstance[];
  /**
   * Parts placed by earlier actions of the list, for later ones to name
   * (#1515): their pins as the catalog gives them, with no geometry yet.
   */
  listed: SnapshotInstance[];
  nets: {
    id: string;
    name: string | null;
    scope: string;
    powerDomain: string;
    terminals: { instanceId: string; pinName: string }[];
    routeIds: string[];
    junctionIds: string[];
  }[];
  unnamedNetIdByExportedName?: (name: string) => string | undefined;
  routes: {
    id: string;
    netId: string;
    legs: { id: string }[];
    polyline: { x: number; y: number }[] | null;
  }[];
  junctions: {
    id: string;
    netId: string;
    position: { x: number; y: number };
  }[];
  annotations: readonly Annotation[];
  noConnects: {
    id: string;
    endpoint: { instanceId: string; pinName: string };
  }[];
  drafting: { object: Record<string, unknown>; id: string }[];
  /** Kept current as the list's couple-inductors and deletes compile. */
  inductorCouplings: InductorCoupling[];
}

/**
 * Lightweight planning projection of a live SchematicDocument (#2892).
 * Avoids diagnostics, canonical JSON hashing, Zod re-parsing, and eager pin or
 * polyline geometry across untouched objects while matching Snapshot planning.
 */
export function buildPlanningDocument(options: {
  project?: CircuitProject | undefined;
  document: SchematicDocument;
  resolver: SymbolResolver;
}): PlanningDocument {
  const { document, resolver } = options;
  const cellTerminalInstanceIds = new Set<string>();
  const cellPinNameByInstanceId = new Map<string, string>();
  for (const terminal of document.netlist?.terminals ?? []) {
    for (const instanceId of terminal.interfaceInstanceIds) {
      cellTerminalInstanceIds.add(instanceId);
      if (!cellPinNameByInstanceId.has(instanceId)) {
        cellPinNameByInstanceId.set(instanceId, terminal.name);
      }
    }
  }

  const extraPinsByInstanceId = new Map<string, string[]>();
  const terminalsByBaseNetId = new Map<
    string,
    { instanceId: string; pinName: string }[]
  >();
  for (const net of document.nets) {
    terminalsByBaseNetId.set(net.id, [...net.terminals]);
    for (const terminal of net.terminals) {
      let bucket = extraPinsByInstanceId.get(terminal.instanceId);
      if (!bucket) {
        bucket = [];
        extraPinsByInstanceId.set(terminal.instanceId, bucket);
      }
      bucket.push(terminal.pinName);
    }
  }

  const routeIdsByBaseNetId = new Map<string, string[]>();
  for (const route of document.routes) {
    const members = route.members ?? [route];
    const seen = new Set<string>();
    for (const member of members) {
      if (seen.has(member.netId)) continue;
      seen.add(member.netId);
      let bucket = routeIdsByBaseNetId.get(member.netId);
      if (!bucket) {
        bucket = [];
        routeIdsByBaseNetId.set(member.netId, bucket);
      }
      bucket.push(route.id);
    }
  }

  const junctionIdsByBaseNetId = new Map<string, string[]>();
  for (const junction of document.junctions) {
    const members = junction.members ?? [junction];
    const seen = new Set<string>();
    for (const member of members) {
      if (seen.has(member.netId)) continue;
      seen.add(member.netId);
      let bucket = junctionIdsByBaseNetId.get(member.netId);
      if (!bucket) {
        bucket = [];
        junctionIdsByBaseNetId.set(member.netId, bucket);
      }
      bucket.push(junction.id);
    }
  }

  const logicalNets = resolveDocumentLogicalNets(document);
  let routingGeometry: ResolvedDocumentRoutingGeometry | undefined;
  const getRoutingGeometry = (): ResolvedDocumentRoutingGeometry => {
    routingGeometry ??= resolveDocumentRoutingGeometry(document, resolver);
    return routingGeometry;
  };

  const instances: SnapshotInstance[] = [...document.instances]
    .sort((left, right) => left.id.localeCompare(right.id, "en"))
    .map((instance) => {
      let cachedPins: SnapshotInstance["pins"] | undefined;
      const cellPinName = cellPinNameByInstanceId.get(instance.id);
      const binding = instance.netlist?.binding;
      const snapshotBinding =
        binding?.kind === "model"
          ? {
              kind: binding.kind,
              deviceClass: binding.deviceClass,
              name: binding.name,
            }
          : binding;
      return {
        id: instance.id,
        reference: instance.reference ?? null,
        ...(cellPinName !== undefined ? { cellPinName } : {}),
        symbolId: instance.symbolId,
        placed: instance.placement !== null,
        position: instance.placement?.position,
        orientation: instance.placement
          ? {
              rotation: instance.placement.rotation,
              mirror: instance.placement.mirror,
            }
          : undefined,
        get pins(): SnapshotInstance["pins"] {
          if (cachedPins) return cachedPins;
          const resolved = resolver.resolve(
            instance.symbolId,
            instance.symbolVariantId,
          );
          const pinByName = new Map<string, SymbolPin | undefined>(
            (resolved?.definition.pins ?? []).map((pin) => [pin.name, pin]),
          );
          for (const extra of extraPinsByInstanceId.get(instance.id) ?? []) {
            if (!pinByName.has(extra)) pinByName.set(extra, undefined);
          }
          cachedPins = [...pinByName.entries()]
            .sort(([left], [right]) => left.localeCompare(right, "en"))
            .map(([name, pin]) => {
              const drawnName = pin?.presentation.displayName;
              let resolvedConn:
                | {
                    contactPoint: { x: number; y: number };
                    gridLanding: { x: number; y: number };
                  }
                | null
                | undefined;
              return {
                name,
                ...(drawnName && drawnName !== name ? { drawnName } : {}),
                get connection() {
                  if (resolvedConn !== undefined) return resolvedConn;
                  const conn = resolveEndpointConnection(document, resolver, {
                    kind: "terminal",
                    instanceId: instance.id,
                    pinName: name,
                  });
                  resolvedConn = conn
                    ? {
                        contactPoint: { ...conn.contactPoint },
                        gridLanding: { ...conn.gridLanding },
                      }
                    : null;
                  return resolvedConn;
                },
              };
            });
          return cachedPins;
        },
        ...(instance.signalFlowParameters
          ? { signalFlowParameters: instance.signalFlowParameters }
          : {}),
        ...(instance.netlist
          ? {
              netlist: {
                ...(snapshotBinding
                  ? { binding: snapshotBinding as Record<string, unknown> }
                  : {}),
                parameters: Object.fromEntries(
                  Object.entries(instance.netlist.parameters).sort(
                    ([left], [right]) => left.localeCompare(right, "en"),
                  ),
                ),
                ...(instance.importProvenance?.terminalMapping
                  ? {
                      terminalMapping: [
                        ...instance.importProvenance.terminalMapping,
                      ]
                        .sort(
                          (left, right) =>
                            left.sourcePosition - right.sourcePosition,
                        )
                        .map((terminal) => ({ ...terminal })),
                    }
                  : {}),
              },
            }
          : {}),
      };
    });

  const nets = [...logicalNets.groups].map((net) => {
    const terminals: { instanceId: string; pinName: string }[] = [];
    const routeIdSet = new Set<string>();
    const junctionIdSet = new Set<string>();
    for (const baseId of net.baseNetIds) {
      for (const terminal of terminalsByBaseNetId.get(baseId) ?? []) {
        terminals.push(terminal);
      }
      for (const routeId of routeIdsByBaseNetId.get(baseId) ?? []) {
        routeIdSet.add(routeId);
      }
      for (const junctionId of junctionIdsByBaseNetId.get(baseId) ?? []) {
        junctionIdSet.add(junctionId);
      }
    }
    terminals.sort(
      (left, right) =>
        left.instanceId.localeCompare(right.instanceId, "en") ||
        left.pinName.localeCompare(right.pinName, "en"),
    );
    return {
      id: net.id,
      name: net.name ?? null,
      scope: net.scope ?? "local",
      powerDomain: net.powerDomain,
      terminals,
      routeIds: [...routeIdSet].sort((left, right) =>
        left.localeCompare(right, "en"),
      ),
      junctionIds: [...junctionIdSet].sort((left, right) =>
        left.localeCompare(right, "en"),
      ),
    };
  });

  const routes = [...document.routes]
    .sort((left, right) => left.id.localeCompare(right.id, "en"))
    .map((route) => {
      let cachedPolyline: { x: number; y: number }[] | null | undefined;
      return {
        id: route.id,
        netId: logicalNets.byBaseNetId.get(route.netId)?.id ?? route.netId,
        legs: route.legs.map((leg) => ({ id: leg.id })),
        get polyline() {
          if (cachedPolyline !== undefined) return cachedPolyline;
          const geometry = getRoutingGeometry().routes.get(route.id);
          cachedPolyline = geometry ? [...geometry.centerline] : null;
          return cachedPolyline;
        },
      };
    });

  return {
    grid: document.presentation.grid,
    cellTerminalInstanceIds,
    externalSubcircuitDefinitions:
      options.project?.externalSubcircuitDefinitions ?? [],
    instances,
    listed: [],
    nets,
    routes,
    junctions: [...document.junctions]
      .sort((left, right) => left.id.localeCompare(right.id, "en"))
      .map((junction) => ({
        id: junction.id,
        netId:
          logicalNets.byBaseNetId.get(junction.netId)?.id ?? junction.netId,
        position: junction.position,
      })),
    annotations: [...document.annotations].sort((left, right) =>
      left.id.localeCompare(right.id, "en"),
    ),
    noConnects: [...document.noConnects]
      .sort((left, right) => left.id.localeCompare(right.id, "en"))
      .map((noConnect) => ({
        id: noConnect.id,
        endpoint: noConnect.endpoint,
      })),
    drafting: [...(document.drafting?.objects ?? [])]
      .sort((left, right) => left.id.localeCompare(right.id, "en"))
      .map((object) => ({
        object: object as unknown as Record<string, unknown>,
        id: object.id,
      })),
    inductorCouplings: (document.inductorCouplings ?? []).map((coupling) => ({
      id: coupling.id,
      name: coupling.name,
      members: [
        {
          instanceId: coupling.members[0].instanceId,
          dotPin: coupling.members[0].dotPin,
        },
        {
          instanceId: coupling.members[1].instanceId,
          dotPin: coupling.members[1].dotPin,
        },
      ],
      k: coupling.k,
      ...(coupling.arrow === false ? { arrow: false as const } : {}),
    })),
  };
}

export function resolvedDocumentFromSnapshot(
  snapshot: AgentSessionSnapshot,
): PlanningDocument {
  const document = snapshot.document;
  return {
    grid: document.presentation.grid,
    cellTerminalInstanceIds: new Set(
      (document.cellInterface?.terminals ?? []).flatMap(
        (terminal) => terminal.interfaceInstanceIds,
      ),
    ),
    externalSubcircuitDefinitions:
      snapshot.project.externalSubcircuitDefinitions ?? [],
    instances: document.instances.map((instance) => ({
      id: instance.id,
      reference: instance.reference,
      ...(instance.cellTerminal
        ? { cellPinName: instance.cellTerminal.name }
        : {}),
      symbolId: instance.symbolId,
      placed: instance.placement !== null,
      position: instance.placement?.position,
      orientation: instance.placement
        ? {
            rotation: instance.placement.rotation,
            mirror: instance.placement.mirror,
          }
        : undefined,
      pins: instance.pins.map((pin) => ({
        name: pin.name,
        ...(pin.drawnName ? { drawnName: pin.drawnName } : {}),
        connection: pin.connection,
      })),
      ...(instance.signalFlowParameters
        ? { signalFlowParameters: instance.signalFlowParameters }
        : {}),
      ...(instance.netlist
        ? {
            netlist: {
              ...(instance.netlist.binding
                ? {
                    binding: instance.netlist.binding as Record<
                      string,
                      unknown
                    >,
                  }
                : {}),
              parameters: instance.netlist.parameters,
              ...(instance.netlist.terminalMapping
                ? { terminalMapping: instance.netlist.terminalMapping }
                : {}),
            },
          }
        : {}),
    })),
    listed: [],
    nets: document.nets.map((net) => ({
      id: net.id,
      name: net.name,
      scope: net.scope,
      powerDomain: net.powerDomain,
      terminals: net.terminals,
      routeIds: net.routeIds,
      junctionIds: net.junctionIds,
    })),
    routes: document.routes.map((route) => ({
      id: route.id,
      netId: route.netId,
      legs: route.legs.map((leg) => ({ id: leg.id })),
      polyline: route.polyline,
    })),
    junctions: document.junctions.map((junction) => ({
      id: junction.id,
      netId: junction.netId,
      position: junction.position,
    })),
    annotations: document.annotations,
    noConnects: document.noConnects.map((noConnect) => ({
      id: noConnect.id,
      endpoint: noConnect.endpoint,
    })),
    drafting: document.drafting.objects.map((entry) => ({
      object: entry.object as unknown as Record<string, unknown>,
      id: entry.object.id,
    })),
    inductorCouplings: (document.inductorCouplings ?? []).map((coupling) => ({
      id: coupling.id,
      name: coupling.name,
      members: [
        {
          instanceId: coupling.members[0].instanceId,
          dotPin: coupling.members[0].dotPin,
        },
        {
          instanceId: coupling.members[1].instanceId,
          dotPin: coupling.members[1].dotPin,
        },
      ],
      k: coupling.k,
      ...(coupling.arrow === false ? { arrow: false as const } : {}),
    })),
  };
}
