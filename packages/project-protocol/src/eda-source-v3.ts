import {
  projectCellInterface,
  scalarConnectivityEvidence,
  type CircuitProject,
  type SchematicDocument,
} from "@icm/model";
import {
  endpointKey,
  resolveCommittedDocumentLogicalNets,
  resolveEndpointPoint,
} from "@icm/derived";
import {
  analyzeDesignNetlist,
  designNetlistPortIds,
  withNetlistPowerMarkerClaims,
  type DesignNetlistCell,
  type DesignNetlistInstance,
} from "@icm/netlist";
import { builtInSymbols, createProjectSymbolResolver } from "@icm/symbols";

import {
  describeEdaSourceDevice,
  writtenAs,
  type EdaSourceReport,
} from "./eda-source-device.js";
import type { EdaSourceDiagnostic, EdaSourceExport } from "./eda-source.js";
import {
  EDA_SOURCE_V3_SCHEMA,
  EdaSourceV3FileSchema,
  type EdaSourceV3Circuit,
  type EdaSourceV3File,
  type EdaSourceV3Instance,
  type EdaSourceV3Port,
} from "./eda-source-v3-format.js";
import {
  buildEdaSourceV3Geometry,
  type EdaSourceV3DrawingInput,
} from "./eda-source-v3-geometry.js";

export type EdaSourceV3Export =
  | (Pick<Extract<EdaSourceExport, { status: "ready" }>, "status" | "file"> & {
      source: EdaSourceV3File;
    })
  | Extract<EdaSourceExport, { status: "blocked" }>;

function sourceNets(
  project: CircuitProject,
  document: SchematicDocument,
  cell: DesignNetlistCell,
) {
  const withClaims = withNetlistPowerMarkerClaims(document, project);
  const logical = resolveCommittedDocumentLogicalNets(withClaims);
  const byName = new Map(cell.nets.map((net) => [net.name, net.id]));
  const namesById = new Map(cell.nets.map((net) => [net.id, net]));
  const netId = (id: string) =>
    logical.byBaseNetId.get(id)?.id ?? namesById.get(id)?.id;

  const endpointNets = new Map<string, string>();
  for (const net of document.nets) {
    const resolved = netId(net.id);
    if (!resolved) continue;
    for (const terminal of net.terminals)
      endpointNets.set(
        endpointKey({ kind: "terminal", ...terminal }),
        resolved,
      );
  }
  for (const junction of document.junctions) {
    if (junction.members)
      for (const member of junction.members) {
        const resolved = netId(member.netId);
        if (resolved)
          endpointNets.set(
            endpointKey({
              kind: "junction",
              junctionId: junction.id,
              memberId: member.id,
            }),
            resolved,
          );
      }
    else {
      const resolved = netId(junction.netId);
      if (resolved)
        endpointNets.set(
          endpointKey({ kind: "junction", junctionId: junction.id }),
          resolved,
        );
    }
  }

  const aliases = new Map<
    string,
    Map<string, { name: string; scope: "local" | "global" }>
  >();
  for (const evidence of scalarConnectivityEvidence(withClaims)) {
    if (evidence.kind !== "name-claim" && evidence.kind !== "net-name-hint")
      continue;
    const id = netId(evidence.netId);
    if (!id) continue;
    const alias =
      evidence.kind === "name-claim"
        ? { name: evidence.name, scope: evidence.scope }
        : {
            name: evidence.sourceName,
            scope: logical.byId.get(id)?.scope ?? ("local" as const),
          };
    let list = aliases.get(id);
    if (!list) {
      list = new Map();
      aliases.set(id, list);
    }
    list.set(JSON.stringify([alias.name, alias.scope]), alias);
  }

  const nets = new Map<string, EdaSourceV3Circuit["nets"][number]>();
  for (const net of cell.nets) {
    const group = logical.byId.get(net.id);
    const name = group?.name ?? net.name;
    const scope = group?.scope ?? net.scope;
    nets.set(net.id, {
      id: net.id,
      name,
      netlistName: net.name,
      scope,
      aliases: [...(aliases.get(net.id)?.values() ?? [])].filter(
        (alias) => alias.name !== name || alias.scope !== scope,
      ),
    });
  }
  for (const group of logical.groups) {
    if (nets.has(group.id)) continue;
    const name = group.name ?? group.id;
    const scope = group.scope ?? "local";
    nets.set(group.id, {
      id: group.id,
      name,
      netlistName: name,
      scope,
      aliases: [...(aliases.get(group.id)?.values() ?? [])].filter(
        (alias) => alias.name !== name || alias.scope !== scope,
      ),
    });
  }
  return { nets: [...nets.values()], byName, netId, endpointNets };
}

function sourcePorts(
  document: SchematicDocument,
  cell: DesignNetlistCell,
  portIds: readonly (string | undefined)[],
  nets: ReturnType<typeof sourceNets>,
  block: EdaSourceReport,
) {
  const byId = new Map(
    document.netlist?.terminals.map((terminal) => [terminal.id, terminal]),
  );
  const markers = new Map<
    string,
    { portId: string; members: ReadonlyMap<string, string> }
  >();
  const annotationPorts = new Map<string, EdaSourceV3Port>();
  const ports: EdaSourceV3Port[] = [];
  for (const formal of projectCellInterface(document.netlist).ports) {
    const terminal = byId.get(formal.id)!;
    const authoredMembers =
      terminal.signal && terminal.signal.members.length > 1
        ? terminal.signal.members
        : [{ id: formal.id, name: formal.name, netId: terminal.netId }];
    const members = authoredMembers.flatMap((member) => {
      const id = nets.netId(member.netId);
      if (!id) {
        block(
          "EDA_SOURCE_NETLIST_ERROR",
          [formal.id, member.id],
          "Cell Pin " + formal.name + " references missing Net " + member.netId,
        );
        return [];
      }
      return [{ id: member.id, name: member.name, netId: id }];
    });

    const port: EdaSourceV3Port = {
      id: formal.id,
      name: formal.name,
      sourceDirection: formal.direction,
      direction: formal.direction === "passive" ? "inout" : formal.direction,
      members,
    };
    for (const authoredId of formal.terminalIds) {
      const authored = byId.get(authoredId)!;
      const other =
        authored.signal && authored.signal.members.length > 1
          ? authored.signal.members
          : [{ id: authored.id, netId: authored.netId }];
      if (
        other.length !== members.length ||
        other.some(
          (member, i) => nets.netId(member.netId) !== members[i]?.netId,
        )
      ) {
        block(
          "EDA_SOURCE_UNSUPPORTED_TERMINALS",
          [formal.id, authored.id],
          "Occurrences of Cell Pin " +
            formal.name +
            " have different member bindings",
        );
        continue;
      }
      const mapped = new Map(other.map(({ id }, i) => [id, members[i]!.id]));
      for (const marker of authored.interfaceInstanceIds)
        markers.set(marker, { portId: formal.id, members: mapped });
      if (authored.interfaceAnnotationId)
        annotationPorts.set(authored.interfaceAnnotationId, port);
    }
    ports.push(port);
  }

  const usedPortIds = new Set(ports.map(({ id }) => id));
  for (const [index, port] of cell.ports.entries()) {
    if (portIds[index]) continue;
    const netId = nets.byName.get(port.netName);
    if (!netId) {
      block(
        "EDA_SOURCE_NETLIST_ERROR",
        [document.id, port.id],
        "Generated port " + port.name + " has no Net",
      );
      continue;
    }
    let id = "generated:" + port.id;
    while (usedPortIds.has(id)) id = "generated:" + id;
    usedPortIds.add(id);
    ports.push({
      id,
      name: port.name,
      sourceDirection: "generated-supply",
      direction: "inout",
      members: [{ id, name: port.name, netId }],
    });
  }
  return { ports, markers, annotationPorts };
}

function sourceInstance(
  project: CircuitProject,
  document: SchematicDocument,
  instance: DesignNetlistInstance,
  source: SchematicDocument["instances"][number] | undefined,
  drawing: EdaSourceV3DrawingInput,
  netByName: ReadonlyMap<string, string>,
): EdaSourceV3Instance | undefined {
  const { block, resolver, followers } = drawing;
  const name = source?.reference ?? instance.reference;
  const written = source && writtenAs(project, source, instance);
  if (!source || !written) {
    block(
      "EDA_SOURCE_UNSUPPORTED_DEVICE",
      [instance.id],
      name +
        " is outside the EDA Source device classes (" +
        instance.deviceClass +
        ")",
    );
    return undefined;
  }
  const placed = source.placement;
  if (!placed && !followers.has(instance.id)) {
    block("EDA_SOURCE_UNPLACED", [instance.id], name + " is not placed");
    return undefined;
  }
  const details = describeEdaSourceDevice(
    project,
    source,
    instance,
    written.deviceClass,
    instance.nodes,
    block,
  );
  if (!details) return undefined;

  const nodes: EdaSourceV3Instance["nodes"] = [];
  for (const node of instance.nodes) {
    const formal = node.sourceTerminal;
    const sourcePinName =
      formal?.canvasPinName ?? node.canvasPinName ?? node.pinName;
    if (written.deviceClass === "subcircuit" && !formal) {
      const cell = written.calls.kind === "cell";
      block(
        cell ? "EDA_SOURCE_UNDRAWN_SUPPLY" : "EDA_SOURCE_UNSUPPORTED_TERMINALS",
        [instance.id],
        name +
          "." +
          sourcePinName +
          (cell
            ? " has no authored Cell Pin in "
            : " has no declared terminal in ") +
          written.calls.name,
      );
      continue;
    }
    const connection = {
      kind: "terminal" as const,
      instanceId: instance.id,
      pinName: sourcePinName,
      ...(formal?.canvasMemberId ? { memberId: formal.canvasMemberId } : {}),
    };
    // Extraction owns effective bindings such as an implicit MOS bulk or a
    // selected supply. The drawing graph can still hold stale membership.
    const netId = netByName.get(node.netName);
    if (!netId) {
      block(
        "EDA_SOURCE_NETLIST_ERROR",
        [instance.id],
        name + "." + sourcePinName + " has no resolved Net",
      );
      continue;
    }
    const sourcePoint = placed
      ? resolveEndpointPoint(document, resolver, connection)
      : null;
    if (placed && !sourcePoint) {
      block(
        "EDA_SOURCE_UNRESOLVED_GEOMETRY",
        [instance.id],
        name + "." + sourcePinName + " has no drawn contact",
      );
      continue;
    }
    nodes.push({
      pinName: details.pinMap[node.pinName]!,
      sourcePinName,
      sourcePoint,
      netId,
      ...(formal && written.deviceClass === "subcircuit"
        ? {
            terminal: {
              id: formal.id,
              name: formal.name,
              memberId: formal.memberId,
            },
          }
        : {}),
    });
  }

  if (nodes.length !== instance.nodes.length) return undefined;
  return {
    id: instance.id,
    reference: name,
    deviceClass: written.deviceClass,
    ...(details.kind ? { kind: details.kind } : {}),
    sourceTarget: instance.target,
    sourceInvocationKind: instance.invocationKind,
    ...(written.deviceClass === "subcircuit"
      ? { sourceSubcircuit: written.calls }
      : {}),
    sourcePosition: placed ? { ...placed.position } : null,
    sourceTransform: placed
      ? { rotation: placed.rotation, mirror: placed.mirror }
      : null,
    nodes,
    sourceParameters: details.parameters,
    sourceLengthUnit: details.sourceLengthUnit,
    sourceReviewedBinding: instance.reviewedExternalBindingId ?? null,
  };
}

/** Write one Cell from the committed Project graph and the ordered netlist extraction. */
export function createEdaSourceV3Export(
  project: CircuitProject,
  documentId: string,
): EdaSourceV3Export {
  const document = project.documents.find((item) => item.id === documentId);
  if (!document)
    throw new Error("Cell " + documentId + " is not in this Project");
  const diagnostics: EdaSourceDiagnostic[] = [];
  const block: EdaSourceReport = (code, objectIds, message) =>
    diagnostics.push({ code, objectIds, message });
  const analysis = analyzeDesignNetlist(project, {
    format: "spice",
    groundPin: "pin",
    rootDocumentId: documentId,
    includeSourceTerminals: true,
  });
  for (const item of analysis.diagnostics)
    if (item.severity === "error")
      block(
        "EDA_SOURCE_NETLIST_ERROR",
        item.objectIds,
        item.message + " (netlist " + item.code + ")",
      );
  for (const coupling of document.inductorCouplings ?? [])
    block(
      "EDA_SOURCE_UNSUPPORTED_COUPLING",
      [coupling.id],
      "inductor coupling " + coupling.id,
    );
  const cell = analysis.ir?.cells.find((item) => item.id === documentId);
  if (!cell) {
    if (!diagnostics.length)
      block(
        "EDA_SOURCE_NETLIST_ERROR",
        [documentId],
        document.name + " has no netlist",
      );
    return { status: "blocked", diagnostics };
  }
  const nets = sourceNets(project, document, cell);
  const { ports, markers, annotationPorts } = sourcePorts(
    document,
    cell,
    designNetlistPortIds(analysis, documentId),
    nets,
    block,
  );
  const instanceGroups = (document.instanceGroups ?? []).map((group) => ({
    ...group,
    leaderId: group.memberIds[0]!,
  }));
  const followers = new Set(
    instanceGroups.flatMap((group) =>
      group.collapsed ? group.memberIds.slice(1) : [],
    ),
  );
  const resolver = createProjectSymbolResolver(project, builtInSymbols);
  const drawing: EdaSourceV3DrawingInput = {
    resolver,
    block,
    followers,
    markers,
    annotationPorts,
    endpointNets: nets.endpointNets,
    netId: nets.netId,
  };
  const authored = new Map(document.instances.map((item) => [item.id, item]));
  const instances = cell.instances.flatMap((instance) => {
    const result = sourceInstance(
      project,
      document,
      instance,
      authored.get(instance.id),
      drawing,
      nets.byName,
    );
    return result ? [result] : [];
  });
  const projected = new Set(instances.map((item) => item.id));
  for (const group of instanceGroups)
    for (const memberId of group.memberIds)
      if (!projected.has(memberId))
        block(
          "EDA_SOURCE_UNSUPPORTED_DEVICE",
          [group.id, memberId],
          "Instance group " +
            group.id +
            " has a member " +
            memberId +
            " outside the projected instances",
        );
  if (diagnostics.length) return { status: "blocked", diagnostics };

  const sourceGeometry = buildEdaSourceV3Geometry(
    project,
    document,
    drawing,
    ports,
  );
  if (diagnostics.length) return { status: "blocked", diagnostics };
  const source = EdaSourceV3FileSchema.parse({
    schema: EDA_SOURCE_V3_SCHEMA,
    circuits: [
      {
        cellName: cell.name,
        sourceDocumentId: documentId,
        nets: nets.nets,
        ports,
        instances,
        instanceGroups,
        sourceGeometry,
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
      },
    ],
  });
  return {
    status: "ready",
    source,
    file: {
      name: "eda-source-v3.json",
      mediaType: "application/json",
      text: JSON.stringify(source, null, 2) + "\n",
    },
  };
}
