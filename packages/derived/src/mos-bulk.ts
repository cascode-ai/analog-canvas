import { deviceDescriptor } from "@icm/devices";
import type {
  Instance,
  Net,
  RouteBranch,
  RouteEndpoint,
  SchematicDocument,
} from "@icm/model";
import {
  foldNetName,
  namesGroundSupply,
  namesNegativeSupply,
  routeEnd,
  isFrozenSnapshot,
} from "@icm/model";
import { registerDocumentCache } from "./document-caches.js";
import { groupedBy } from "./grouped-by.js";
import {
  resolveCommittedDocumentLogicalNets,
  type ResolvedDocumentLogicalNets,
  type ResolvedLogicalNet,
} from "./logical-net.js";
import { supplyMarkerForSymbol, type SupplyDomain } from "./supply-marker.js";

export { namesGroundSupply, namesNegativeSupply };

export type MosBulkKind = "nmos" | "pmos";
export type MosBulkResolution =
  | {
      status:
        "explicit" | "cell-default" | "instance-override" | "supply-default";
      instance: Instance;
      net: Net;
      materialized: boolean;
    }
  | {
      status: "no-connect" | "unresolved";
      instance: Instance;
      net: undefined;
      materialized: false;
    };

export function mosBulkKind(instance: Instance): MosBulkKind | undefined {
  return deviceDescriptor(instance.symbolId)?.mosBulkClass;
}

function isResolvedMosBulkTerminal(
  endpoint: RouteEndpoint,
  instance: Instance | undefined,
): endpoint is Extract<RouteEndpoint, { kind: "terminal" }> {
  return (
    endpoint.kind === "terminal" &&
    endpoint.pinName === "B" &&
    Boolean(instance && mosBulkKind(instance))
  );
}

interface BulkRouteIndex {
  instances: Map<string, Instance>;
  routes: Map<string, RouteBranch>;
  atContact: Map<string, RouteBranch[]>;
  explicit: Set<string>;
  families: Map<string, MosBulkRouteFamily | undefined>;
}
const bulkRouteIndexes = registerDocumentCache(
  new WeakMap<SchematicDocument, BulkRouteIndex>(),
);

const bodyNetsByMembership = new WeakMap<readonly Net[], Map<string, Net>>();
const supplyMarkerInstances = new WeakMap<readonly Instance[], Instance[]>();

function supplyMarkerCandidates(instances: Instance[]): readonly Instance[] {
  if (!isFrozenSnapshot(instances)) return instances;
  let markers = supplyMarkerInstances.get(instances);
  if (!markers) {
    markers = instances.filter((instance) =>
      supplyMarkerForSymbol(instance.symbolId),
    );
    supplyMarkerInstances.set(instances, markers);
  }
  return markers;
}

/** First physical B membership in document order, including legacy duplicates. */
function indexMosBodyNets(nets: readonly Net[]): Map<string, Net> {
  const cached = bodyNetsByMembership.get(nets);
  if (cached) return cached;
  const bodies = new Map<string, Net>();
  for (const net of nets) {
    for (const terminal of net.terminals) {
      if (terminal.pinName === "B" && !bodies.has(terminal.instanceId))
        bodies.set(terminal.instanceId, net);
    }
  }
  if (isFrozenSnapshot(nets)) bodyNetsByMembership.set(nets, bodies);
  return bodies;
}

function connectedMosBodyNet(document: SchematicDocument, instanceId: string) {
  if (isFrozenSnapshot(document.nets))
    return indexMosBodyNets(document.nets).get(instanceId);
  return document.nets.find((net) =>
    net.terminals.some(
      (terminal) =>
        terminal.instanceId === instanceId && terminal.pinName === "B",
    ),
  );
}

/** A nonmember cannot have an explicit body. Build the membership index only
 * when a synchronous endpoint read actually encounters a hidden body pin. */
export function readMosBulkVisibility(
  document: SchematicDocument,
  logicalNets: ResolvedDocumentLogicalNets,
): (instance: Instance) => boolean {
  let bodies: Map<string, Net> | undefined;
  return (instance) => {
    bodies ??= indexMosBodyNets(document.nets);
    return (
      bodies.has(instance.id) &&
      mosBulkShouldBeVisible(document, instance, logicalNets)
    );
  };
}

function bulkContactKeys(index: BulkRouteIndex, route: RouteBranch): string[] {
  return [route.start, routeEnd(route)].flatMap((endpoint) => {
    if (endpoint.kind === "junction")
      return [`junction:${endpoint.junctionId}`];
    const instance = index.instances.get(endpoint.instanceId);
    return isResolvedMosBulkTerminal(endpoint, instance)
      ? [`terminal:${endpoint.instanceId}:B`]
      : [];
  });
}

function bulkRouteIndex(document: SchematicDocument): BulkRouteIndex {
  const immutable = isFrozenSnapshot(document);
  const cached = immutable ? bulkRouteIndexes.get(document) : undefined;
  if (cached) return cached;
  const index: BulkRouteIndex = {
    instances: new Map(),
    routes: new Map(),
    atContact: new Map(),
    explicit: new Set(),
    families: new Map(),
  };
  for (const instance of document.instances)
    if (!index.instances.has(instance.id))
      index.instances.set(instance.id, instance);
  for (const route of document.routes) {
    index.routes.set(route.id, route);
    if (route.presentation !== "bulk-dashed") continue;
    for (const key of bulkContactKeys(index, route)) {
      const incident = index.atContact.get(key) ?? [];
      incident.push(route);
      index.atContact.set(key, incident);
    }
    for (const endpoint of [route.start, routeEnd(route)]) {
      const instance =
        endpoint.kind === "terminal"
          ? index.instances.get(endpoint.instanceId)
          : undefined;
      if (isResolvedMosBulkTerminal(endpoint, instance))
        index.explicit.add(endpoint.instanceId);
    }
  }
  if (immutable) bulkRouteIndexes.set(document, index);
  return index;
}

/**
 * The letter `B` is overloaded by SPICE symbols: it is MOS bulk but BJT base.
 * Keep that distinction at the semantic boundary so presentation and editing
 * code never turn an ordinary BJT base wire into a MOS bulk route.
 */
export function isMosBulkTerminal(
  document: SchematicDocument,
  endpoint: RouteEndpoint,
): boolean {
  if (endpoint.kind !== "terminal" || endpoint.pinName !== "B") return false;
  const instance = isFrozenSnapshot(document)
    ? bulkRouteIndex(document).instances.get(endpoint.instanceId)
    : document.instances.find(
        (candidate) => candidate.id === endpoint.instanceId,
      );
  return isResolvedMosBulkTerminal(endpoint, instance);
}

export interface MosBulkRouteFamily {
  routeIds: string[];
  instanceIds: string[];
}

/**
 * Resolve every dashed segment in the connected visual path that originates
 * at one or more MOS B terminals. Route splitting can move the B terminal off
 * the selected segment, so direct terminal incidence is not a sufficient
 * family test.
 */
export function deriveMosBulkRouteFamily(
  document: SchematicDocument,
  seedRoute: RouteBranch,
): MosBulkRouteFamily | undefined {
  if (seedRoute.presentation !== "bulk-dashed") return undefined;
  const index = bulkRouteIndex(document);
  const owned = index.routes.get(seedRoute.id) === seedRoute;
  if (owned && index.families.has(seedRoute.id)) {
    const family = index.families.get(seedRoute.id);
    return family
      ? { routeIds: [...family.routeIds], instanceIds: [...family.instanceIds] }
      : undefined;
  }
  const routeIds = new Set([seedRoute.id]);
  const contactKeys = new Set<string>();
  const pending = bulkContactKeys(index, seedRoute);
  for (let i = 0; i < pending.length; i++) {
    const key = pending[i]!;
    if (contactKeys.has(key)) continue;
    contactKeys.add(key);
    for (const route of index.atContact.get(key) ?? []) {
      if (routeIds.has(route.id)) continue;
      routeIds.add(route.id);
      pending.push(...bulkContactKeys(index, route));
    }
  }
  const familyRoutes = document.routes.filter((route) =>
    routeIds.has(route.id),
  );
  const instanceIds = new Set(
    familyRoutes.flatMap((route) =>
      [route.start, routeEnd(route)].flatMap((endpoint) => {
        const instance =
          endpoint.kind === "terminal"
            ? index.instances.get(endpoint.instanceId)
            : undefined;
        return isResolvedMosBulkTerminal(endpoint, instance)
          ? [endpoint.instanceId]
          : [];
      }),
    ),
  );
  const family =
    instanceIds.size === 0
      ? undefined
      : {
          routeIds: [...routeIds].sort((left, right) =>
            left.localeCompare(right, "en"),
          ),
          instanceIds: [...instanceIds].sort((left, right) =>
            left.localeCompare(right, "en"),
          ),
        };
  if (owned) for (const id of routeIds) index.families.set(id, family);
  return family
    ? { routeIds: [...family.routeIds], instanceIds: [...family.instanceIds] }
    : undefined;
}

export function hasExplicitMosBulkRoute(
  document: SchematicDocument,
  instanceId: string,
): boolean {
  if (isFrozenSnapshot(document))
    return bulkRouteIndex(document).explicit.has(instanceId);
  return document.routes.some(
    (route) =>
      route.presentation === "bulk-dashed" &&
      [route.start, routeEnd(route)].some(
        (endpoint) =>
          endpoint.kind === "terminal" &&
          endpoint.instanceId === instanceId &&
          endpoint.pinName === "B" &&
          isMosBulkTerminal(document, endpoint),
      ),
  );
}

/** A dashed Route is meaningful only when it belongs to a MOS bulk family. */
export function isMosBulkRoute(
  document: SchematicDocument,
  route: RouteBranch,
): boolean {
  return deriveMosBulkRouteFamily(document, route) !== undefined;
}

/**
 * The Cell's one Net in a supply domain, or nothing.
 *
 * "The supply the author drew" is an explicit classification, never a guess:
 * a placed `ground` or `vdd-port` marker, a name claim that says which power
 * domain a Net belongs to, or a unique formal VSS/VDD Cell Port. The formal
 * interface is an authored supply declaration; an ordinary Net name hint is
 * not. Nothing here guesses from an internal Net's spelling or nearby wire.
 *
 * Several candidates (AVDD beside DVDD, AGND beside DGND) is a question for
 * the author rather than a vote, so the answer is then nothing and whoever
 * asked has to be told to name one. A marker nobody wired yet names no Net,
 * so it neither answers nor competes.
 */
export function drawnSupplyNet(
  document: SchematicDocument,
  domain: SupplyDomain,
  logicalNets?: ResolvedDocumentLogicalNets,
): Net | undefined {
  const drawn = drawnSupplyNets(document, domain, logicalNets);
  return drawn.nets.length === 1 && !drawn.contradictory
    ? drawn.nets[0]
    : undefined;
}

/**
 * Every supply the author drew in a domain, by Logical-Net ID: the candidates
 * {@link drawnSupplyNet} weighs, under the same classification. Where that
 * asks for the one supply, this answers whether a Net is a supply at all, so
 * a Cell with two positive supplies has both here.
 */
export function drawnSupplyLogicalNetIds(
  document: SchematicDocument,
  domain: SupplyDomain,
  logicalNets?: ResolvedDocumentLogicalNets,
): ReadonlySet<string> {
  return new Set(drawnSupplyNets(document, domain, logicalNets).logicalNetIds);
}

/**
 * The Cell's one drawn negative supply, or nothing (#1530). A negative rail
 * is drawn with the same supply marker as VDD, so its domain says only that
 * it is a supply; which one sits below ground is a voltage the drawing does
 * not hold. The name the author gave that drawn supply does: VEE, or VSS
 * and VNEG on a supply marker rather than ground. An internal Net's name
 * still decides nothing, and two such supplies are a question, not a vote.
 */
export function drawnNegativeSupplyNet(
  document: SchematicDocument,
  logicalNets?: ResolvedDocumentLogicalNets,
): Net | undefined {
  const resolved = logicalNets ?? resolveCommittedDocumentLogicalNets(document);
  const drawn = drawnSupplyNets(document, "vdd", resolved, "all-vdd-role");
  const negative = drawn.nets.filter((_net, index) =>
    namesNegativeSupply(
      resolved.byId.get(drawn.logicalNetIds[index]!)?.name ?? "",
    ),
  );
  return negative.length === 1 ? negative[0] : undefined;
}

/**
 * The Net the Process binds a hidden PDK substrate terminal to (#1530): an
 * NPN's S, a poly resistor's or varactor's B, an inductor's SUB. The PDK
 * ties them to the p-substrate, the node the NMOS bodies sit on, which
 * belongs on the lowest supply. A Cell that draws one negative supply puts
 * it there while its NMOS body default is unset or ground, as a Cell's first
 * ground marker sets it; an NMOS default on another Net (VSUB) names it; else
 * it is ground. Undefined when the Cell has none of these. `nmosNetId` asks
 * under another NMOS body default (`null` for none), as a change of that
 * default does before it commits.
 */
export function pdkSubstrateDefaultNet(
  document: SchematicDocument,
  logicalNets?: ResolvedDocumentLogicalNets,
  nmosNetId: string | null = document.mosBulkDefaults?.nmosNetId ?? null,
): Net | undefined {
  const resolved = logicalNets ?? resolveCommittedDocumentLogicalNets(document);
  const configured = nmosNetId
    ? document.nets.find((net) => net.id === nmosNetId)
    : undefined;
  const negative = drawnNegativeSupplyNet(document, resolved);
  if (
    negative &&
    (!configured ||
      drawnSupplyLogicalNetIds(document, "ground", resolved).has(
        resolved.byBaseNetId.get(configured.id)?.id ?? configured.id,
      ))
  )
    return negative;
  if (configured) return configured;
  const groundId = [...resolved.byBaseNetId].find(
    ([, net]) => net.powerDomain === "ground",
  )?.[0];
  return document.nets.find((net) => net.id === groundId);
}

/**
 * Candidate Nets for a block's or called Cell's Auto supply (#2805):
 * 1) when `preferredName` is given, the unique Net of that name;
 * 2) the unique drawn supply of the domain (for `VSS`, a single drawn negative
 *    rail beside mid-rail node `0`, or a single named return rail when no node
 *    `0` is drawn);
 * 3) with none drawn, the unique Net named `VDD` / `VSS`.
 */
export function cellSupplyCandidates(
  document: SchematicDocument,
  rail: "VDD" | "VSS",
  logicalNets = resolveCommittedDocumentLogicalNets(document),
  preferredName?: string,
) {
  if (preferredName) {
    const named = logicalNets.groups.filter(
      (group) =>
        group.name && foldNetName(group.name) === foldNetName(preferredName),
    );
    if (named.length) {
      const ids = new Set(named.map((group) => group.baseNetIds[0]));
      const nets = document.nets.filter((net) => ids.has(net.id));
      return {
        nets,
        logicalNetIds: named.map((group) => group.id),
        contradictory: named.length > 1,
        selected: named.length === 1 ? nets[0] : undefined,
      };
    }
  }
  const drawn =
    rail === "VSS"
      ? drawnSupplyNets(document, "ground", logicalNets, "cell-return")
      : drawnSupplyNets(document, "vdd", logicalNets);
  if (rail === "VSS" && drawn.nets.length === 2 && !drawn.contradictory) {
    const negative = drawnNegativeSupplyNet(document, logicalNets);
    const negativeGroupId = negative
      ? (logicalNets.byBaseNetId.get(negative.id)?.id ?? negative.id)
      : undefined;
    const groundZeroGroupIds = new Set(
      document.instances.flatMap((instance) => {
        if (instance.symbolId !== "ground") return [];
        const net = document.nets.find((candidate) =>
          candidate.terminals.some(
            (terminal) =>
              terminal.instanceId === instance.id && terminal.pinName === "0",
          ),
        );
        return net ? [logicalNets.byBaseNetId.get(net.id)?.id ?? net.id] : [];
      }),
    );
    const isNodeZero = (groupId: string) => {
      const group = logicalNets.byId.get(groupId);
      if (group?.powerDomain === "ground") return group.name === "0";
      return !group?.name && groundZeroGroupIds.has(groupId);
    };
    if (
      negative &&
      negativeGroupId !== undefined &&
      drawn.logicalNetIds.includes(negativeGroupId) &&
      drawn.logicalNetIds.every(
        (id) => id === negativeGroupId || isNodeZero(id),
      )
    ) {
      return {
        nets: [negative],
        logicalNetIds: [negativeGroupId],
        contradictory: false,
        selected: negative,
      };
    }
  }
  if (drawn.nets.length > 0 || drawn.contradictory) {
    return {
      ...drawn,
      selected:
        drawn.nets.length === 1 && !drawn.contradictory
          ? drawn.nets[0]
          : undefined,
    };
  }
  const conventional = conventionalSupplyNet(
    document,
    rail === "VSS" ? "nmos" : "pmos",
    logicalNets,
  );
  if (conventional) {
    const groupId =
      logicalNets.byBaseNetId.get(conventional.id)?.id ?? conventional.id;
    return {
      nets: [conventional],
      logicalNetIds: [groupId],
      contradictory: false,
      selected: conventional,
    };
  }
  return {
    nets: [],
    logicalNetIds: [],
    contradictory: false,
    selected: undefined,
  };
}

type DrawnSupplyMode = "domain" | "all-vdd-role" | "cell-return";

function drawnSupplyNets(
  document: SchematicDocument,
  domain: SupplyDomain,
  logicalNets?: ResolvedDocumentLogicalNets,
  mode: DrawnSupplyMode = "domain",
): { nets: Net[]; logicalNetIds: string[]; contradictory: boolean } {
  const resolved = logicalNets ?? resolveCommittedDocumentLogicalNets(document);
  const vddMarkersByGroup = new Map<
    string,
    { positive: boolean; negative: boolean }
  >();
  const markerNetByInstanceId = new Map<string, Net>();
  for (const instance of supplyMarkerCandidates(document.instances)) {
    const marker = supplyMarkerForSymbol(instance.symbolId);
    if (!marker) continue;
    const net = document.nets.find((candidate) =>
      candidate.terminals.some(
        (terminal) =>
          terminal.instanceId === instance.id &&
          terminal.pinName === marker.pinName,
      ),
    );
    if (!net) continue;
    markerNetByInstanceId.set(instance.id, net);
    if (marker.domain !== "vdd") continue;
    const groupId = resolved.byBaseNetId.get(net.id)?.id ?? net.id;
    const flags = vddMarkersByGroup.get(groupId) ?? {
      positive: false,
      negative: false,
    };
    if (marker.polarity === "negative") flags.negative = true;
    else flags.positive = true;
    vddMarkersByGroup.set(groupId, flags);
  }
  const isNegativeOrReturnSupply = (netId: string) => {
    const group = resolved.byBaseNetId.get(netId);
    if (
      group?.name &&
      (namesNegativeSupply(group.name) || namesGroundSupply(group.name))
    )
      return true;
    const flags = vddMarkersByGroup.get(group?.id ?? netId);
    return Boolean(flags?.negative && !flags.positive);
  };
  const candidates = new Map<string, Net>();
  let contradictory = false;
  const addCandidate = (netId: string) => {
    const group = resolved.byBaseNetId.get(netId);
    if (
      domain === "vdd" &&
      mode === "domain" &&
      isNegativeOrReturnSupply(netId)
    )
      return;
    if (group && group.powerDomain !== "none" && group.powerDomain !== domain) {
      if (!(
        domain === "ground" &&
        group.powerDomain === "vdd" &&
        isNegativeOrReturnSupply(netId)
      )) {
        contradictory = true;
        return;
      }
    }
    const [first] = [...(group?.baseNetIds ?? [netId])].sort((left, right) =>
      left.localeCompare(right, "en"),
    );
    const net = document.nets.find((item) => item.id === first);
    if (net) candidates.set(group?.id ?? net.id, net);
  };
  // A caller that already holds this Document's Logical Nets passes them: the
  // fallback below runs once per MOS instance without one, and resolved the
  // whole Document every time.
  for (const group of resolved.groups) {
    if (
      group.powerDomain !== domain &&
      !(
        mode === "cell-return" &&
        group.powerDomain === "vdd" &&
        group.baseNetIds[0] &&
        isNegativeOrReturnSupply(group.baseNetIds[0])
      )
    )
      continue;
    if (group.baseNetIds[0]) addCandidate(group.baseNetIds[0]);
  }
  const formalName = domain === "ground" ? "vss" : "vdd";
  for (const terminal of document.netlist?.terminals ?? [])
    if (foldNetName(terminal.name) === formalName) addCandidate(terminal.netId);
  // A wired marker remains an independent declaration when another Port or
  // claim exists; a disagreement must not silently select either supply.
  for (const instance of supplyMarkerCandidates(document.instances)) {
    const marker = supplyMarkerForSymbol(instance.symbolId);
    const net = markerNetByInstanceId.get(instance.id);
    if (
      net &&
      (marker?.domain === domain ||
        (mode === "cell-return" &&
          marker?.domain === "vdd" &&
          isNegativeOrReturnSupply(net.id)))
    )
      addCandidate(net.id);
  }
  return {
    nets: [...candidates.values()],
    logicalNetIds: [...candidates.keys()],
    contradictory,
  };
}

/**
 * The Net a MOS body follows when nobody has said otherwise: an unambiguous
 * drawn supply or formal VSS/VDD Cell Port. The answer needs no per-Cell
 * setting and survives copy/paste into a Cell with the same supply authority.
 */
export function supplyDefaultMosBulkNet(
  document: SchematicDocument,
  kind: MosBulkKind,
  logicalNets?: ResolvedDocumentLogicalNets,
): Net | undefined {
  return drawnSupplyNet(
    document,
    kind === "nmos" ? "ground" : "vdd",
    logicalNets,
  );
}

/** The name to introduce when an export has no conventional supply Net. */
export function generatedMosSupplyName(kind: MosBulkKind): "VDD" | "0" {
  return kind === "nmos" ? "0" : "VDD";
}

/** The existing supply a netlist uses when it has to settle an implicit body. */
export function conventionalSupplyNet(
  document: SchematicDocument,
  kind: MosBulkKind,
  logicalNets = resolveCommittedDocumentLogicalNets(document),
): Net | undefined {
  const drawn = supplyDefaultMosBulkNet(document, kind, logicalNets);
  if (drawn) return drawn;
  const name = kind === "nmos" ? "VSS" : "VDD";
  const matching = logicalNets.groups.filter(
    (group) => group.name?.toUpperCase() === name,
  );
  const [match] = matching;
  if (!match || matching.length !== 1 || match.conflicts.length) return;
  return document.nets.find((net) => match.baseNetIds.includes(net.id));
}

export function configuredMosBulkNet(
  document: SchematicDocument,
  kind: MosBulkKind,
): Net | undefined {
  const id = configuredBulkNetId(document, kind);
  return id ? document.nets.find((net) => net.id === id) : undefined;
}

/** The Net a body with no connection of its own resolves to, if any. */
export function mosBulkPolicyNet(
  document: SchematicDocument,
  kind: MosBulkKind,
  logicalNets?: ResolvedDocumentLogicalNets,
): Net | undefined {
  return (
    configuredMosBulkNet(document, kind) ??
    supplyDefaultMosBulkNet(document, kind, logicalNets)
  );
}

function configuredBulkNetId(document: SchematicDocument, kind: MosBulkKind) {
  return kind === "nmos"
    ? document.mosBulkDefaults?.nmosNetId
    : document.mosBulkDefaults?.pmosNetId;
}

function createMosBulkRead(
  document: SchematicDocument,
  logicalNets?: ResolvedDocumentLogicalNets,
) {
  const supplies = new Map<MosBulkKind, Net | undefined>();
  const defaults = new Map<MosBulkKind, Net | undefined>();
  const sourceIdsByNet = new Map<string, ReadonlySet<string>>();
  let routes: BulkRouteIndex | undefined;
  let wiredNets: Set<string> | undefined;
  let evidenceByNet:
    | ReadonlyMap<
        string,
        readonly SchematicDocument["connectivityEvidence"][number][]
      >
    | undefined;
  const evidenceFor = (netId: string) => {
    evidenceByNet ??= groupedBy(
      document.connectivityEvidence,
      (item) => item.netId,
    );
    return evidenceByNet.get(netId) ?? [];
  };
  return {
    bodyNets: indexMosBodyNets(document.nets),
    unconnectedBodies: new Set(
      document.noConnects.flatMap(({ endpoint }) =>
        endpoint.kind === "terminal" && endpoint.pinName === "B"
          ? [endpoint.instanceId]
          : [],
      ),
    ),
    defaultSupply(kind: MosBulkKind) {
      if (!supplies.has(kind))
        supplies.set(
          kind,
          supplyDefaultMosBulkNet(document, kind, logicalNets),
        );
      return supplies.get(kind);
    },
    configuredNet(kind: MosBulkKind) {
      if (!defaults.has(kind)) {
        const id = configuredBulkNetId(document, kind);
        defaults.set(
          kind,
          id ? document.nets.find((net) => net.id === id) : undefined,
        );
      }
      return defaults.get(kind);
    },
    hasExplicitRoute(instanceId: string) {
      return (routes ??= bulkRouteIndex(document)).explicit.has(instanceId);
    },
    instance(instanceId: string) {
      return (routes ??= bulkRouteIndex(document)).instances.get(instanceId);
    },
    hasGeometryOrCellTerminal(netId: string) {
      wiredNets ??= new Set([
        ...document.routes.map((route) => route.netId),
        ...document.junctions.map((junction) => junction.netId),
        ...(document.netlist?.terminals ?? []).map(
          (terminal) => terminal.netId,
        ),
      ]);
      return wiredNets.has(netId);
    },
    evidence: evidenceFor,
    sourceIds(netId: string) {
      let ids = sourceIdsByNet.get(netId);
      if (!ids) {
        ids = spiceSourceIds(evidenceFor(netId));
        sourceIdsByNet.set(netId, ids);
      }
      return ids;
    },
  };
}

type MosBulkRead = ReturnType<typeof createMosBulkRead>;

/** One synchronous read of all body connections. A new pass observes the
 * current Cell even when a transaction has edited a draft at the same revision. */
export function readMosBulkConnections(
  document: SchematicDocument,
  logicalNets: ResolvedDocumentLogicalNets,
): (instance: Instance) => MosBulkResolution | undefined {
  const read = createMosBulkRead(document, logicalNets);
  return (instance) =>
    resolveInstanceBody(document, instance, logicalNets, read);
}

/** Identify the bodies the Edit Engine may reconcile on this insertion snapshot. */
export function mosBulkReconciliationCandidates(
  document: SchematicDocument,
  instances: readonly Instance[],
  logicalNets?: ResolvedDocumentLogicalNets,
): string[] {
  let read: MosBulkRead | undefined;
  const detachedByKind = {
    nmos: new Map<Net, boolean>(),
    pmos: new Map<Net, boolean>(),
  };
  return instances.flatMap((instance) => {
    const kind = mosBulkKind(instance);
    if (!kind) return [];
    const configuredId = configuredBulkNetId(document, kind);
    if (!configuredId && !instance.mosBulkBinding) return [];
    const current = (read ??= createMosBulkRead(document, logicalNets));
    if (current.hasExplicitRoute(instance.id))
      return instance.mosBulkBinding ? [instance.id] : [];
    if (!configuredId) return [];

    const resolution = resolveInstanceBody(
      document,
      instance,
      logicalNets,
      current,
    );
    if (resolution?.status === "cell-default" && !resolution.materialized)
      return [instance.id];
    if (resolution?.status !== "explicit" || !resolution.materialized)
      return [];
    if (resolution.net.id === configuredId) return [instance.id];
    const detached = detachedByKind[kind];
    if (!detached.has(resolution.net)) {
      detached.set(
        resolution.net,
        Boolean(
          detachedBulkDefault(
            document,
            resolution.net,
            current.configuredNet(kind),
            current,
          ),
        ),
      );
    }
    return detached.get(resolution.net) ? [instance.id] : [];
  });
}

/**
 * Single authority for MOS body intent. Net membership remains the electrical
 * truth; this function only explains where that truth came from: explicit B
 * wiring, a configured Cell default, or — when the Cell configures nothing —
 * an authored supply marker or formal VSS/VDD Port. MOS polarity never creates
 * a supply Net, and the fallback stays silent when those authorities disagree.
 */
export function resolveMosBulkConnection(
  document: SchematicDocument,
  instanceOrId: Instance | string,
  logicalNets?: ResolvedDocumentLogicalNets,
): MosBulkResolution | undefined {
  const instance =
    typeof instanceOrId === "string"
      ? document.instances.find((candidate) => candidate.id === instanceOrId)
      : instanceOrId;
  return instance && resolveInstanceBody(document, instance, logicalNets);
}

function resolveInstanceBody(
  document: SchematicDocument,
  instance: Instance,
  logicalNets?: ResolvedDocumentLogicalNets,
  read?: MosBulkRead,
): MosBulkResolution | undefined {
  const kind = mosBulkKind(instance);
  if (!kind) return undefined;

  const connectedNet = read
    ? read.bodyNets.get(instance.id)
    : connectedMosBodyNet(document, instance.id);
  // A body alone on the Net its own policy binding named, with no geometry,
  // no name and no Cell terminal, is what a paste or a deleted supply marker
  // left behind — not a connection anybody drew. Reading it as one strands
  // the body on a node nothing else reaches: the netlist writes that node
  // once and a matched pair ends up with one body on ground and the other on
  // nothing. Reclaim it here the way reconciliation does on an edit.
  if (connectedNet && !isStrandedBulk(document, instance, connectedNet, read)) {
    const explicit = read
      ? read.hasExplicitRoute(instance.id)
      : hasExplicitMosBulkRoute(document, instance.id);
    const origin = explicit ? undefined : instance.mosBulkBinding;
    return {
      status: origin?.netId === connectedNet.id ? origin.origin : "explicit",
      instance,
      net: connectedNet,
      materialized: true,
    };
  }

  if (
    read
      ? read.unconnectedBodies.has(instance.id)
      : document.noConnects.some(
          (item) =>
            item.endpoint.kind === "terminal" &&
            item.endpoint.instanceId === instance.id &&
            item.endpoint.pinName === "B",
        )
  ) {
    return {
      status: "no-connect",
      instance,
      net: undefined,
      materialized: false,
    };
  }

  // Imported/source-bound MOS instances must already carry the fourth SPICE
  // node. Never repair missing source data by guessing a body connection.
  if (instance.sourceRef || instance.importProvenance) {
    return {
      status: "unresolved",
      instance,
      net: undefined,
      materialized: false,
    };
  }

  const configuredId = configuredBulkNetId(document, kind);
  const configured = read
    ? read.configuredNet(kind)
    : configuredId
      ? document.nets.find((net) => net.id === configuredId)
      : undefined;
  if (configured) {
    return {
      status: "cell-default",
      instance,
      net: configured,
      materialized: false,
    };
  }

  const supply = read
    ? read.defaultSupply(kind)
    : supplyDefaultMosBulkNet(document, kind, logicalNets);
  if (supply) {
    return {
      status: "supply-default",
      instance,
      net: supply,
      materialized: false,
    };
  }

  return {
    status: "unresolved",
    instance,
    net: undefined,
    materialized: false,
  };
}

/**
 * Where a netlist projection put a MOS body that has no Net: on the Cell's
 * MOS body default (an imported part with no fourth node takes it), or, with
 * none set, on the conventional VDD or ground.
 */
export type PlacedMosBody = "cell-default" | "conventional";

export type MosBulkExportConnection =
  | MosBulkResolution
  | { status: "export-default"; net: Net }
  | { status: "generated-supply"; net: undefined; name: "VDD" | "0" };

/** Include the read-only netlist fallback when the drawing leaves B unresolved. */
export function resolveMosBulkExportConnection(
  document: SchematicDocument,
  instance: Instance,
  logicalNets?: ResolvedDocumentLogicalNets,
): MosBulkExportConnection | undefined {
  const authored = resolveMosBulkConnection(document, instance, logicalNets);
  if (authored?.status !== "unresolved") return authored;
  const kind = mosBulkKind(instance);
  if (!kind) return;
  const configured = configuredMosBulkNet(document, kind);
  if (configured) {
    return {
      status: "cell-default",
      instance,
      net: configured,
      materialized: false,
    };
  }
  const net = conventionalSupplyNet(document, kind, logicalNets);
  return net
    ? { status: "export-default", net }
    : {
        status: "generated-supply",
        net: undefined,
        name: generatedMosSupplyName(kind),
      };
}

/**
 * The bodies a netlist projection of a Document placed, by instance ID. In
 * the projected Document such a body is a member of that Net and reads as
 * wired; this says it was not.
 */
export type PlacedMosBodies = ReadonlyMap<string, PlacedMosBody>;

/** A MOS whose default body is one supply while its source is on another. */
export interface MosBodyOffSourceSupply {
  instance: Instance;
  /**
   * How the body came to its supply: a default, never a drawn wire.
   * `conventional`: it has no Net, and the netlist gave it the conventional
   * VDD or ground.
   */
  status: "instance-override" | "supply-default" | PlacedMosBody;
  /** The supply the body follows. */
  bodyNet: Net;
  /** The other supply of the same domain, which the source is on. */
  sourceNet: Net;
}

/**
 * The MOS whose body follows a default onto one supply while its source is on
 * another supply of the same domain: a PMOS on a Cell's second positive
 * supply, whose body the Cell's PMOS default put on the first. A level
 * shifter's VDDH devices with their bodies on VDDL are forward-biased when
 * VDDH is the higher supply. Which one is higher is a voltage the drawing does
 * not hold, so this names the question rather than a fault; a body wired
 * explicitly has been answered and is not listed. A supply is what
 * {@link drawnSupplyLogicalNetIds} classifies as one, the same reading a body
 * default takes, so a source on an internal node is never compared.
 *
 * Two supplies of a domain are also why a body can have no default at all:
 * the netlist then gives it the conventional VDD or ground, which may be
 * neither of the two, or the one its source is not on. Given the bodies a
 * netlist projection of this Document placed, those are compared too, the
 * body on whatever Net the projection chose.
 */
export function mosBodiesOffSourceSupply(
  document: SchematicDocument,
  logicalNets?: ResolvedDocumentLogicalNets,
  placedBodies?: PlacedMosBodies,
): MosBodyOffSourceSupply[] {
  const resolved = logicalNets ?? resolveCommittedDocumentLogicalNets(document);
  const supplies = new Map<SupplyDomain, ReadonlySet<string>>();
  const suppliesOf = (domain: SupplyDomain) => {
    let found = supplies.get(domain);
    if (!found) {
      found = drawnSupplyLogicalNetIds(document, domain, resolved);
      supplies.set(domain, found);
    }
    return found;
  };
  // A copied or older marker can lack its name claim, and so stand on a Net
  // of its own; it still names its supply, as the netlist writes it. Two
  // ground markers are one ground, never two supplies to choose between.
  const supplyName = (group: ResolvedLogicalNet) => {
    if (group.name) return foldNetName(group.name);
    for (const instance of document.instances) {
      const marker = supplyMarkerForSymbol(instance.symbolId);
      if (
        marker &&
        document.nets.some(
          (net) =>
            group.baseNetIds.includes(net.id) &&
            net.terminals.some(
              (terminal) =>
                terminal.instanceId === instance.id &&
                terminal.pinName === marker.pinName,
            ),
        )
      )
        return foldNetName(marker.name);
    }
    return undefined;
  };
  return document.instances.flatMap((instance) => {
    const kind = mosBulkKind(instance);
    if (!kind) return [];
    // A body and a source on two supplies of one domain need two to be on;
    // most Cells have one, and then no body is looked up at all.
    const domain = suppliesOf(kind === "nmos" ? "ground" : "vdd");
    if (domain.size < 2) return [];
    const resolution = resolveMosBulkConnection(document, instance, resolved);
    if (!resolution?.net) return [];
    const status = placedBodies?.get(instance.id) ?? resolution.status;
    if (status === "explicit") return [];
    const sourceNet = document.nets.find((net) =>
      net.terminals.some(
        (terminal) =>
          terminal.instanceId === instance.id && terminal.pinName === "S",
      ),
    );
    if (!sourceNet) return [];
    const body = resolved.byBaseNetId.get(resolution.net.id);
    const source = resolved.byBaseNetId.get(sourceNet.id);
    if (!body || !source || body.id === source.id) return [];
    // The conventional supply is the netlist's choice: a Net named VDD or
    // VSS, drawn as a supply or only labelled, or one it adds. The source
    // still has to be on a supply the author drew.
    if (!domain.has(source.id)) return [];
    if (status !== "conventional" && !domain.has(body.id)) return [];
    const bodyName = supplyName(body);
    return bodyName === undefined || bodyName !== supplyName(source)
      ? [{ instance, status, bodyNet: resolution.net, sourceNet }]
      : [];
  });
}

/**
 * The Net a MOS body sits on when that membership is only residue: this one
 * body is its only terminal, and it owns no geometry, claims no name and
 * carries no Cell terminal, so it is not a conductor anybody authored and the
 * netlist could only reject it as a dead end. Copy/paste materialized Cell
 * policy into such a Net, deleting the supply marker that named it or cutting
 * the rail a pasted body sat on leaves the body stranded there, out of reach
 * of the Cell default it should follow. A body bias Net shared by several
 * bodies is a connection, never residue; so is an imported fourth node.
 */
export function strandedMosBulkNet(
  document: SchematicDocument,
  instanceOrId: Instance | string,
): Net | undefined {
  const instance =
    typeof instanceOrId === "string"
      ? document.instances.find((candidate) => candidate.id === instanceOrId)
      : instanceOrId;
  if (!instance || !mosBulkKind(instance)) return undefined;
  const net = connectedMosBodyNet(document, instance.id);
  return net && isStrandedBulk(document, instance, net) ? net : undefined;
}

function hasBulkNetGeometryOrCellTerminal(
  document: SchematicDocument,
  netId: string,
  read?: MosBulkRead,
): boolean {
  return read
    ? read.hasGeometryOrCellTerminal(netId)
    : document.routes.some((route) => route.netId === netId) ||
        document.junctions.some((junction) => junction.netId === netId) ||
        (document.netlist?.terminals ?? []).some(
          (terminal) => terminal.netId === netId,
        );
}

function bulkNetEvidence(
  document: SchematicDocument,
  netId: string,
  read?: MosBulkRead,
) {
  return read
    ? read.evidence(netId)
    : document.connectivityEvidence.filter(
        (evidence) => evidence.netId === netId,
      );
}

function spiceSourceIds(
  evidence: readonly SchematicDocument["connectivityEvidence"][number][],
) {
  return new Set(
    evidence.flatMap((item) =>
      item.kind === "spice-source" ? [item.sourceNetId] : [],
    ),
  );
}

function isStrandedBulk(
  document: SchematicDocument,
  instance: Instance,
  net: Net,
  read?: MosBulkRead,
): boolean {
  const binding = instance.mosBulkBinding;
  const [terminal] = net.terminals;
  const lone =
    net.terminals.length === 1 &&
    terminal?.instanceId === instance.id &&
    terminal.pinName === "B" &&
    !hasBulkNetGeometryOrCellTerminal(document, net.id, read) &&
    (read
      ? read.evidence(net.id).length === 0
      : !document.connectivityEvidence.some((item) => item.netId === net.id));
  if (!lone) return false;
  // Older supply-default bindings preserve their explicit membership.
  if (binding)
    return binding.origin !== "supply-default" && binding.netId === net.id;
  // An unbound body is residue only when a default would take it elsewhere.
  // An imported body keeps its fourth node: source data is never repaired.
  const kind = mosBulkKind(instance);
  if (!kind || instance.sourceRef || instance.importProvenance) return false;
  const policy = read
    ? (read.configuredNet(kind) ?? read.defaultSupply(kind))
    : mosBulkPolicyNet(document, kind);
  return policy !== undefined && policy.id !== net.id;
}

/**
 * Recognize the narrow legacy failure produced when an imported source Net was
 * physically split around hidden body terminals. SPICE source Evidence is
 * provenance, never electrical union; it is used here only as repair evidence
 * when the detached Net contains MOS B terminals and no authored geometry.
 */
export function resolveDetachedMosBulkDefault(
  document: SchematicDocument,
  instanceOrId: Instance | string,
): Net | undefined {
  const instance =
    typeof instanceOrId === "string"
      ? document.instances.find((candidate) => candidate.id === instanceOrId)
      : instanceOrId;
  const kind = instance ? mosBulkKind(instance) : undefined;
  if (!instance || !kind) return undefined;
  const configuredId = configuredBulkNetId(document, kind);
  const configured = configuredId
    ? document.nets.find((net) => net.id === configuredId)
    : undefined;
  return detachedBulkDefault(
    document,
    connectedMosBodyNet(document, instance.id),
    configured,
  );
}

function detachedBulkDefault(
  document: SchematicDocument,
  connected: Net | undefined,
  configured: Net | undefined,
  read?: MosBulkRead,
): Net | undefined {
  if (
    !configured ||
    !connected ||
    connected.id === configured.id ||
    connected.terminals.length === 0 ||
    connected.terminals.some((terminal) => {
      if (terminal.pinName !== "B") return true;
      const peer = read
        ? read.instance(terminal.instanceId)
        : document.instances.find(
            (instance) => instance.id === terminal.instanceId,
          );
      return !peer || !mosBulkKind(peer);
    }) ||
    hasBulkNetGeometryOrCellTerminal(document, connected.id, read)
  ) {
    return undefined;
  }
  const evidence = bulkNetEvidence(document, connected.id, read);
  if (evidence.some((item) => item.kind === "name-claim")) return undefined;
  const configuredSources = read
    ? read.sourceIds(configured.id)
    : spiceSourceIds(bulkNetEvidence(document, configured.id));
  return evidence.some(
    (item) =>
      item.kind === "spice-source" && configuredSources.has(item.sourceNetId),
  )
    ? configured
    : undefined;
}

export function mosBulkShouldBeVisible(
  document: SchematicDocument,
  instanceOrId: Instance | string,
  logicalNets?: ResolvedDocumentLogicalNets,
): boolean {
  const resolution = resolveMosBulkConnection(
    document,
    instanceOrId,
    logicalNets,
  );
  if (resolution?.status !== "explicit") return false;
  // Imported fourth-node membership is electrical evidence, not a request to
  // draw a body-bias lead. A matching Cell or drawn-supply default stays
  // implicit unless a bulk Route was authored. B and S membership are never
  // rewritten here.
  if (hasExplicitMosBulkRoute(document, resolution.instance.id)) return true;
  const kind = mosBulkKind(resolution.instance)!;
  const policyNet = mosBulkPolicyNet(document, kind, logicalNets);
  if (!policyNet) return true;
  if (policyNet.id === resolution.net.id) return false;
  const resolved = logicalNets ?? resolveCommittedDocumentLogicalNets(document);
  const policyLogicalId = resolved.byBaseNetId.get(policyNet.id)?.id;
  return (
    !policyLogicalId ||
    policyLogicalId !== resolved.byBaseNetId.get(resolution.net.id)?.id
  );
}
