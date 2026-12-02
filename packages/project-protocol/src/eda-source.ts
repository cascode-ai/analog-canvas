// eda-source export (docs/specs/eda-source.md): one Cell's devices,
// connectivity and drawing, resolved so another EDA tool can rebuild the Cell
// without Canvas code. The projection is target-neutral; target libraries,
// sizing and naming belong to the reader.
import {
  foldNetName,
  isPowerMarkerSymbol,
  projectCellInterface,
  scalarCellTerminals,
  type CircuitProject,
  type Point,
  type RouteEndpoint,
  type SchematicDocument,
} from "@icm/model";
import { deviceDescriptor, reviewedExternalBindingById } from "@icm/devices";
import { resolveEndpointPoint } from "@icm/derived";
import {
  analyzeDesignNetlist,
  designNetlistPortIds,
  type DesignNetlistCell,
  type DesignNetlistInstance,
} from "@icm/netlist";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  type SymbolResolver,
} from "@icm/symbols";

import {
  EDA_SOURCE_DEVICE_CLASSES,
  EDA_SOURCE_SCHEMA,
  EdaSourceFileSchema,
  type EdaSourceCircuit,
  type EdaSourceEndpoint,
  type EdaSourceFile,
  type EdaSourceGeometry,
  type EdaSourceInstance,
  type EdaSourceOmittedDrawing,
  type EdaSourcePort,
} from "./eda-source-format.js";
import {
  captureSourceConnectivity,
  type SourceConnectivity,
} from "./source-connectivity.js";

export * from "./eda-source-format.js";

/** Why a Cell cannot be written as eda-source; each names what it found. */
export type EdaSourceDiagnosticCode =
  | "EDA_SOURCE_NETLIST_ERROR"
  | "EDA_SOURCE_UNSUPPORTED_DEVICE"
  | "EDA_SOURCE_UNSUPPORTED_TERMINALS"
  | "EDA_SOURCE_UNSUPPORTED_WAVEFORM"
  | "EDA_SOURCE_UNSUPPORTED_COUPLING"
  | "EDA_SOURCE_UNSUPPORTED_BUS"
  | "EDA_SOURCE_UNDRAWN_BULK"
  | "EDA_SOURCE_UNDRAWN_SUPPLY"
  | "EDA_SOURCE_UNPLACED"
  | "EDA_SOURCE_UNRESOLVED_GEOMETRY";

export interface EdaSourceDiagnostic {
  code: EdaSourceDiagnosticCode;
  objectIds: string[];
  message: string;
}

export type EdaSourceExport =
  | {
      status: "ready";
      file: { name: string; mediaType: "application/json"; text: string };
      source: EdaSourceFile;
    }
  | { status: "blocked"; diagnostics: EdaSourceDiagnostic[] };

type SourceClass = (typeof EDA_SOURCE_DEVICE_CLASSES)[number];
const isSourceClass = (value: string | undefined): value is SourceClass =>
  (EDA_SOURCE_DEVICE_CLASSES as readonly string[]).includes(value ?? "");

/** A Cell Pin, Ground or supply marker: drawn as a port, not a device. */
const isMarkerSymbol = (symbolId: string) =>
  symbolId === "port" ||
  symbolId === "port-filled" ||
  isPowerMarkerSymbol(symbolId);

/** A drawn endpoint's key, the way routes and contacts name a pin or junction. */
function endpointKey(endpoint: RouteEndpoint): string {
  return endpoint.kind === "terminal"
    ? `t:${endpoint.instanceId}:${endpoint.pinName}`
    : `j:${endpoint.junctionId}`;
}
const pinKey = (instanceId: string, pinName: string) =>
  endpointKey({ kind: "terminal", instanceId, pinName });

/** What every step of one Cell's projection reads, and where it reports. */
interface Projection {
  project: CircuitProject;
  document: SchematicDocument;
  cell: DesignNetlistCell;
  resolver: SymbolResolver;
  busMarkerIds: ReadonlySet<string>;
  hasBusRefusal: boolean;
  block: (
    code: EdaSourceDiagnosticCode,
    objectIds: string[],
    message: string,
  ) => void;
}

/** One message naming every construct; the Agent and the editor say this. */
export function describeEdaSourceRefusal(
  diagnostics: readonly EdaSourceDiagnostic[],
): string {
  return `No eda-source file written: ${diagnostics
    .map((item) => `${item.message} (${item.code})`)
    .join("; ")}`;
}

/**
 * The eda-source file for one Cell, or every construct it cannot carry. A
 * blocked export returns no file text at all.
 */
export function createEdaSourceExport(
  project: CircuitProject,
  documentId: string,
): EdaSourceExport {
  const documentIndex = project.documents.findIndex(
    (item) => item.id === documentId,
  );
  const document = project.documents[documentIndex];
  if (!document) throw new Error(`Cell ${documentId} is not in this Project`);
  const diagnostics: EdaSourceDiagnostic[] = [];
  const block: Projection["block"] = (code, objectIds, message) =>
    diagnostics.push({ code, objectIds, message });

  const analysis = analyzeDesignNetlist(project, {
    format: "spice",
    groundPin: "pin",
    rootDocumentId: document.id,
  });
  for (const item of analysis.diagnostics)
    if (item.severity === "error")
      block(
        "EDA_SOURCE_NETLIST_ERROR",
        item.objectIds,
        `${item.message} (netlist ${item.code})`,
      );
  const buses = checkDocumentConstructs({ project, document, block });
  const cell = analysis.ir?.cells.find(
    (item) => item.id === analysis.ir?.topCellId,
  );
  if (!cell) {
    if (!diagnostics.length)
      block(
        "EDA_SOURCE_NETLIST_ERROR",
        [document.id],
        `${document.name} has no netlist`,
      );
    return { status: "blocked", diagnostics };
  }

  const at: Projection = {
    project,
    document,
    cell,
    resolver: createProjectSymbolResolver(project, builtInSymbols),
    busMarkerIds: buses.markerIds,
    hasBusRefusal: diagnostics.some(
      (item) => item.code === "EDA_SOURCE_UNSUPPORTED_BUS",
    ),
    block,
  };
  const sourceInstances = new Map(
    document.instances.map((item) => [item.id, item]),
  );
  const instances = cell.instances.flatMap((instance) => {
    const projected = projectInstance(
      at,
      sourceInstances.get(instance.id),
      instance,
      buses.callMembers.get(instance.id),
    );
    return projected ? [projected] : [];
  });

  const terminals = document.netlist?.terminals ?? [];
  const terminalsByNetId = new Map(terminals.map((item) => [item.netId, item]));
  const formalPorts = new Map(
    projectCellInterface(document.netlist).ports.map((port) => [port.id, port]),
  );
  const portIds = designNetlistPortIds(analysis, cell.id);
  const portsByTerminalId = new Map<string, EdaSourcePort>();
  const ports = cell.ports.map((port, index): EdaSourcePort => {
    const terminalId = portIds[index];
    const formalPort =
      terminalId === undefined ? undefined : formalPorts.get(terminalId);
    const direction = (formalPort ?? terminalsByNetId.get(port.id))?.direction;
    const projected: EdaSourcePort = {
      name: port.name,
      netName: port.netName,
      sourceDirection: direction ?? "generated-supply",
      direction:
        direction === "input" || direction === "output" ? direction : "inout",
    };
    for (const id of formalPort?.terminalIds ?? [])
      if (!buses.terminalIds.has(id)) portsByTerminalId.set(id, projected);
    return projected;
  });
  const connected = new Set([
    ...instances.flatMap((item) => item.nodes.map((node) => node.netName)),
    ...ports.map((item) => item.netName),
  ]);
  const nets = cell.nets
    .map((net) => net.name)
    .filter((name) => connected.has(name));
  const omittedResidualNets = cell.nets
    .map((net) => net.name)
    .filter((name) => !connected.has(name));

  const sourceGeometry = buildSourceGeometry(
    at,
    instances,
    ports,
    portsByTerminalId,
    new Set(nets),
    captureSourceConnectivity(project)[documentIndex]!,
  );
  if (diagnostics.length) return { status: "blocked", diagnostics };

  const circuit: EdaSourceCircuit = {
    // The netlist names the Cell, never the drawing's title.
    cellName: cell.name,
    sourceDocumentId: document.id,
    instances,
    ports,
    nets,
    sourceGeometry,
    omittedResidualNets,
    extractionDiagnostics: analysis.diagnostics.flatMap((item) =>
      item.severity === "error"
        ? []
        : [
            {
              code: item.code,
              severity: item.severity,
              objectIds: item.objectIds,
              message: item.message,
            },
          ],
    ),
  };
  // The published schema is the contract; a file that breaks it is a bug here.
  const source = EdaSourceFileSchema.parse({
    schema: EDA_SOURCE_SCHEMA,
    circuits: [circuit],
  });
  return {
    status: "ready",
    file: {
      name: "eda-source.json",
      mediaType: "application/json",
      text: `${JSON.stringify(source, null, 2)}\n`,
    },
    source,
  };
}

function declaredBusMembers(terminal: {
  signal?: { members: readonly { name: string }[] } | undefined;
}) {
  const members = terminal.signal?.members ?? [];
  return members.length > 1 ? members : [];
}

function childCallBuses(child: SchematicDocument) {
  const busesById = new Map(
    (child.netlist?.terminals ?? [])
      .filter((pin) => declaredBusMembers(pin).length)
      .map((pin) => [pin.id, pin]),
  );
  const terminals = projectCellInterface(child.netlist).ports.flatMap(
    (port) => {
      for (const id of port.terminalIds) {
        const pin = busesById.get(id);
        if (pin) return [pin];
      }
      return [];
    },
  );
  // The netlist keeps the first source of each folded scalar name.
  const memberByName = new Map<string, boolean>();
  if (terminals.length)
    for (const pin of scalarCellTerminals(child.netlist)) {
      const name = foldNetName(pin.name);
      if (!memberByName.has(name))
        memberByName.set(name, pin.memberId !== undefined);
    }
  return { terminals, memberByName };
}

function checkDocumentConstructs({
  project,
  document,
  block,
}: Pick<Projection, "project" | "document" | "block">) {
  for (const coupling of document.inductorCouplings ?? [])
    block(
      "EDA_SOURCE_UNSUPPORTED_COUPLING",
      [coupling.id],
      `inductor coupling ${coupling.id}`,
    );
  for (const group of document.instanceGroups ?? [])
    block(
      "EDA_SOURCE_UNSUPPORTED_BUS",
      [group.id, ...group.memberIds],
      `instance group ${group.id} (${group.memberIds.join(", ")})`,
    );
  const busPins = (document.netlist?.terminals ?? []).filter(
    (terminal) => declaredBusMembers(terminal).length,
  );
  for (const terminal of busPins)
    block(
      "EDA_SOURCE_UNSUPPORTED_BUS",
      [terminal.id],
      `Cell Pin ${terminal.name} is a bus`,
    );
  const busRoutes = document.routes.filter((route) => route.members?.length);
  const busJunctions = document.junctions.filter(
    (junction) => junction.members?.length,
  );
  for (const item of [...busRoutes, ...busJunctions])
    block("EDA_SOURCE_UNSUPPORTED_BUS", [item.id], `bus ${item.id}`);
  const childBuses = new Map(
    project.documents.map((child) => [child.id, childCallBuses(child)]),
  );
  const definitionById = new Map(
    project.externalSubcircuitDefinitions.map((item) => [item.id, item]),
  );
  const callMembers = new Map<string, Set<string>>();
  for (const instance of document.instances) {
    const binding = instance.netlist?.binding;
    const child =
      binding?.kind === "subcircuit"
        ? childBuses.get(binding.childDocumentId)
        : undefined;
    const terminals =
      binding?.kind === "external-subcircuit"
        ? definitionById.get(binding.definitionId)?.terminals
        : child?.terminals;
    let members: Set<string> | undefined;
    for (const terminal of terminals ?? []) {
      const terminalMembers = declaredBusMembers(terminal);
      if (!terminalMembers.length) continue;
      block(
        "EDA_SOURCE_UNSUPPORTED_BUS",
        [instance.id, terminal.id],
        `${instance.reference ?? instance.id}.${terminal.name} is a bus terminal`,
      );
      members ??= new Set();
      for (const member of terminalMembers) {
        const name = foldNetName(member.name);
        if (!child || child.memberByName.get(name)) members.add(name);
      }
    }
    if (members) callMembers.set(instance.id, members);
  }
  return {
    terminalIds: new Set(busPins.map((terminal) => terminal.id)),
    markerIds: new Set(
      busPins.flatMap((terminal) => terminal.interfaceInstanceIds),
    ),
    callMembers,
  };
}

/** The class terminal each Canvas pin becomes, or null for another set. */
function classPinMap(
  deviceClass: WrittenAs["deviceClass"],
  pins: readonly string[],
): Record<string, string> | null {
  // A call keeps its subcircuit's own terminal names.
  if (deviceClass === "subcircuit")
    return Object.fromEntries(pins.map((pin) => [pin, pin]));
  const sorted = [...pins].sort();
  const same = (expected: readonly string[]) =>
    JSON.stringify(sorted) === JSON.stringify([...expected].sort());
  if (deviceClass === "mos")
    return same(["D", "G", "S", "B"])
      ? { D: "D", G: "G", S: "S", B: "B" }
      : null;
  if (deviceClass === "voltage-source" || deviceClass === "current-source")
    return same(["+", "-"]) ? { "+": "P", "-": "N" } : null;
  for (const [positive, negative] of [
    ["1", "2"],
    ["P1", "P2"],
    ["+", "-"],
  ] as const)
    if (same([positive, negative])) return { [positive]: "P", [negative]: "N" };
  return null;
}

/** What an instance is written as: a device class, or a call and what it calls. */
type WrittenAs =
  | { deviceClass: SourceClass }
  | {
      deviceClass: "subcircuit";
      // Its terminals are the call's nodes, in their order.
      calls:
        | { kind: "external"; name: string; definitionId: string }
        | { kind: "cell"; name: string; documentId: string };
    };

/** The class an instance is written as, from Canvas's own device knowledge. */
function writtenAs(
  project: CircuitProject,
  source: SchematicDocument["instances"][number],
  instance: DesignNetlistInstance,
): WrittenAs | null {
  if (isSourceClass(instance.deviceClass))
    return { deviceClass: instance.deviceClass };
  if (instance.deviceClass !== "hierarchical" || !instance.target) return null;
  // A reviewed PDK device keeps its class; a reviewed standard cell is a call.
  const reviewed = reviewedExternalBindingById(
    instance.reviewedExternalBindingId,
  );
  if (reviewed && isSourceClass(reviewed.deviceClass))
    return { deviceClass: reviewed.deviceClass };
  const binding = source.netlist?.binding;
  if (binding?.kind === "subcircuit")
    return {
      deviceClass: "subcircuit",
      calls: {
        kind: "cell",
        name: instance.target,
        documentId: binding.childDocumentId,
      },
    };
  const definition =
    binding?.kind === "external-subcircuit"
      ? project.externalSubcircuitDefinitions.find(
          (item) => item.id === binding.definitionId,
        )
      : undefined;
  if (!definition) return null;
  // A declared-only model drawn as a device keeps the device's class.
  const drawn = deviceDescriptor(source.symbolId, project)?.deviceClass;
  if (!definition.implementation && isSourceClass(drawn))
    return { deviceClass: drawn };
  return {
    deviceClass: "subcircuit",
    calls: {
      kind: "external",
      name: instance.target,
      definitionId: definition.id,
    },
  };
}

function projectInstance(
  { project, document, resolver, block }: Projection,
  source: SchematicDocument["instances"][number] | undefined,
  instance: DesignNetlistInstance,
  busMembers?: ReadonlySet<string>,
): EdaSourceInstance | null {
  // The Canvas designator, not the dialect's printed name (M1, not XM1).
  const name = source?.reference ?? instance.reference;
  const written = source && writtenAs(project, source, instance);
  if (!source || !written) {
    block(
      "EDA_SOURCE_UNSUPPORTED_DEVICE",
      [instance.id],
      instance.deviceClass === "hierarchical"
        ? `${name} calls ${instance.target ?? "a library part"}, whose body only Canvas generates`
        : `${name} is a ${instance.deviceClass}`,
    );
    return null;
  }
  if (!source.placement) {
    block("EDA_SOURCE_UNPLACED", [instance.id], `${name} is not placed`);
    return null;
  }
  const { deviceClass } = written;
  if (busMembers && deviceClass !== "subcircuit") return null;
  const scalarNodes = busMembers
    ? instance.nodes.filter(
        (node) => !busMembers.has(foldNetName(node.pinName)),
      )
    : instance.nodes;
  const kind =
    deviceClass === "mos"
      ? deviceDescriptor(source.symbolId, project)?.mosBulkClass
      : undefined;
  if (deviceClass === "mos" && !kind) {
    block(
      "EDA_SOURCE_UNSUPPORTED_DEVICE",
      [instance.id],
      `${name}'s Symbol ${source.symbolId} has no known polarity`,
    );
    return null;
  }
  const pinMap = classPinMap(
    deviceClass,
    scalarNodes.map((node) => node.pinName),
  );
  if (!pinMap) {
    block(
      "EDA_SOURCE_UNSUPPORTED_TERMINALS",
      [instance.id],
      `${name} has pins ${instance.nodes.map((node) => node.pinName).join("/")}, not a ${deviceClass}'s`,
    );
    return null;
  }
  const parameters = Object.fromEntries(
    instance.parameters.map((item) => [item.name, item.rawValue]),
  );
  if (
    (deviceClass === "voltage-source" || deviceClass === "current-source") &&
    parameters.waveform &&
    parameters.waveform !== "dc"
  ) {
    block(
      "EDA_SOURCE_UNSUPPORTED_WAVEFORM",
      [instance.id],
      `${name} is a ${parameters.waveform} source, not DC`,
    );
    return null;
  }
  const nodes = scalarNodes.map((node) => ({
    sourcePinName: node.canvasPinName ?? node.pinName,
    pinName: pinMap[node.pinName]!,
    netName: node.netName,
  }));
  const sourcePinPositions: Record<string, Point> = {};
  for (const node of nodes) {
    const at = resolveEndpointPoint(document, resolver, {
      kind: "terminal",
      instanceId: instance.id,
      pinName: node.sourcePinName,
    });
    if (!at) {
      // A Cell's ground or supply the netlist adds is no Cell Pin to draw.
      const called =
        written.deviceClass === "subcircuit" && written.calls.kind === "cell"
          ? written.calls
          : undefined;
      const supply =
        called &&
        !project.documents
          .find((item) => item.id === called.documentId)
          ?.netlist?.terminals.some((item) => item.name === node.pinName);
      block(
        supply ? "EDA_SOURCE_UNDRAWN_SUPPLY" : "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        [instance.id],
        supply
          ? `${name}.${node.pinName}: ${called.name} takes ${node.pinName} as a supply port its call does not draw; give ${called.name} a Cell Pin for it`
          : `${name}.${node.sourcePinName} has no drawn position`,
      );
      return null;
    }
    sourcePinPositions[node.pinName] = at;
  }
  // The bus diagnostic blocks the file after the scalar terminals are checked.
  if (busMembers) return null;
  // A reviewed PDK binding takes plain micrometre lengths.
  const micrometres = reviewedExternalBindingById(
    instance.reviewedExternalBindingId,
  )?.parameters.some(
    (item) =>
      (item.name === "w" || item.name === "l") &&
      item.targetUnit === "micrometre",
  );
  return {
    id: instance.id,
    reference: name,
    deviceClass,
    ...(kind ? { kind } : {}),
    sourceTarget: instance.target,
    sourceInvocationKind: instance.invocationKind,
    ...(written.deviceClass === "subcircuit"
      ? {
          sourceSubcircuit: {
            ...written.calls,
            terminals: nodes.map((node) => node.pinName),
          },
        }
      : {}),
    sourcePosition: { ...source.placement.position },
    sourceTransform: {
      rotation: source.placement.rotation,
      mirror: source.placement.mirror,
    },
    nodes,
    sourceParameters: parameters,
    sourceLengthUnit: micrometres ? "um" : "m",
    sourceReviewedBinding: instance.reviewedExternalBindingId ?? null,
    sourcePinPositions,
  };
}

/** Each drawn Net's id → the netlist's name for it. */
function canonicalNetNames(
  { document, cell, block }: Projection,
  portsByTerminalId: ReadonlyMap<string, EdaSourcePort>,
) {
  const byNetId = new Map<string, string>([
    ...cell.nets.map((net) => [net.id, net.name] as const),
    ...cell.ports.map((port) => [port.id, port.netName] as const),
  ]);
  const terminalByInstance = new Map<
    string,
    NonNullable<SchematicDocument["netlist"]>["terminals"][number]
  >();
  for (const terminal of document.netlist?.terminals ?? []) {
    const netName = portsByTerminalId.get(terminal.id)?.netName;
    if (netName) byNetId.set(terminal.netId, netName);
    for (const instanceId of terminal.interfaceInstanceIds)
      terminalByInstance.set(instanceId, terminal);
  }
  const cellInstances = new Map(cell.instances.map((item) => [item.id, item]));
  for (const net of document.nets) {
    const candidates = new Set<string>();
    const direct = byNetId.get(net.id);
    if (direct) candidates.add(direct);
    for (const ref of net.terminals) {
      const node = cellInstances
        .get(ref.instanceId)
        ?.nodes.find(
          (item) => (item.canvasPinName ?? item.pinName) === ref.pinName,
        );
      if (node) candidates.add(node.netName);
      const terminal = terminalByInstance.get(ref.instanceId);
      const portNet = terminal
        ? portsByTerminalId.get(terminal.id)?.netName
        : undefined;
      if (portNet) candidates.add(portNet);
    }
    if (candidates.size > 1)
      block(
        "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        [net.id],
        `drawn net ${net.id} joins netlist nets ${[...candidates].join(", ")}`,
      );
    else if (candidates.size === 1) byNetId.set(net.id, [...candidates][0]!);
  }
  return { byNetId, terminalByInstance };
}

/** A route's endpoints: its start, then each leg that ends on one. */
const routeEndpoints = (route: SchematicDocument["routes"][number]) => [
  route.start,
  ...route.legs.flatMap((leg) =>
    leg.to.kind === "endpoint" ? [leg.to.endpoint] : [],
  ),
];

function buildSourceGeometry(
  at: Projection,
  instances: readonly EdaSourceInstance[],
  ports: readonly EdaSourcePort[],
  portsByTerminalId: ReadonlyMap<string, EdaSourcePort>,
  netSet: ReadonlySet<string>,
  connectivity: SourceConnectivity,
): EdaSourceGeometry {
  const { document, cell, resolver, block, busMarkerIds, hasBusRefusal } = at;
  const { byNetId, terminalByInstance } = canonicalNetNames(
    at,
    portsByTerminalId,
  );
  const portByNet = new Map(ports.map((port) => [port.netName, port]));
  const netIdByTerminal = new Map<string, string>();
  for (const net of document.nets)
    for (const ref of net.terminals)
      netIdByTerminal.set(pinKey(ref.instanceId, ref.pinName), net.id);
  const junctionsById = new Map(
    document.junctions.map((item) => [item.id, item]),
  );
  const cellInstanceIds = new Set(cell.instances.map((item) => item.id));
  const busEndpoint = (endpoint: RouteEndpoint) =>
    (hasBusRefusal && endpoint.memberId !== undefined) ||
    (endpoint.kind === "terminal"
      ? busMarkerIds.has(endpoint.instanceId)
      : Boolean(junctionsById.get(endpoint.junctionId)?.members?.length));

  const endpointNet = (endpoint: RouteEndpoint): string | undefined => {
    if (endpoint.kind === "junction") {
      const junction = junctionsById.get(endpoint.junctionId);
      return junction ? byNetId.get(junction.netId) : undefined;
    }
    const node = instances
      .find((item) => item.id === endpoint.instanceId)
      ?.nodes.find((item) => item.sourcePinName === endpoint.pinName);
    if (node) return node.netName;
    const terminal = terminalByInstance.get(endpoint.instanceId);
    const terminalNet = terminal ? byNetId.get(terminal.netId) : undefined;
    if (terminalNet) return terminalNet;
    const netId = netIdByTerminal.get(endpointKey(endpoint));
    return netId ? byNetId.get(netId) : undefined;
  };
  const exact = (endpoint: RouteEndpoint): EdaSourceEndpoint => {
    const point = resolveEndpointPoint(document, resolver, endpoint);
    if (!point)
      block(
        "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        [
          endpoint.kind === "terminal"
            ? endpoint.instanceId
            : endpoint.junctionId,
        ],
        `${endpoint.kind === "terminal" ? `${endpoint.instanceId}.${endpoint.pinName}` : endpoint.junctionId} has no drawn position`,
      );
    // A blocked export writes nothing, so the stand-in point is never read.
    const sourcePoint = point ?? { x: 0, y: 0 };
    return endpoint.kind === "terminal"
      ? {
          kind: "terminal",
          instanceId: endpoint.instanceId,
          pinName: endpoint.pinName,
          sourcePoint,
        }
      : { kind: "junction", junctionId: endpoint.junctionId, sourcePoint };
  };

  const geometry: EdaSourceGeometry = {
    coordinateSystem: "Analog Canvas source coordinates (x right, y down)",
    bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    portOccurrences: [],
    internalNetMarkers: [],
    omittedResidualMarkers: [],
    logicalOnlyPorts: [],
    routes: [],
    contacts: [],
    junctions: [],
    annotationStubs: [],
    suppressedBoundPortAnnotations: [],
    localBulkLabels: [],
    localBulkShorts: [],
    omittedDrawing: [],
    logicalOnlyGroups: connectivity.connections.unrouted.length,
    sourceRouteCount: document.routes.length,
    retainedRouteCount: 0,
    targetDeviceCount: instances.length,
  };

  for (const source of document.instances) {
    if (
      !isMarkerSymbol(source.symbolId) ||
      !source.placement ||
      busMarkerIds.has(source.id)
    )
      continue;
    const refs = document.nets.flatMap((net) =>
      net.terminals.filter((ref) => ref.instanceId === source.id),
    );
    if (refs.length !== 1) {
      block(
        "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        [source.id],
        `marker ${source.id} has ${refs.length} connections, not one`,
      );
      continue;
    }
    const pin: RouteEndpoint = {
      kind: "terminal",
      instanceId: source.id,
      pinName: refs[0]!.pinName,
    };
    const contact = exact(pin).sourcePoint;
    const terminal = terminalByInstance.get(source.id);
    const netName = endpointNet(pin);
    const port =
      (terminal ? portsByTerminalId.get(terminal.id) : undefined) ??
      (netName ? portByNet.get(netName) : undefined);
    if (port) {
      geometry.portOccurrences.push({
        occurrenceId: source.id,
        name: port.name,
        netName: port.netName,
        direction: port.direction,
        sourceSymbolId: source.symbolId,
        sourcePosition: contact,
        sourceTransform: {
          rotation: source.placement.rotation,
          mirror: source.placement.mirror,
        },
        synthesized: false,
      });
    } else if (netName && netSet.has(netName)) {
      // A supply marker need not be a port of the Cell.
      geometry.internalNetMarkers.push({
        occurrenceId: source.id,
        netName,
        sourceSymbolId: source.symbolId,
        sourcePosition: contact,
      });
    } else {
      const sourceNetId = netIdByTerminal.get(endpointKey(pin));
      const reachesDevice = document.nets
        .find((net) => net.id === sourceNetId)
        ?.terminals.some((ref) => cellInstanceIds.has(ref.instanceId));
      if (reachesDevice) {
        block(
          "EDA_SOURCE_UNRESOLVED_GEOMETRY",
          [source.id],
          `marker ${source.id} is on no netlist net`,
        );
        continue;
      }
      geometry.omittedResidualMarkers.push({
        occurrenceId: source.id,
        netName: netName ?? null,
        sourceNetId: sourceNetId ?? null,
        reason:
          "No electrical device or circuit port on this residual source net",
      });
    }
  }

  const terminalsById = new Map(
    (document.netlist?.terminals ?? []).map((item) => [item.id, item]),
  );
  const instancesById = new Map(
    document.instances.map((item) => [item.id, item]),
  );
  const omit = (
    objectId: string,
    kind: EdaSourceOmittedDrawing["kind"],
    reason: string,
  ) => geometry.omittedDrawing.push({ objectId, kind, reason });
  for (const annotation of document.annotations) {
    if (
      annotation.kind === "instance-label" ||
      annotation.kind === "instance-value"
    )
      continue; // Their text is the device's reference and parameters.
    if (annotation.kind === "route-marker") {
      omit(annotation.id, "route-marker", "a drawn current or voltage marker");
      continue;
    }
    const terminal =
      annotation.binding?.kind === "cell-terminal-name"
        ? terminalsById.get(annotation.binding.terminalId)
        : undefined;
    const netId = terminal?.netId ?? annotation.netId;
    const netName = netId ? byNetId.get(netId) : undefined;
    const port =
      (terminal ? portsByTerminalId.get(terminal.id) : undefined) ??
      (netName ? portByNet.get(netName) : undefined);
    if (!port) {
      omit(
        annotation.id,
        annotation.kind,
        `names net ${netName ?? annotation.netId ?? "(none)"}, which the file carries by name`,
      );
      continue;
    }
    const anchor = annotation.anchor;
    const anchoredInstance =
      anchor.kind === "object" ? instancesById.get(anchor.objectId) : undefined;
    if (anchoredInstance && isMarkerSymbol(anchoredInstance.symbolId)) {
      geometry.suppressedBoundPortAnnotations.push({
        annotationId: annotation.id,
        anchoredPortInstanceId: anchoredInstance.id,
        sourceSymbolId: anchoredInstance.symbolId,
        name: port.name,
        netName: port.netName,
      });
      continue;
    }
    const anchoredJunction =
      anchor.kind === "object" ? junctionsById.get(anchor.objectId) : undefined;
    const fallback =
      anchor.kind === "free" ? anchor.position : anchor.fallbackPosition;
    const start = anchoredJunction?.position ?? fallback;
    const outward =
      fallback.x !== start.x
        ? Math.sign(fallback.x - start.x)
        : annotation.alignment === "end"
          ? -1
          : 1;
    const end = { x: start.x + 20 * outward, y: start.y };
    geometry.portOccurrences.push({
      occurrenceId: annotation.id,
      name: port.name,
      netName: port.netName,
      direction: port.direction,
      sourceSymbolId: annotation.kind,
      sourcePosition: end,
      sourceTransform: {
        rotation: 0,
        mirror: outward >= 0 ? "horizontal" : "none",
      },
      sourceAnnotationId: annotation.id,
      synthesized: false,
    });
    geometry.annotationStubs.push({
      annotationId: annotation.id,
      netName: port.netName,
      anchorJunctionId: anchoredJunction?.id ?? null,
      start: { ...start },
      end,
    });
  }
  for (const object of document.drafting?.objects ?? [])
    omit(object.id, "drafting", `drafting ${object.kind}`);
  for (const marker of document.noConnects)
    omit(
      marker.id,
      "no-connect",
      "a no-connect mark; the pin stays unconnected",
    );

  const named = new Set(geometry.portOccurrences.map((item) => item.name));
  geometry.logicalOnlyPorts = ports.filter((port) => !named.has(port.name));

  const drawn = new Set<string>();
  for (const route of document.routes) {
    const endpoints = routeEndpoints(route);
    for (const endpoint of endpoints) drawn.add(endpointKey(endpoint));
    if (route.members?.length || endpoints.some(busEndpoint)) continue;
    const netName = byNetId.get(route.netId);
    if (!netName || !netSet.has(netName)) continue;
    for (const endpoint of endpoints) {
      const endpointName = endpointNet(endpoint);
      if (endpointName && endpointName !== netName)
        block(
          "EDA_SOURCE_UNRESOLVED_GEOMETRY",
          [route.id],
          `wire ${route.id} on ${netName} ends on ${endpointName}`,
        );
    }
    geometry.routes.push({
      id: route.id,
      netName,
      presentation: route.presentation ?? "wire",
      start: exact(route.start),
      steps: route.legs.map((leg) =>
        leg.to.kind === "bend"
          ? {
              kind: "bend" as const,
              bendId: leg.to.bendId,
              position: { ...leg.to.position },
            }
          : exact(leg.to.endpoint),
      ),
    });
  }
  geometry.retainedRouteCount = geometry.routes.length;

  connectivity.connections.contacts.forEach((group, index) => {
    const endpoints = group.map((item): RouteEndpoint =>
      "terminal" in item
        ? {
            kind: "terminal",
            instanceId: item.terminal[0],
            pinName: item.terminal[1],
          }
        : { kind: "junction", junctionId: item.junction },
    );
    for (const endpoint of endpoints) drawn.add(endpointKey(endpoint));
    if (
      (hasBusRefusal && group.some((item) => item.memberId !== undefined)) ||
      endpoints.some(busEndpoint)
    )
      return;
    const names = new Set(endpoints.flatMap((item) => endpointNet(item) ?? []));
    if (names.size > 1) {
      block(
        "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        endpoints.map((item) =>
          item.kind === "terminal" ? item.instanceId : item.junctionId,
        ),
        `contact ${index} joins nets ${[...names].join(", ")}`,
      );
      return;
    }
    const netName = [...names][0];
    if (netName && netSet.has(netName))
      geometry.contacts.push({
        id: `contact-${index}`,
        netName,
        endpoints: endpoints.map(exact),
      });
  });

  for (const junction of document.junctions) {
    if (junction.members?.length) continue;
    const netName = byNetId.get(junction.netId);
    if (netName && netSet.has(netName))
      geometry.junctions.push({
        id: junction.id,
        netName,
        sourcePosition: { ...junction.position },
        role: junction.role ?? "branch",
      });
  }

  // A bulk the drawing leaves implicit is drawn as a short to the source or a
  // label of the supply port it sits on.
  for (const instance of instances) {
    if (instance.deviceClass !== "mos") continue;
    const bulk = instance.nodes.find((node) => node.pinName === "B")!;
    if (drawn.has(pinKey(instance.id, bulk.sourcePinName))) continue;
    const sourceNode = instance.nodes.find((node) => node.pinName === "S")!;
    const port = portByNet.get(bulk.netName);
    if (sourceNode.netName === bulk.netName)
      geometry.localBulkShorts.push({
        reference: instance.reference,
        bulkPinName: "B",
        sourcePinName: "S",
        netName: bulk.netName,
      });
    else if (port)
      geometry.localBulkLabels.push({
        reference: instance.reference,
        pinName: "B",
        name: port.name,
        netName: port.netName,
        direction: port.direction,
      });
    else
      block(
        "EDA_SOURCE_UNDRAWN_BULK",
        [instance.id],
        `${instance.reference}'s bulk is on ${bulk.netName} with no wire`,
      );
  }

  // The whole drawing, kept or not, so a reader places it where Canvas does.
  const points = [
    ...document.instances.flatMap((item) =>
      item.placement ? [item.placement.position] : [],
    ),
    ...document.junctions.map((item) => item.position),
    ...geometry.portOccurrences.map((item) => item.sourcePosition),
    ...document.routes.flatMap((route) =>
      route.legs.flatMap((leg) =>
        leg.to.kind === "bend" ? [leg.to.position] : [],
      ),
    ),
  ];
  if (points.length)
    geometry.bounds = {
      minX: Math.min(...points.map((item) => item.x)),
      minY: Math.min(...points.map((item) => item.y)),
      maxX: Math.max(...points.map((item) => item.x)),
      maxY: Math.max(...points.map((item) => item.y)),
    };
  return geometry;
}
