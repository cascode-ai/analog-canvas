import type {
  ExpectedElectricalEffect,
  PowerRailLabelEnd,
  SchematicEdit,
} from "@icm/edit-engine";
import {
  freePowerRailLabel,
  planPowerRailPinContacts,
  planSupplyTerminalEdge,
  powerRailLabelPlacement,
} from "@icm/edit-engine";
import {
  createLabelClearanceContext,
  endpointKey,
  findRouteSegmentsAtPoint,
  resolveMosBulkConnection,
  resolveDocumentLogicalNets,
  resolveDocumentRoutingGeometry,
} from "@icm/derived";
import {
  deriveStableId,
  foldNetName,
  labelTextDocument,
  routeEnd,
  supplyLabelFormat,
  type Annotation,
  type CircuitProject,
  type Point,
  type SchematicDocument,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

import {
  planInitialMosBulkDefault,
  powerRailBodyDomain,
  withMosBulkDefault,
} from "./mos-bulk-defaults";

export interface VddRailConstruction {
  instanceId: string;
  start: Point;
  end: Point;
  netId?: string;
  netName?: string;
  scope?: "local" | "global";
  /** An existing free label of the supply for the rail to take over. */
  labelId?: string;
  labelEnd?: PowerRailLabelEnd;
}

export type VddRailPlan =
  | {
      ok: true;
      netId: string;
      edits: readonly SchematicEdit[];
      /**
       * Joins explicitly requested by the rail gesture: wire endpoints and
       * visible pins resting anywhere along its span.
       */
      expectedElectricalEffect?: ExpectedElectricalEffect;
    }
  | { ok: false; message: string };

/** Whether `point` lies on the straight span between `from` and `to`. */
function pointOnRailSpan(point: Point, from: Point, to: Point): boolean {
  const withinX =
    point.x >= Math.min(from.x, to.x) && point.x <= Math.max(from.x, to.x);
  const withinY =
    point.y >= Math.min(from.y, to.y) && point.y <= Math.max(from.y, to.y);
  const onLine =
    (to.x - from.x) * (point.y - from.y) ===
    (to.y - from.y) * (point.x - from.x);
  return onLine && withinX && withinY;
}

/**
 * The Net merges a drawn rail performs, declared from geometry.
 *
 * An END resting on a conductor connects to it, exactly as a pin dropped on a
 * wire does, and the relation is symmetric: it holds whether the rail's own
 * end lands on an existing wire, or an existing wire's end lands on the span
 * of the new rail — the ordinary "bus across the tops of several wires"
 * drawing. Both directions are collected here.
 *
 * What is never collected is a CROSSING: two conductors meeting at an
 * interior point of both, where the picture cannot say whether a connection
 * was meant. That is why this looks only at endpoints — the rail's two ends,
 * and the existing endpoints resting on the rail — and never at interior
 * intersections. Without the declaration the operation reads as "preserve"
 * and the routing gate refuses the very connection the gesture asked for.
 */
function railEndpointMergeEffect(
  document: SchematicDocument,
  resolver: SymbolResolver,
  construction: { start: Point; end: Point },
  junctionIds: { startJunctionId: string; endJunctionId: string },
): ExpectedElectricalEffect | undefined {
  const geometry = resolveDocumentRoutingGeometry(document, resolver);
  const railKeys = [
    endpointKey({ kind: "junction", junctionId: junctionIds.startJunctionId }),
    endpointKey({ kind: "junction", junctionId: junctionIds.endJunctionId }),
  ];
  // Direction one: a rail end comes to rest on an existing conductor.
  const groups = (
    [
      [construction.start, junctionIds.startJunctionId],
      [construction.end, junctionIds.endJunctionId],
    ] as const
  ).flatMap(([point, junctionId]) => {
    const partners = findRouteSegmentsAtPoint(geometry, point).flatMap(
      (address) => {
        const route = document.routes.find(
          (candidate) => candidate.id === address.routeId,
        );
        return route
          ? [endpointKey(route.start), endpointKey(routeEnd(route))]
          : [];
      },
    );
    return partners.length > 0
      ? [[endpointKey({ kind: "junction", junctionId }), ...new Set(partners)]]
      : [];
  });
  // Direction two: an existing endpoint comes to rest on the rail's span.
  for (const junction of document.junctions) {
    if (
      !pointOnRailSpan(junction.position, construction.start, construction.end)
    )
      continue;
    groups.push([
      endpointKey({ kind: "junction", junctionId: junction.id }),
      ...railKeys,
    ]);
  }
  return groups.length > 0
    ? { kind: "merge", endpointGroups: groups }
    : undefined;
}

const GROUND_RAIL_NAMES = new Set(["0", "GND", "GROUND"].map(foldNetName));

/**
 * Constrain a snapped pointer to one straight Power Rail axis. The dominant
 * delta selects the axis and ties retain the established horizontal gesture.
 * Preview and commit must both use this one projection.
 */
export function constrainedPowerRailEndpoint(
  start: Point,
  pointer: Point,
): Point {
  const dx = pointer.x - start.x;
  const dy = pointer.y - start.y;
  return Math.abs(dx) >= Math.abs(dy)
    ? { x: pointer.x, y: start.y }
    : { x: start.x, y: pointer.y };
}

/**
 * Persist the visual VDD rail as an ordinary editable Route rather than as a
 * stretchable Symbol. The explicitly tagged Net is the electrical authority;
 * its route anchors and rail own all visible geometry.
 */
export function constructVddRailEdits({
  instanceId,
  start,
  end,
  netId,
  netName = "VDD",
  scope = "local",
  labelId,
  labelEnd,
}: VddRailConstruction): SchematicEdit[] {
  const key = instanceId.toLowerCase();
  const targetNetId = netId ?? `net-power-${key}`;
  const startJunctionId = `junction-${key}-start`;
  const endJunctionId = `junction-${key}-end`;
  return [
    {
      kind: "add_power_rail",
      netId: targetNetId,
      routeId: `route-${key}-rail`,
      startJunctionId,
      endJunctionId,
      labelId: labelId ?? `label-${instanceId}`,
      ...(labelEnd ? { labelEnd } : {}),
      netName,
      scope,
      powerDomain: "vdd",
      start,
      end,
    },
  ];
}

/** Select a rail end using the visual diagnostics' text and obstacle geometry. */
export function clearPowerRailLabelEnd(
  document: SchematicDocument,
  resolver: SymbolResolver,
  start: Point,
  end: Point,
  name: string,
): PowerRailLabelEnd {
  const preferred = powerRailLabelPlacement(start, end).side;
  const alternate = preferred === "start" ? "end" : "start";
  const context = createLabelClearanceContext(document, resolver);
  const content =
    supplyLabelFormat(name) ?? labelTextDocument(name, document.presentation);
  for (const side of [preferred, alternate] as const) {
    const placement = powerRailLabelPlacement(start, end, side);
    const label: Annotation = {
      id: "power-rail-label-preview",
      kind: "power-label",
      content,
      anchor: { kind: "free", position: placement.position },
      alignment: placement.alignment,
      rotation: 0,
      locked: false,
    };
    if (context.clearAt(label) && !context.conflicts(label).length) return side;
  }
  return preferred;
}

/** Resolve a named supply before constructing its visual rail. */
export function planVddRailEdits(
  document: SchematicDocument,
  construction: VddRailConstruction,
  resolver?: SymbolResolver,
): VddRailPlan {
  const netName = construction.netName?.trim() || "VDD";
  // A rail is a supply. Named as ground it would be a second Net beside the
  // ground symbols' 0, and the netlist would read as two grounds (#2429).
  if (GROUND_RAIL_NAMES.has(foldNetName(netName)))
    return {
      ok: false,
      message: `A Power Rail is a supply; ${netName} is ground, drawn with ground symbols (a named rail would be a Net apart from them)`,
    };
  const requested = construction.netId
    ? document.nets.find((net) => net.id === construction.netId)
    : undefined;
  const requestedLogical = requested
    ? resolveDocumentLogicalNets(document).byBaseNetId.get(requested.id)
    : undefined;
  if (
    requestedLogical?.name &&
    foldNetName(requestedLogical.name) !== foldNetName(netName)
  ) {
    return {
      ok: false,
      message: `Power rail target ${requestedLogical.name} does not match ${netName}`,
    };
  }
  const target = requested;
  if (
    construction.scope &&
    requestedLogical?.scope &&
    construction.scope !== requestedLogical.scope
  ) {
    return {
      ok: false,
      message: `Cannot add ${construction.scope} Power Rail "${netName}": Cell already has a ${requestedLogical.scope} Net named "${requestedLogical.name ?? netName}"`,
    };
  }
  const scope = requestedLogical?.scope ?? construction.scope ?? "local";
  // A label a reset or clear left for this supply goes on the new rail, and
  // with it the supply's Net, rather than a second label beside it (#1410).
  const free = freePowerRailLabel(document, {
    netName,
    scope,
    ...(requested ? { netId: requested.id } : {}),
  });
  if (
    target &&
    requestedLogical?.powerDomain !== "none" &&
    requestedLogical?.powerDomain !== "vdd"
  ) {
    return {
      ok: false,
      message: `Power rail target ${netName} has incompatible role ${requestedLogical?.powerDomain}`,
    };
  }
  const netId =
    target?.id ??
    free?.netId ??
    `net-power-${construction.instanceId.toLowerCase()}`;
  const key = construction.instanceId.toLowerCase();
  const mergeEffect = resolver
    ? railEndpointMergeEffect(document, resolver, construction, {
        startJunctionId: `junction-${key}-start`,
        endJunctionId: `junction-${key}-end`,
      })
    : undefined;
  const pinContacts = resolver
    ? planPowerRailPinContacts(document, resolver, [
        {
          routeId: `route-${key}-rail`,
          netId,
          start: construction.start,
          end: construction.end,
          endpoints: [
            { kind: "junction", junctionId: `junction-${key}-start` },
            { kind: "junction", junctionId: `junction-${key}-end` },
          ],
        },
      ])
    : { edits: [], endpointGroups: [] };
  const bodyDomain = powerRailBodyDomain(netName);
  const bulkDefaultEdits = planInitialMosBulkDefault(
    document,
    bodyDomain,
    netId,
  );
  // The first rail also assigns the Cell's MOS body default (PMOS for a
  // positive supply, NMOS for a negative-named rail such as VSS/VEE). That
  // authored connection is part of this same gesture even when the rail is
  // drawn away from existing conductors. Without a merge declaration the
  // routing gate mistakes the newly materialized B terminals for an
  // accidental rewire.
  const bulkContactGroups = bulkDefaultEdits.length
    ? (() => {
        const projected: SchematicDocument = {
          ...document,
          nets: document.nets.some((net) => net.id === netId)
            ? document.nets
            : [...document.nets, { id: netId, terminals: [] }],
          mosBulkDefaults: withMosBulkDefault(
            document.mosBulkDefaults,
            bodyDomain,
            netId,
          ),
        };
        const railKey = endpointKey({
          kind: "junction",
          junctionId: `junction-${key}-start`,
        });
        return document.instances.flatMap((instance) => {
          const resolution = resolveMosBulkConnection(projected, instance);
          return resolution?.status === "cell-default" &&
            !resolution.materialized &&
            resolution.net.id === netId
            ? [
                [
                  endpointKey({
                    kind: "terminal",
                    instanceId: instance.id,
                    pinName: "B",
                  }),
                  railKey,
                ],
              ]
            : [];
        });
      })()
    : [];
  const endpointGroups = [
    ...(mergeEffect?.kind === "merge" ? mergeEffect.endpointGroups : []),
    ...pinContacts.endpointGroups,
    ...bulkContactGroups,
  ];
  return {
    ok: true,
    netId,
    ...(endpointGroups.length
      ? { expectedElectricalEffect: { kind: "merge" as const, endpointGroups } }
      : {}),
    edits: [
      ...constructVddRailEdits({
        ...construction,
        netId,
        netName,
        scope,
        ...(free ? { labelId: free.id } : {}),
      }),
      ...pinContacts.edits,
      ...bulkDefaultEdits,
    ],
  };
}

/**
 * A local rail adds its Cell's VDD Pin itself. In a Cell no parent has
 * placed yet, that Pin goes on top of the block, as a VDD Port's does
 * (#1257), so a parent's rail reaches it straight down.
 */
export function railSupplyPinEdits(
  project: CircuitProject,
  document: SchematicDocument,
  plan: Extract<VddRailPlan, { ok: true }>,
): SchematicEdit[] {
  const rail = plan.edits.find((edit) => edit.kind === "add_power_rail");
  if (rail?.kind !== "add_power_rail" || rail.scope !== "local") return [];
  const terminalId = deriveStableId(
    "cell-terminal",
    document.id,
    "power-rail",
    rail.labelId,
  );
  // A rail taking a kept label over keeps that label's Pin where it is.
  if (
    document.netlist?.terminals.some((terminal) => terminal.id === terminalId)
  )
    return [];
  return [
    ...planSupplyTerminalEdge(project, document.id, [
      { id: terminalId, name: rail.netName, vddPower: true },
    ]),
  ];
}
