// eda-source export (docs/specs/eda-source.md): one Cell's devices,
// connectivity and drawing, resolved so another EDA tool can rebuild the Cell
// without Canvas code. The projection is target-neutral; target libraries,
// sizing and naming belong to the reader.
import type {
  CircuitProject,
  Point,
  RouteEndpoint,
  SchematicDocument,
} from "@icm/model";
import { deviceDescriptor, reviewedExternalBindingById } from "@icm/devices";
import { resolveEndpointPoint } from "@icm/derived";
import {
  analyzeDesignNetlist,
  type DesignNetlistCell,
  type DesignNetlistInstance,
} from "@icm/netlist";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  type SymbolResolver,
} from "@icm/symbols";

import {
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
import { captureSourceConnectivity } from "./source-connectivity.js";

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

type SourceClass = EdaSourceInstance["deviceClass"];
const SOURCE_CLASSES = new Set<string>([
  "mos",
  "resistor",
  "capacitor",
  "inductor",
  "voltage-source",
  "current-source",
]);
const PORT_SYMBOLS = new Set(["port", "port-filled", "vdd-port", "ground"]);

/** A drawn endpoint's key, the way routes and contacts name a pin or junction. */
function endpointKey(endpoint: RouteEndpoint): string {
  return endpoint.kind === "terminal"
    ? `t:${endpoint.instanceId}:${endpoint.pinName}`
    : `j:${endpoint.junctionId}`;
}

/** One message naming every construct; the Agent and the editor say this. */
export function describeEdaSourceRefusal(
  diagnostics: readonly EdaSourceDiagnostic[],
): string {
  return `eda-source cannot carry this Cell, so no file was written: ${diagnostics
    .map((item) => `${item.code}: ${item.message}`)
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
  const block = (
    code: EdaSourceDiagnosticCode,
    objectIds: string[],
    message: string,
  ) => diagnostics.push({ code, objectIds, message });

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
        `the netlist reports ${item.code}: ${item.message}`,
      );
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

  checkDocumentConstructs(document, block);
  const resolver = createProjectSymbolResolver(project, builtInSymbols);
  const point = (endpoint: RouteEndpoint): Point | null =>
    resolveEndpointPoint(document, resolver, endpoint);
  const sourceInstances = new Map(
    document.instances.map((item) => [item.id, item]),
  );
  const instances = cell.instances.flatMap((instance) => {
    const projected = projectInstance(
      project,
      document,
      sourceInstances.get(instance.id),
      instance,
      point,
      block,
    );
    return projected ? [projected] : [];
  });

  const terminalsByNetId = new Map(
    (document.netlist?.terminals ?? []).map((item) => [item.netId, item]),
  );
  const ports: EdaSourcePort[] = cell.ports.map((port) => {
    const direction = terminalsByNetId.get(port.id)?.direction;
    return {
      name: port.name,
      netName: port.netName,
      sourceDirection: direction ?? "generated-supply",
      direction:
        direction === "input" || direction === "output" ? direction : "inout",
    };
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
    project,
    documentIndex,
    cell,
    instances,
    ports,
    new Set(nets),
    resolver,
    block,
  );
  if (diagnostics.length || !sourceGeometry)
    return { status: "blocked", diagnostics };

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

type Block = (
  code: EdaSourceDiagnosticCode,
  objectIds: string[],
  message: string,
) => void;

function checkDocumentConstructs(
  document: SchematicDocument,
  block: Block,
): void {
  for (const coupling of document.inductorCouplings ?? [])
    block(
      "EDA_SOURCE_UNSUPPORTED_COUPLING",
      [coupling.id],
      `inductor coupling ${coupling.id} has no eda-source v1 form`,
    );
  for (const group of document.instanceGroups ?? [])
    block(
      "EDA_SOURCE_UNSUPPORTED_BUS",
      [group.id, ...group.memberIds],
      `instance group ${group.id} (${group.memberIds.join(", ")}) has no eda-source v1 form`,
    );
  const busRoutes = document.routes.filter((route) => route.members?.length);
  const busJunctions = document.junctions.filter(
    (junction) => junction.members?.length,
  );
  for (const item of [...busRoutes, ...busJunctions])
    block(
      "EDA_SOURCE_UNSUPPORTED_BUS",
      [item.id],
      `bus ${item.id} has no eda-source v1 form`,
    );
}

/** The class terminal each Canvas pin becomes, or null for another set. */
function classPinMap(
  deviceClass: SourceClass,
  pins: readonly string[],
): Record<string, string> | null {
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

/** The class an instance is written as, from Canvas's own device knowledge. */
function sourceClassOf(
  project: CircuitProject,
  source: SchematicDocument["instances"][number],
  instance: DesignNetlistInstance,
): SourceClass | null {
  if (SOURCE_CLASSES.has(instance.deviceClass))
    return instance.deviceClass as SourceClass;
  if (instance.deviceClass !== "hierarchical") return null;
  // A reviewed PDK device, or a drawn device calling a declared-only model.
  const reviewed = reviewedExternalBindingById(
    instance.reviewedExternalBindingId,
  );
  if (reviewed)
    return SOURCE_CLASSES.has(reviewed.deviceClass)
      ? (reviewed.deviceClass as SourceClass)
      : null;
  const binding = source.netlist?.binding;
  const definition =
    binding?.kind === "external-subcircuit"
      ? project.externalSubcircuitDefinitions.find(
          (item) => item.id === binding.definitionId,
        )
      : undefined;
  const drawn = deviceDescriptor(source.symbolId, project)?.deviceClass;
  return definition && !definition.implementation && drawn
    ? SOURCE_CLASSES.has(drawn)
      ? (drawn as SourceClass)
      : null
    : null;
}

function projectInstance(
  project: CircuitProject,
  document: SchematicDocument,
  source: SchematicDocument["instances"][number] | undefined,
  instance: DesignNetlistInstance,
  point: (endpoint: RouteEndpoint) => Point | null,
  block: Block,
): EdaSourceInstance | null {
  // The Canvas designator, not the dialect's printed name (M1, not XM1).
  const name = source?.reference ?? instance.reference;
  const deviceClass = source && sourceClassOf(project, source, instance);
  if (!source || !deviceClass) {
    block(
      "EDA_SOURCE_UNSUPPORTED_DEVICE",
      [instance.id],
      `${name} is a ${instance.deviceClass === "hierarchical" ? `call of ${instance.target ?? "a Cell"}` : instance.deviceClass}; eda-source v1 carries MOS, R, C, L and DC V/I sources`,
    );
    return null;
  }
  if (!source.placement) {
    block(
      "EDA_SOURCE_UNPLACED",
      [instance.id],
      `${name} is not placed in ${document.name}`,
    );
    return null;
  }
  const kind =
    deviceClass === "mos"
      ? deviceDescriptor(source.symbolId, project)?.mosBulkClass
      : undefined;
  if (deviceClass === "mos" && !kind) {
    block(
      "EDA_SOURCE_UNSUPPORTED_DEVICE",
      [instance.id],
      `${name} is drawn with ${source.symbolId}, whose channel polarity Canvas does not know`,
    );
    return null;
  }
  const pinMap = classPinMap(
    deviceClass,
    instance.nodes.map((node) => node.pinName),
  );
  if (!pinMap) {
    block(
      "EDA_SOURCE_UNSUPPORTED_TERMINALS",
      [instance.id],
      `${name} has terminals ${instance.nodes.map((node) => node.pinName).join("/")}, not those of a ${deviceClass}`,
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
      `${name} has a ${parameters.waveform} waveform; eda-source v1 carries DC sources`,
    );
    return null;
  }
  const nodes = instance.nodes.map((node) => ({
    sourcePinName: node.canvasPinName ?? node.pinName,
    pinName: pinMap[node.pinName]!,
    netName: node.netName,
  }));
  const sourcePinPositions: Record<string, Point> = {};
  for (const node of nodes) {
    const at = point({
      kind: "terminal",
      instanceId: instance.id,
      pinName: node.sourcePinName,
    });
    if (!at) {
      block(
        "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        [instance.id],
        `${name}.${node.sourcePinName} has no drawn position`,
      );
      return null;
    }
    sourcePinPositions[node.pinName] = at;
  }
  // A reviewed PDK binding takes plain micrometre lengths.
  const reviewed = reviewedExternalBindingById(
    instance.reviewedExternalBindingId,
  );
  const micrometres = reviewed?.parameters.some(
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
  document: SchematicDocument,
  cell: DesignNetlistCell,
  block: Block,
) {
  const byNetId = new Map<string, string>([
    ...cell.nets.map((net) => [net.id, net.name] as const),
    ...cell.ports.map((port) => [port.id, port.netName] as const),
  ]);
  const portNetByName = new Map(
    cell.ports.map((port) => [port.name, port.netName]),
  );
  const terminalByInstance = new Map<
    string,
    NonNullable<SchematicDocument["netlist"]>["terminals"][number]
  >();
  for (const terminal of document.netlist?.terminals ?? []) {
    const netName = portNetByName.get(terminal.name);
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
      const portNet = terminal ? portNetByName.get(terminal.name) : undefined;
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

function buildSourceGeometry(
  project: CircuitProject,
  documentIndex: number,
  cell: DesignNetlistCell,
  instances: readonly EdaSourceInstance[],
  ports: readonly EdaSourcePort[],
  netSet: ReadonlySet<string>,
  resolver: SymbolResolver,
  block: Block,
): EdaSourceGeometry | null {
  const document = project.documents[documentIndex]!;
  const { byNetId, terminalByInstance } = canonicalNetNames(
    document,
    cell,
    block,
  );
  const portByName = new Map(ports.map((port) => [port.name, port]));
  const portByNet = new Map(ports.map((port) => [port.netName, port]));
  const netIdByTerminal = new Map<string, string>();
  for (const net of document.nets)
    for (const ref of net.terminals)
      netIdByTerminal.set(`${ref.instanceId}:${ref.pinName}`, net.id);
  const junctionsById = new Map(
    document.junctions.map((item) => [item.id, item]),
  );
  const cellInstanceIds = new Set(cell.instances.map((item) => item.id));
  let unresolved = false;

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
    if (terminal) return portByName.get(terminal.name)?.netName;
    const netId = netIdByTerminal.get(
      `${endpoint.instanceId}:${endpoint.pinName}`,
    );
    return netId ? byNetId.get(netId) : undefined;
  };
  const exact = (endpoint: RouteEndpoint): EdaSourceEndpoint => {
    const at = resolveEndpointPoint(document, resolver, endpoint);
    if (!at) {
      unresolved = true;
      block(
        "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        [
          endpoint.kind === "terminal"
            ? endpoint.instanceId
            : endpoint.junctionId,
        ],
        `${endpoint.kind === "terminal" ? `${endpoint.instanceId}.${endpoint.pinName}` : endpoint.junctionId} has no drawn position`,
      );
    }
    const sourcePoint = at ?? { x: 0, y: 0 };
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
    logicalOnlyGroups: 0,
    sourceRouteCount: document.routes.length,
    retainedRouteCount: 0,
    targetDeviceCount: instances.length,
  };

  for (const source of document.instances) {
    if (!PORT_SYMBOLS.has(source.symbolId) || !source.placement) continue;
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
      (terminal ? portByName.get(terminal.name) : undefined) ??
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
      const sourceNetId = netIdByTerminal.get(`${source.id}:${pin.pinName}`);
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
    const netName = annotation.netId
      ? byNetId.get(annotation.netId)
      : undefined;
    const port = terminal
      ? portByName.get(terminal.name)
      : netName
        ? portByNet.get(netName)
        : undefined;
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
    if (anchoredInstance && PORT_SYMBOLS.has(anchoredInstance.symbolId)) {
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
    const netName = byNetId.get(route.netId);
    for (const endpoint of [
      route.start,
      ...route.legs.flatMap((leg) =>
        leg.to.kind === "endpoint" ? [leg.to.endpoint] : [],
      ),
    ])
      drawn.add(endpointKey(endpoint));
    if (!netName || !netSet.has(netName)) continue;
    const steps = route.legs.map((leg) =>
      leg.to.kind === "bend"
        ? {
            kind: "bend" as const,
            bendId: leg.to.bendId,
            position: { ...leg.to.position },
          }
        : exact(leg.to.endpoint),
    );
    for (const endpoint of [
      route.start,
      ...route.legs.flatMap((leg) =>
        leg.to.kind === "endpoint" ? [leg.to.endpoint] : [],
      ),
    ]) {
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
      steps,
    });
  }
  geometry.retainedRouteCount = geometry.routes.length;

  const connectivity = captureSourceConnectivity(project)[documentIndex]!;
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
  geometry.logicalOnlyGroups = connectivity.connections.unrouted.length;

  for (const junction of document.junctions) {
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
    if (drawn.has(`t:${instance.id}:${bulk.sourcePinName}`)) continue;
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
        `${instance.reference}'s bulk is on ${bulk.netName} with no wire; eda-source v1 draws an undrawn bulk only to its source or to a port`,
      );
  }

  const points = [
    ...instances.map((item) => item.sourcePosition),
    ...geometry.junctions.map((item) => item.sourcePosition),
    ...geometry.portOccurrences.map((item) => item.sourcePosition),
    ...geometry.internalNetMarkers.map((item) => item.sourcePosition),
    ...geometry.routes.flatMap((route) =>
      route.steps.flatMap((step) =>
        step.kind === "bend" ? [step.position] : [],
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
  return unresolved ? null : geometry;
}
