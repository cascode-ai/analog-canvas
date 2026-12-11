import type { SchematicEdit } from "@icm/edit-engine";
import {
  hasExplicitMosBulkRoute,
  mosBulkKind,
  namesGroundSupply,
  namesNegativeSupply,
  pdkSubstrateDefaultNet,
  resolveDocumentLogicalNets,
  resolveEndpointConnection,
} from "@icm/derived";
import { reviewedExternalDefinitionBinding } from "@icm/devices";
import {
  isSinglePinMarkerSymbol,
  routeEnd,
  type CircuitProject,
  type Instance,
  type SchematicDocument,
} from "@icm/model";
import { drawnPinNames, type SymbolResolver } from "@icm/symbols";

/** The Project's external definitions, where a part's PDK wrapper is read. */
type Definitions = Pick<CircuitProject, "externalSubcircuitDefinitions">;

/** Which body default a drawn power rail settles: NMOS for a negative- or ground-named rail, else PMOS. */
export function powerRailBodyDomain(netName: string): "ground" | "vdd" {
  return namesNegativeSupply(netName) || namesGroundSupply(netName)
    ? "ground"
    : "vdd";
}

/**
 * Which body default a placed supply marker settles: Ground and a Named
 * Ground (VSS, AGND) the NMOS body's; VDD Power the PMOS body's unless it
 * names a negative supply (VSS, VEE, VNEG, AVSS, DVSS, PVSS), which sits on
 * the NMOS body domain instead.
 */
export function supplyMarkerBodyDomain(
  symbolId: string,
  name?: string,
): "ground" | "vdd" | undefined {
  if (symbolId === "ground" || symbolId === "named-ground") return "ground";
  if (symbolId !== "vdd-port") return undefined;
  return name ? powerRailBodyDomain(name) : "vdd";
}

/** Project `mosBulkDefaults` with one domain assigned to `netId`. */
export function withMosBulkDefault(
  defaults: SchematicDocument["mosBulkDefaults"],
  domain: "ground" | "vdd",
  netId: string,
): NonNullable<SchematicDocument["mosBulkDefaults"]> {
  return domain === "ground"
    ? { ...defaults, nmosNetId: netId }
    : { ...defaults, pmosNetId: netId };
}

/**
 * An explicit supply placement chooses a cell default only once.  The caller
 * supplies the just-authored Net ID; this helper never discovers a supply by
 * name or power role, so AVDD-first and VDD-first remain equally deliberate.
 */
export function planInitialMosBulkDefault(
  document: SchematicDocument,
  domain: "ground" | "vdd",
  netId: string,
  precedingEdits: readonly SchematicEdit[] = [],
): readonly SchematicEdit[] {
  // A placement batch has not committed yet. Project only this small authored
  // setting from its preceding edits; do not re-run a transaction per device.
  const field = domain === "ground" ? "nmosNetId" : "pmosNetId";
  let current = document.mosBulkDefaults?.[field];
  for (const edit of precedingEdits) {
    if (edit.kind === "set_mos_bulk_defaults" && edit[field] !== undefined)
      current = edit[field] ?? undefined;
  }
  if (domain === "ground") {
    return current
      ? []
      : [
          { kind: "set_mos_bulk_defaults", nmosNetId: netId },
          { kind: "reconcile_mos_bulk" },
        ];
  }
  return current
    ? []
    : [
        { kind: "set_mos_bulk_defaults", pmosNetId: netId },
        { kind: "reconcile_mos_bulk" },
      ];
}

/**
 * Reconfigure only bodies that were materialized from the previous cell
 * default. Explicit B wiring and No Connect remain untouched. The NMOS
 * default also settles the p-substrate (#1530): the hidden substrate
 * terminals that followed the old one move with it, and one set to another
 * Net stays.
 */
export function planMosBulkDefaultUpdate(
  project: Definitions,
  document: SchematicDocument,
  kind: "nmos" | "pmos",
  netId: string | null,
): readonly SchematicEdit[] {
  const clearEdits: SchematicEdit[] = document.instances.flatMap((instance) =>
    mosBulkKind(instance) === kind &&
    instance.mosBulkBinding?.origin === "cell-default"
      ? [{ kind: "clear_mos_bulk_default", instanceId: instance.id }]
      : [],
  );
  const setDefault: SchematicEdit =
    kind === "nmos"
      ? { kind: "set_mos_bulk_defaults", nmosNetId: netId }
      : { kind: "set_mos_bulk_defaults", pmosNetId: netId };
  return [
    ...clearEdits,
    setDefault,
    ...(kind === "nmos" ? planSubstrateMoves(project, document, netId) : []),
    ...(netId ? [{ kind: "reconcile_mos_bulk" } as const] : []),
  ];
}

/** The pins a part's reviewed PDK wrapper ties to the p-substrate. */
function hiddenSubstratePins(
  project: Definitions,
  instance: Instance,
): string[] {
  const binding = instance.netlist?.binding;
  if (binding?.kind !== "external-subcircuit") return [];
  const definition = project.externalSubcircuitDefinitions.find(
    (item) => item.id === binding.definitionId,
  );
  const reviewed = reviewedExternalDefinitionBinding(
    definition,
    instance.symbolId,
  );
  return (reviewed?.terminals ?? []).flatMap((terminal) =>
    terminal.interaction === "property" && terminal.role === "substrate"
      ? [terminal.pinName]
      : [],
  );
}

/**
 * The hidden substrate terminals that followed the Cell's substrate default
 * move to the one the new NMOS default makes, where the Process would bind
 * them now. Both are read by the Process's own rule, so a Cell with none set
 * moves those on its negative rail or ground. A terminal on the old NMOS
 * default followed it too: beside a negative rail, ground as the default
 * puts new substrates on the rail, yet one bound before the rail was drawn
 * is on ground, and this is how the warning about it is answered.
 */
function planSubstrateMoves(
  project: Definitions,
  document: SchematicDocument,
  netId: string | null,
): SchematicEdit[] {
  const logical = resolveDocumentLogicalNets(document);
  const logicalId = (id: string) => logical.byBaseNetId.get(id)?.id ?? id;
  const to = pdkSubstrateDefaultNet(document, logical, netId);
  if (!to) return [];
  const followed = new Set(
    [
      pdkSubstrateDefaultNet(document, logical)?.id,
      document.mosBulkDefaults?.nmosNetId,
    ].flatMap((id) =>
      id && document.nets.some((net) => net.id === id) ? [logicalId(id)] : [],
    ),
  );
  followed.delete(logicalId(to.id));
  if (!followed.size) return [];
  return document.instances.flatMap((instance) =>
    hiddenSubstratePins(project, instance).flatMap(
      (pinName): SchematicEdit[] => {
        const net = document.nets.find((item) =>
          item.terminals.some(
            (terminal) =>
              terminal.instanceId === instance.id &&
              terminal.pinName === pinName,
          ),
        );
        return net && followed.has(logicalId(net.id))
          ? [
              {
                kind: "set_property_terminal_net",
                instanceId: instance.id,
                pinName,
                netId: to.id,
              },
            ]
          : [];
      },
    ),
  );
}

function samePoint(
  left: { x: number; y: number },
  right: { x: number; y: number },
): boolean {
  return left.x === right.x && left.y === right.y;
}

/**
 * When a single-pin marker (ground, supply marker, or Cell Pin) is placed at
 * the landing of a MOS instance's body pin B, detach B from its Cell default
 * without shorting the Cell default Net, and bind hidden 3-terminal B pins to
 * the marker's Net (#2882).
 */
export function planMarkerMosBodyContactEdits(
  document: SchematicDocument,
  resolver: SymbolResolver,
  marker: Instance,
  markerNetId: string | undefined,
  precedingEdits: readonly SchematicEdit[] = [],
): { preludeEdits: SchematicEdit[]; postEdits: SchematicEdit[] } {
  if (!marker.placement || !isSinglePinMarkerSymbol(marker.symbolId))
    return { preludeEdits: [], postEdits: [] };
  const markerSymbol = resolver.resolve(
    marker.symbolId,
    marker.symbolVariantId,
  );
  const markerPin = markerSymbol?.definition.pins[0]?.name;
  if (!markerPin) return { preludeEdits: [], postEdits: [] };

  const removedIds = new Set(
    precedingEdits.flatMap((edit) =>
      edit.kind === "remove_instance" ? [edit.instanceId] : [],
    ),
  );
  const byId = new Map<string, Instance>();
  for (const instance of document.instances) {
    if (!removedIds.has(instance.id)) byId.set(instance.id, instance);
  }
  for (const edit of precedingEdits) {
    if (edit.kind === "add_instance") byId.set(edit.instance.id, edit.instance);
    if (edit.kind === "remove_instance") byId.delete(edit.instanceId);
  }
  byId.set(marker.id, marker);
  const overlay: SchematicDocument = {
    ...document,
    instances: [...byId.values()],
  };
  const markerConnection = resolveEndpointConnection(overlay, resolver, {
    kind: "terminal",
    instanceId: marker.id,
    pinName: markerPin,
  });
  if (!markerConnection) return { preludeEdits: [], postEdits: [] };

  const preludeEdits: SchematicEdit[] = [];
  const postEdits: SchematicEdit[] = [];
  for (const candidate of overlay.instances) {
    if (
      candidate.id === marker.id ||
      !candidate.placement ||
      !mosBulkKind(candidate)
    )
      continue;
    const mosSymbol = resolver.resolve(
      candidate.symbolId,
      candidate.symbolVariantId,
    );
    if (!mosSymbol || !drawnPinNames(mosSymbol).includes("B")) continue;
    const bConnection = resolveEndpointConnection(overlay, resolver, {
      kind: "terminal",
      instanceId: candidate.id,
      pinName: "B",
    });
    if (
      !bConnection ||
      (!samePoint(markerConnection.contactPoint, bConnection.gridLanding) &&
        !samePoint(markerConnection.contactPoint, bConnection.contactPoint))
    )
      continue;

    const hasBodyGeometry =
      document.routes.some((route) =>
        [route.start, routeEnd(route)].some(
          (endpoint) =>
            endpoint.kind === "terminal" &&
            endpoint.instanceId === candidate.id &&
            endpoint.pinName === "B",
        ),
      ) ||
      document.noConnects.some(
        (item) =>
          item.endpoint.instanceId === candidate.id &&
          item.endpoint.pinName === "B",
      );

    if (mosSymbol.variant?.hiddenPinNames.includes("B")) {
      if (hasBodyGeometry || !markerNetId) continue;
      if (
        candidate.mosBulkBinding?.origin === "instance-override" &&
        candidate.mosBulkBinding.netId === markerNetId
      )
        continue;
      postEdits.push({
        kind: "set_property_terminal_net",
        instanceId: candidate.id,
        pinName: "B",
        netId: markerNetId,
      });
    } else if (
      candidate.mosBulkBinding &&
      !hasExplicitMosBulkRoute(document, candidate.id)
    ) {
      preludeEdits.push({
        kind: "clear_mos_bulk_default",
        instanceId: candidate.id,
      });
    }
  }
  return { preludeEdits, postEdits };
}
