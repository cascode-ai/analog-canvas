import {
  routeElectricalConnections,
  routeEndpoints,
  type CircuitProject,
  type Point,
  type RouteEndpoint,
  type SchematicDocument,
} from "@icm/model";
import { endpointKey, resolveEndpointPoint } from "@icm/derived";
import type { SymbolResolver } from "@icm/symbols";
import { isMarkerSymbol, type EdaSourceReport } from "./eda-source-device.js";
import { edaSourcePortAnnotationPlacement } from "./eda-source-port-annotation.js";
import type {
  EdaSourceV3Endpoint,
  EdaSourceV3Geometry,
  EdaSourceV3Port,
} from "./eda-source-v3-format.js";
import {
  captureSourceConnectivity,
  type SourceConnectivity,
} from "./source-connectivity.js";

export interface EdaSourceV3DrawingInput {
  resolver: SymbolResolver;
  block: EdaSourceReport;
  followers: ReadonlySet<string>;
  markers: ReadonlyMap<
    string,
    { portId: string; members: ReadonlyMap<string, string> }
  >;
  annotationPorts: ReadonlyMap<string, EdaSourceV3Port>;
  endpointNets: ReadonlyMap<string, string>;
  netId: (baseNetId: string) => string | undefined;
}

type EncodedEndpoint =
  SourceConnectivity["connections"]["contacts"][number][number];

function decodeEndpoint(item: EncodedEndpoint): RouteEndpoint {
  return "terminal" in item
    ? {
        kind: "terminal",
        instanceId: item.terminal[0],
        pinName: item.terminal[1],
        ...(item.memberId ? { memberId: item.memberId } : {}),
      }
    : {
        kind: "junction",
        junctionId: item.junction,
        ...(item.memberId ? { memberId: item.memberId } : {}),
      };
}

function drawingBounds(points: readonly Point[]) {
  const [origin] = points;
  const bounds = {
    minX: origin?.x ?? 0,
    maxX: origin?.x ?? 0,
    minY: origin?.y ?? 0,
    maxY: origin?.y ?? 0,
  };
  for (const point of points) {
    bounds.minX = Math.min(point.x, bounds.minX);
    bounds.minY = Math.min(point.y, bounds.minY);
    bounds.maxX = Math.max(point.x, bounds.maxX);
    bounds.maxY = Math.max(point.y, bounds.maxY);
  }
  return bounds;
}

export function buildEdaSourceV3Geometry(
  project: CircuitProject,
  document: SchematicDocument,
  drawing: EdaSourceV3DrawingInput,
  ports: readonly EdaSourceV3Port[],
): EdaSourceV3Geometry {
  const {
    resolver,
    block,
    followers,
    markers,
    annotationPorts,
    endpointNets,
    netId,
  } = drawing;
  const geometry: EdaSourceV3Geometry = {
    coordinateSystem: "Analog Canvas source coordinates (x right, y down)",
    bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    portOccurrences: [],
    internalNetMarkers: [],
    junctions: [],
    routes: [],
    contacts: [],
    unrouted: [],
    omittedDrawing: [],
  };
  const netByMarker = new Map<
    string,
    { pinName: string; netId: string; memberId?: string }
  >();
  for (const net of document.nets) {
    const canonical = netId(net.id);
    if (!canonical) continue;
    for (const { instanceId, pinName, memberId } of net.terminals)
      if (!netByMarker.has(instanceId))
        netByMarker.set(instanceId, {
          pinName,
          netId: canonical,
          ...(memberId ? { memberId } : {}),
        });
  }
  const recognizedMarkers = new Set<string>();
  const portByNet = new Map(
    ports.flatMap((port) =>
      port.members.length === 1
        ? [[port.members[0]!.netId, port.id] as const]
        : [],
    ),
  );
  for (const instance of document.instances) {
    if (!isMarkerSymbol(instance.symbolId) || !instance.placement) continue;
    const connection = netByMarker.get(instance.id);
    if (!connection) {
      block(
        "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        [instance.id],
        "Placed port or power marker has no Net",
      );
      continue;
    }
    const { pinName, memberId } = connection;
    const sourcePoint = resolveEndpointPoint(document, resolver, {
      kind: "terminal",
      instanceId: instance.id,
      pinName,
      ...(memberId ? { memberId } : {}),
    });
    if (!sourcePoint) {
      block(
        "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        [instance.id],
        "Port or power marker has no drawn contact",
      );
      continue;
    }
    const common = {
      occurrenceId: instance.id,
      sourceSymbolId: instance.symbolId,
      sourcePoint,
      sourceTransform: {
        rotation: instance.placement.rotation,
        mirror: instance.placement.mirror,
      },
    };
    const portId =
      markers.get(instance.id)?.portId ?? portByNet.get(connection.netId);
    if (portId) geometry.portOccurrences.push({ ...common, portId });
    else
      geometry.internalNetMarkers.push({ ...common, netId: connection.netId });
    recognizedMarkers.add(instance.id);
  }

  const memberFor = (endpoint: RouteEndpoint, member: string | undefined) =>
    member &&
    (endpoint.kind === "terminal"
      ? (markers.get(endpoint.instanceId)?.members.get(member) ?? member)
      : member);
  const exactEndpoint = (
    endpoint: RouteEndpoint,
    drawn: boolean,
  ): EdaSourceV3Endpoint | undefined => {
    const point = resolveEndpointPoint(document, resolver, endpoint);
    const memberId = memberFor(endpoint, endpoint.memberId);
    const member = memberId ? { memberId } : {};
    if (endpoint.kind === "junction") {
      if (point)
        return {
          kind: "junction",
          junctionId: endpoint.junctionId,
          ...member,
          sourcePoint: point,
        };
      block(
        "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        [endpoint.junctionId],
        "Junction has no source point",
      );
      return undefined;
    }
    if (point && recognizedMarkers.has(endpoint.instanceId))
      return {
        kind: "port",
        occurrenceId: endpoint.instanceId,
        ...member,
        sourcePoint: point,
      };
    if (point || (!drawn && followers.has(endpoint.instanceId)))
      return {
        kind: "terminal",
        instanceId: endpoint.instanceId,
        pinName: endpoint.pinName,
        ...member,
        sourcePoint: point ?? null,
      };
    block(
      "EDA_SOURCE_UNRESOLVED_GEOMETRY",
      [endpoint.instanceId],
      endpoint.instanceId + "." + endpoint.pinName + " has no drawn contact",
    );
    return undefined;
  };

  const resolvedNet = (baseNetId: string, objectId: string) => {
    const id = netId(baseNetId);
    if (!id)
      block(
        "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        [objectId],
        "Drawing references missing Net " + baseNetId,
      );
    return id;
  };
  for (const junction of document.junctions) {
    const common = {
      id: junction.id,
      sourcePoint: { ...junction.position },
      role: junction.role ?? ("branch" as const),
    };
    if (junction.members) {
      const members = junction.members.flatMap((member) => {
        const id = resolvedNet(member.netId, junction.id);
        return id ? [{ id: member.id, netId: id }] : [];
      });
      if (members.length === junction.members.length)
        geometry.junctions.push({ ...common, members });
    } else {
      const id = resolvedNet(junction.netId, junction.id);
      if (id) geometry.junctions.push({ ...common, netId: id });
    }
  }

  for (const route of document.routes) {
    const start = exactEndpoint(route.start, true);
    const steps: EdaSourceV3Geometry["routes"][number]["steps"] = [];
    for (const { to } of route.legs)
      if (to.kind === "bend")
        steps.push({ ...to, position: { ...to.position } });
      else {
        const endpoint = exactEndpoint(to.endpoint, true);
        if (endpoint) steps.push(endpoint);
      }
    for (const edge of routeElectricalConnections(route)) {
      const id = resolvedNet(edge.netId, route.id);
      for (const endpoint of edge.endpoints) {
        const expected = endpointNets.get(endpointKey(endpoint));
        if (id && expected !== id)
          block(
            "EDA_SOURCE_UNRESOLVED_GEOMETRY",
            [route.id],
            "Route " +
              route.id +
              " member " +
              endpointKey(endpoint) +
              " has no matching Net",
          );
      }
    }
    if (!start || steps.length !== route.legs.length) continue;
    const common = {
      id: route.id,
      presentation: route.presentation ?? ("wire" as const),
      start,
      steps,
    };
    if (route.members) {
      const [from, to] = routeEndpoints(route);
      const members = route.members.flatMap((member) => {
        const id = netId(member.netId);
        return id
          ? [
              {
                id: member.id,
                netId: id,
                startMemberId: memberFor(from, member.startMemberId)!,
                endMemberId: memberFor(to, member.endMemberId)!,
              },
            ]
          : [];
      });
      if (members.length === route.members.length)
        geometry.routes.push({ ...common, members });
    } else {
      const id = netId(route.netId);
      if (id) geometry.routes.push({ ...common, netId: id });
    }
  }

  const [connectivity] = captureSourceConnectivity(project, [document]);
  const group = (
    records: EncodedEndpoint[],
    kind: "contacts" | "unrouted",
    index: number,
  ) => {
    const raw = records.map(decodeEndpoint);
    const ids = new Set(
      raw.map((endpoint) => endpointNets.get(endpointKey(endpoint))),
    );
    const [id] = ids;
    if (!id || ids.size !== 1) {
      block(
        "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        [document.id],
        kind + " group " + index + " has inconsistent Net membership",
      );
      return;
    }
    const endpoints = raw.flatMap((record) => {
      const endpoint = exactEndpoint(record, kind === "contacts");
      return endpoint ? [endpoint] : [];
    });
    if (endpoints.length !== raw.length) return;
    if (kind === "contacts")
      geometry.contacts.push({ id: "contact-" + index, netId: id, endpoints });
    else geometry.unrouted.push({ netId: id, endpoints });
  };
  for (const kind of ["contacts", "unrouted"] as const)
    connectivity?.connections[kind].forEach((records, index) =>
      group(records, kind, index),
    );

  const junctionsById = new Map(
    document.junctions.map((item) => [item.id, item]),
  );
  const occupied = new Set([
    ...document.routes.map(({ id }) => id),
    ...junctionsById.keys(),
  ]);
  const annotationGeometryId = (name: string, annotationId: string) => {
    let id = name + ":" + annotationId;
    while (occupied.has(id)) id = name + ":" + id;
    occupied.add(id);
    return id;
  };
  for (const annotation of document.annotations) {
    const port = annotationPorts.get(annotation.id);
    if (port) {
      const [member] = port.members;
      const anchor = annotation.anchor;
      const anchored =
        anchor.kind === "object"
          ? junctionsById.get(anchor.objectId)
          : undefined;
      if (
        !member ||
        port.members.length !== 1 ||
        (anchored &&
          (anchored.members || netId(anchored.netId) !== member.netId))
      ) {
        block(
          "EDA_SOURCE_UNRESOLVED_GEOMETRY",
          [port.id, annotation.id],
          "Power Label " +
            annotation.id +
            " does not have a scalar anchor on Cell Pin " +
            port.name,
        );
        continue;
      }
      const { start, end, sourceTransform } = edaSourcePortAnnotationPlacement(
        annotation,
        anchored?.position,
      );
      const junctionId =
        anchored?.id ?? annotationGeometryId("port-junction", annotation.id);
      if (!anchored)
        geometry.junctions.push({
          id: junctionId,
          netId: member.netId,
          role: "label-anchor",
          sourcePoint: start,
        });
      geometry.portOccurrences.push({
        occurrenceId: annotation.id,
        portId: port.id,
        sourceSymbolId: annotation.kind,
        sourcePoint: end,
        sourceTransform,
      });
      geometry.routes.push({
        id: annotationGeometryId("port-stub", annotation.id),
        netId: member.netId,
        presentation: "wire",
        start: { kind: "junction", junctionId, sourcePoint: start },
        steps: [
          { kind: "port", occurrenceId: annotation.id, sourcePoint: end },
        ],
      });
      continue;
    }
    if (
      annotation.kind !== "instance-label" &&
      annotation.kind !== "instance-value"
    )
      geometry.omittedDrawing.push({
        objectId: annotation.id,
        kind: annotation.kind,
        reason: "Annotation artwork; naming evidence is carried by the Net",
      });
  }
  for (const object of document.drafting?.objects ?? [])
    geometry.omittedDrawing.push({
      objectId: object.id,
      kind: "drafting",
      reason: "Drawing-only object",
    });
  for (const mark of document.noConnects)
    geometry.omittedDrawing.push({
      objectId: mark.id,
      kind: "no-connect",
      reason: "The export keeps the unconnected node",
    });
  geometry.bounds = drawingBounds([
    ...document.instances.flatMap((instance) =>
      instance.placement ? [instance.placement.position] : [],
    ),
    ...geometry.junctions.map((item) => item.sourcePoint),
    ...geometry.portOccurrences.map((item) => item.sourcePoint),
    ...geometry.internalNetMarkers.map((item) => item.sourcePoint),
    ...document.routes.flatMap((item) =>
      item.legs.flatMap(({ to }) => (to.kind === "bend" ? [to.position] : [])),
    ),
  ]);
  return geometry;
}
