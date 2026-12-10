import {
  electricalTopologyHash,
  isSchematicAnnotationVisible,
  instanceSupportsBodyFill,
  resolveAnnotationPresentation,
  resolveDocumentStyleProfile,
  resolveDocumentLogicalNets,
  resolveEndpointConnection,
  resolveMosBulkConnection,
  resolveDraftingObjectGeometry,
  resolveDocumentRoutingGeometry,
  resolveVisualAnchor,
  referencedDocumentId,
  endpointKey,
  resolveAnnotationText,
  type ResolvedDocumentRoutingGeometry,
} from "@icm/derived";
import {
  transformPoint,
  flattenRichText,
  resolveDrawingOrder,
} from "@icm/model";
import type {
  Annotation,
  CircuitProject,
  DerivedPoint,
  DerivedRect,
  Point,
  Rect,
  SchematicDocument,
} from "@icm/model";
import {
  resolveInstanceSymbol,
  variantHiddenPinNames,
  type SymbolPin,
  type SymbolResolver,
} from "@icm/symbols";

import { utf8ByteLength } from "./platform.js";
import {
  agentProjectDiagnostics,
  agentVisualDiagnostics,
} from "./diagnostics.js";
import {
  AGENT_SNAPSHOT_VERSION,
  AgentBootstrapSnapshotSchema,
  AgentGeometryObjectSchema,
  AgentSessionSnapshotSchema,
} from "./schema.js";
import type {
  AgentBootstrapSnapshot,
  AgentDiagnostic,
  AgentSessionSnapshot,
  AgentSnapshotDocument,
  AgentSnapshotInstanceLabel,
} from "./schema.js";

export interface BuildAgentSessionSnapshotOptions {
  project?: CircuitProject;
  document: SchematicDocument;
  resolver: SymbolResolver;
  includeSourceSpans?: boolean;
  /**
   * List each part's labels on its record (#1518). Asked for, because
   * released clients parse the instance record strictly.
   */
  instanceLabels?: boolean;
  /** Opt-in presentation facts for clients that can read them. */
  drawingPresentation?: boolean;
}

export interface BuildAgentBootstrapSnapshotOptions {
  project?: CircuitProject;
  document: SchematicDocument;
}

/**
 * Where each annotation's text stands as the canvas draws it (#1414): the
 * point its alignment end is on and the box its glyphs fill, measured as
 * label placement measures them. A label the canvas does not draw (hidden,
 * or its part in the tray) has none. The Cell's routing is resolved once.
 */
export function agentAnnotationTextMeasure(
  document: SchematicDocument,
  resolver: SymbolResolver,
): (
  annotation: Annotation,
) => { position: DerivedPoint; bounds: DerivedRect } | undefined {
  let context:
    | {
        style: ReturnType<typeof resolveDocumentStyleProfile>;
        routing: ReturnType<typeof resolveDocumentRoutingGeometry>;
        logical: ReturnType<typeof resolveDocumentLogicalNets>;
      }
    | undefined;
  return (annotation) => {
    context ??= {
      style: resolveDocumentStyleProfile(document.presentation),
      routing: resolveDocumentRoutingGeometry(document, resolver),
      logical: resolveDocumentLogicalNets(document),
    };
    if (
      !isSchematicAnnotationVisible(
        document,
        annotation,
        context.logical,
        undefined,
        resolver,
      )
    )
      return undefined;
    const drawn = resolveAnnotationPresentation(
      document,
      resolver,
      annotation,
      context.style,
      context.routing,
      context.logical,
    );
    return { position: drawn.position, bounds: drawn.inkBounds };
  };
}

/** Read authored geometry by stable ID without resolving topology or rendering. */
export function selectAgentGeometry(
  document: SchematicDocument,
  objectIds: readonly string[],
  /** Where an annotation's drawn text stands, when asked to measure it. */
  measureText?: (
    annotation: Annotation,
  ) => { position: DerivedPoint; bounds: DerivedRect } | undefined,
): {
  objects: Array<ReturnType<typeof AgentGeometryObjectSchema.parse>>;
  missingObjectIds: string[];
} {
  const objects: Array<ReturnType<typeof AgentGeometryObjectSchema.parse>> = [];
  const missingObjectIds: string[] = [];
  for (const id of [...new Set(objectIds)]) {
    const instance = document.instances.find((item) => item.id === id);
    if (instance) {
      objects.push({ kind: "instance", id, placement: instance.placement });
      continue;
    }
    const route = document.routes.find((item) => item.id === id);
    if (route) {
      objects.push({
        kind: "route",
        id,
        netId: route.netId,
        ...(route.members ? { members: structuredClone(route.members) } : {}),
        start: route.start,
        legs: route.legs,
        ...(route.presentation ? { presentation: route.presentation } : {}),
      });
      continue;
    }
    const junction = document.junctions.find((item) => item.id === id);
    if (junction) {
      objects.push({
        kind: "junction",
        id,
        netId: junction.netId,
        ...(junction.members
          ? { members: structuredClone(junction.members) }
          : {}),
        position: junction.position,
      });
      continue;
    }
    const annotation = document.annotations.find((item) => item.id === id);
    if (annotation) {
      const text = measureText?.(annotation);
      objects.push({
        kind: "annotation",
        id,
        anchor: annotation.anchor,
        rotation: annotation.rotation,
        alignment: annotation.alignment,
        ...(text ? { text } : {}),
      });
      continue;
    }
    const drafting = document.drafting?.objects.find((item) => item.id === id);
    if (drafting) {
      objects.push({ kind: "drafting", id, object: drafting });
      continue;
    }
    const noConnect = document.noConnects.find((item) => item.id === id);
    if (noConnect) {
      objects.push({ kind: "no-connect", id, object: noConnect });
      continue;
    }
    missingObjectIds.push(id);
  }
  return { objects, missingObjectIds };
}

function stableValue(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(stableValue);
  if (input && typeof input === "object") {
    return Object.fromEntries(
      Object.entries(input as Record<string, unknown>)
        .filter(([, value]) => value !== undefined)
        .sort(([left], [right]) => left.localeCompare(right, "en"))
        .map(([key, value]) => [key, stableValue(value)]),
    );
  }
  return input;
}

export function canonicalSnapshotContent(input: unknown): string {
  return JSON.stringify(stableValue(input));
}

/**
 * Small authoritative context used while connecting. It intentionally avoids
 * connectivity resolution, geometry, diagnostics, source spans, and authored
 * simulation bodies; those remain available through a full Snapshot on demand.
 */
export function buildAgentBootstrapSnapshot(
  options: BuildAgentBootstrapSnapshotOptions,
): AgentBootstrapSnapshot {
  const project = options.project;
  const documents = project
    ? project.documents.map((document) =>
        document.id === options.document.id ? options.document : document,
      )
    : [options.document];
  const content = {
    snapshotVersion: AGENT_SNAPSHOT_VERSION,
    project: {
      id: project?.id ?? `project-${options.document.id}`,
      name: project?.name ?? options.document.name,
      structureRevision: project?.structureRevision ?? 0,
      topDocumentId: project?.topDocumentId ?? options.document.id,
      simulationFolderCount: project?.simulationFolders.length ?? 0,
      documents: documents
        .map((document) => ({
          id: document.id,
          name: document.name,
          revision: document.revision,
          instanceCount: document.instances.length,
          netCount: document.nets.length,
        }))
        .sort((left, right) => left.id.localeCompare(right.id, "en")),
    },
    document: {
      id: options.document.id,
      name: options.document.name,
      revision: options.document.revision,
      instanceCount: options.document.instances.length,
      netCount: options.document.nets.length,
      routeCount: options.document.routes.length,
      junctionCount: options.document.junctions.length,
      annotationCount: options.document.annotations.length,
      noConnectCount: options.document.noConnects.length,
      draftingObjectCount: options.document.drafting?.objects.length ?? 0,
    },
  };
  return AgentBootstrapSnapshotSchema.parse({
    ...content,
    byteLength: utf8ByteLength(canonicalSnapshotContent(content)),
  });
}

function pointBounds(point: Point): Rect {
  return { x: point.x, y: point.y, width: 1, height: 1 };
}

function enclosingBounds(items: readonly Rect[]): Rect | null {
  if (items.length === 0) return null;
  const x = Math.min(...items.map((item) => item.x));
  const y = Math.min(...items.map((item) => item.y));
  const right = Math.max(...items.map((item) => item.x + item.width));
  const bottom = Math.max(...items.map((item) => item.y + item.height));
  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y),
  };
}

function placedInstanceBounds(
  document: SchematicDocument,
  instanceId: string,
  resolver: SymbolResolver,
): Rect | null {
  const instance = document.instances.find((item) => item.id === instanceId);
  if (!instance?.placement) return null;
  // The box reaches round an adder's sign marks as well as its circle.
  const resolved = resolveInstanceSymbol(resolver, instance);
  if (!resolved) return null;
  const box = resolved.definition.viewBox;
  const corners = [
    { x: box.x, y: box.y },
    { x: box.x + box.width, y: box.y },
    { x: box.x, y: box.y + box.height },
    { x: box.x + box.width, y: box.y + box.height },
  ].map((point) =>
    transformPoint(point, instance.placement!.position, instance.placement!),
  );
  const x = Math.min(...corners.map((point) => point.x));
  const y = Math.min(...corners.map((point) => point.y));
  const right = Math.max(...corners.map((point) => point.x));
  const bottom = Math.max(...corners.map((point) => point.y));
  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y),
  };
}

function instanceTarget(
  instance: SchematicDocument["instances"][number],
): string | null {
  const provenance = instance.importProvenance;
  if (provenance) return provenance.sourceTarget;
  const binding = instance.netlist?.binding;
  if (!binding) return null;
  if (binding.kind === "primitive") return `primitive:${binding.deviceClass}`;
  if (binding.kind === "model") return `model:${binding.name}`;
  if (binding.kind === "subcircuit") {
    return `subcircuit:${binding.childDocumentId}`;
  }
  if (binding.kind === "external-subcircuit") {
    return `subcircuit:${binding.definitionId}`;
  }
  return `subcircuit:${binding.name}`;
}

function instanceMasterName(
  options: BuildAgentSessionSnapshotOptions,
  instance: SchematicDocument["instances"][number],
): string | null {
  const binding = instance.netlist?.binding;
  if (binding?.kind === "model" || binding?.kind === "unresolved-subcircuit") {
    return binding.name;
  }
  if (binding?.kind === "subcircuit") {
    return (
      options.project?.documents.find(
        (document) => document.id === binding.childDocumentId,
      )?.netlist?.name ?? null
    );
  }
  if (binding?.kind === "external-subcircuit") {
    return (
      options.project?.externalSubcircuitDefinitions.find(
        (definition) => definition.id === binding.definitionId,
      )?.name ?? null
    );
  }
  return instance.importProvenance?.sourceMasterName ?? null;
}

function projectDocuments(
  options: BuildAgentSessionSnapshotOptions,
): readonly SchematicDocument[] {
  if (!options.project) return [options.document];
  return options.project.documents.map((document) =>
    document.id === options.document.id ? options.document : document,
  );
}

function projectIndex(options: BuildAgentSessionSnapshotOptions) {
  const documents = projectDocuments(options);
  const documentIds = new Set(
    options.project ? documents.map((cell) => cell.id) : [],
  );
  return {
    id: options.project?.id ?? `project-${options.document.id}`,
    name: options.project?.name ?? options.document.name,
    structureRevision: options.project?.structureRevision ?? 0,
    topDocumentId: options.project?.topDocumentId ?? options.document.id,
    externalSubcircuitDefinitions: structuredClone(
      (options.project?.externalSubcircuitDefinitions ?? []).map(
        ({ libraryOrigin: _origin, ...definition }) => definition,
      ),
    ),
    ...(options.project?.modelSources?.length
      ? { modelSources: structuredClone(options.project.modelSources) }
      : {}),
    simulationFolders: structuredClone(
      options.project?.simulationFolders ?? [],
    ),
    documents: [...documents].map((document) => ({
      id: document.id,
      name: document.name,
      instanceCount: document.instances.length,
      netCount: resolveDocumentLogicalNets(document).groups.length,
      references: document.instances
        .flatMap((instance) => {
          const binding = instance.netlist?.binding;
          const targetKind =
            binding?.kind === "subcircuit"
              ? ("internal" as const)
              : binding?.kind === "external-subcircuit"
                ? ("external" as const)
                : binding?.kind === "unresolved-subcircuit"
                  ? ("unresolved" as const)
                  : null;
          const targetName = targetKind
            ? (instanceMasterName(options, instance) ??
              (binding?.kind === "subcircuit"
                ? binding.childDocumentId
                : binding?.kind === "external-subcircuit"
                  ? binding.definitionId
                  : null))
            : null;
          return targetName && targetKind
            ? [
                {
                  instanceId: instance.id,
                  targetName,
                  targetKind,
                  targetDocumentId: referencedDocumentId(instance, documentIds),
                  targetDefinitionId:
                    binding?.kind === "external-subcircuit"
                      ? binding.definitionId
                      : null,
                },
              ]
            : [];
        })
        .sort((left, right) =>
          left.instanceId.localeCompare(right.instanceId, "en"),
        ),
    })),
  };
}

function diagnosticSnapshot(
  project: CircuitProject | undefined,
  document: SchematicDocument,
  resolver: SymbolResolver,
): AgentDiagnostic[] {
  return project
    ? agentProjectDiagnostics(project, resolver, document.id, document.revision)
    : agentVisualDiagnostics(document, resolver);
}

/**
 * The labels that name or value each wanted part (#1518), by Instance id:
 * its Reference, Value and parameter labels, and a Cell Pin marker's name
 * label. Text and visibility are the canvas's; the position is the resolved
 * anchor, the point a move-annotation position sets. Routes are resolved only
 * for a label hung on one. Asked for, a full Snapshot grows by about 130
 * bytes a label, 1–4% on the example and Gallery fixtures.
 */
function instanceLabels(
  document: SchematicDocument,
  resolver: SymbolResolver,
  logicalNets: ReturnType<typeof resolveDocumentLogicalNets>,
  wanted: (instanceId: string) => boolean,
  routingGeometry?: ResolvedDocumentRoutingGeometry,
): Map<string, AgentSnapshotInstanceLabel[]> {
  const markerByTerminal = new Map<string, string>();
  for (const terminal of document.netlist?.terminals ?? [])
    for (const instanceId of terminal.interfaceInstanceIds)
      markerByTerminal.set(terminal.id, instanceId);
  let routing = routingGeometry;
  const labels = new Map<string, AgentSnapshotInstanceLabel[]>();
  for (const annotation of [...document.annotations].sort((left, right) =>
    left.id.localeCompare(right.id, "en"),
  )) {
    const binding = annotation.binding;
    const instanceId =
      binding?.kind === "instance-reference" ||
      binding?.kind === "instance-value"
        ? binding.instanceId
        : binding?.kind === "cell-terminal-name"
          ? markerByTerminal.get(binding.terminalId)
          : // An older drawing's literal part label hangs on its part.
            !binding &&
              (annotation.kind === "instance-label" ||
                annotation.kind === "instance-value") &&
              annotation.anchor.kind === "object"
            ? annotation.anchor.objectId
            : undefined;
    if (instanceId === undefined || !wanted(instanceId)) continue;
    const text = resolveAnnotationText(
      document,
      annotation,
      logicalNets,
      resolver,
    );
    if (annotation.anchor.kind === "route")
      routing ??= resolveDocumentRoutingGeometry(document, resolver);
    const list = labels.get(instanceId) ?? [];
    list.push({
      id: annotation.id,
      kind: annotation.kind,
      ...(binding?.kind === "instance-value" && binding.parameter !== undefined
        ? { parameter: binding.parameter }
        : {}),
      visible: isSchematicAnnotationVisible(
        document,
        annotation,
        logicalNets,
        text,
        resolver,
      ),
      resolvedText: flattenRichText(text),
      position: {
        ...resolveVisualAnchor(document, resolver, annotation.anchor, routing)
          .position,
      },
    });
    labels.set(instanceId, list);
  }
  return labels;
}

/** Resolve only selected instances; no route rendering, diagnostics or source tree. */
export function selectAgentInstances(
  options: BuildAgentSessionSnapshotOptions,
  instanceIds?: readonly string[],
  logicalNets = resolveDocumentLogicalNets(options.document),
  routingGeometry?: ResolvedDocumentRoutingGeometry,
): AgentSnapshotDocument["instances"] {
  const { document, resolver } = options;
  const labelsByInstance = options.instanceLabels
    ? instanceLabels(
        document,
        resolver,
        logicalNets,
        (id) => !instanceIds || instanceIds.includes(id),
        routingGeometry,
      )
    : new Map<string, AgentSnapshotInstanceLabel[]>();
  const terminalNetByKey = new Map<string, string>();
  for (const net of document.nets) {
    for (const terminal of net.terminals) {
      terminalNetByKey.set(
        endpointKey({ kind: "terminal", ...terminal }),
        logicalNets.byBaseNetId.get(net.id)?.id ?? net.id,
      );
    }
  }
  const instances = [...document.instances]
    .filter((instance) => !instanceIds || instanceIds.includes(instance.id))
    .sort((left, right) => left.id.localeCompare(right.id, "en"))
    .map((instance) => {
      const resolved = resolver.resolve(
        instance.symbolId,
        instance.symbolVariantId,
      );
      const pinByName = new Map<string, SymbolPin | undefined>(
        (resolved?.definition.pins ?? []).map((pin) => [pin.name, pin]),
      );
      for (const net of document.nets) {
        for (const terminal of net.terminals) {
          if (
            terminal.instanceId === instance.id &&
            !pinByName.has(terminal.pinName)
          ) {
            pinByName.set(terminal.pinName, undefined);
          }
        }
      }
      const hidden = variantHiddenPinNames(resolved?.variant);
      const parameters = Object.fromEntries(
        Object.entries(instance.netlist?.parameters ?? {}).sort(
          ([left], [right]) => left.localeCompare(right, "en"),
        ),
      );
      const target = instanceTarget(instance);
      const model = target?.toLowerCase().startsWith("model:")
        ? target.slice("model:".length)
        : null;
      // Snapshot clients read the binding's target through the existing wire shape.
      const binding = instance.netlist?.binding;
      const snapshotBinding =
        binding?.kind === "model"
          ? {
              kind: binding.kind,
              deviceClass: binding.deviceClass,
              name: binding.name,
            }
          : binding;
      const mosBulk = resolveMosBulkConnection(document, instance, logicalNets);
      // A Cell Pin marker carries no Reference: its name is its terminal's.
      const cellTerminal = document.netlist?.terminals.find((terminal) =>
        terminal.interfaceInstanceIds.includes(instance.id),
      );
      return {
        id: instance.id,
        reference: instance.reference ?? null,
        ...(cellTerminal
          ? {
              cellTerminal: {
                id: cellTerminal.id,
                name: cellTerminal.name,
                direction: cellTerminal.direction,
              },
            }
          : {}),
        masterName: instanceMasterName(options, instance),
        symbolId: instance.symbolId,
        symbolVariantId: instance.symbolVariantId ?? null,
        target,
        model,
        parameters,
        ...(instance.styleOverride
          ? { styleOverride: structuredClone(instance.styleOverride) }
          : {}),
        ...(options.drawingPresentation
          ? {
              supportsBodyFill: instanceSupportsBodyFill(instance, resolver),
              ...(instance.bodyFill
                ? { bodyFill: structuredClone(instance.bodyFill) }
                : {}),
            }
          : {}),
        ...(instance.signalFlowParameters
          ? {
              signalFlowParameters: structuredClone(
                instance.signalFlowParameters,
              ),
            }
          : {}),
        ...(instance.netlist
          ? {
              netlist: {
                ...(instance.netlist.control
                  ? { control: structuredClone(instance.netlist.control) }
                  : {}),
                ...(snapshotBinding ? { binding: snapshotBinding } : {}),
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
        placement: instance.placement
          ? structuredClone(instance.placement)
          : null,
        bounds: placedInstanceBounds(document, instance.id, resolver),
        pins: [...pinByName.entries()]
          .sort(([left], [right]) => left.localeCompare(right, "en"))
          .map(([name, pin]) => {
            const effectivePin =
              resolved?.variant?.auxiliaryPins?.find(
                (candidate) => candidate.name === name,
              ) ?? pin;
            const connection = resolveEndpointConnection(document, resolver, {
              kind: "terminal",
              instanceId: instance.id,
              pinName: name,
            });
            const members =
              cellTerminal?.signal && name === "P"
                ? cellTerminal.signal.members
                : pin?.signalMembers;
            const memberNet = (memberId?: string) =>
              terminalNetByKey.get(
                endpointKey({
                  kind: "terminal",
                  instanceId: instance.id,
                  pinName: name,
                  ...(memberId ? { memberId } : {}),
                }),
              ) ?? null;
            const drawnName = pin?.presentation.displayName;
            return {
              name,
              ...(drawnName && drawnName !== name ? { drawnName } : {}),
              ...(members && members.length > 1
                ? {
                    members: members.map((member) => ({
                      id: member.id,
                      name: member.name,
                      netId: memberNet(member.id),
                    })),
                  }
                : {}),
              role: pin?.role ?? null,
              direction: effectivePin?.direction ?? null,
              visibility: pin
                ? hidden.has(name)
                  ? ("conditional" as const)
                  : pin.presentation.visibility
                : ("unknown" as const),
              localPosition: effectivePin ? { ...effectivePin.at } : null,
              connection: connection
                ? {
                    contactPoint: { ...connection.contactPoint },
                    gridLanding: { ...connection.gridLanding },
                    escapePath: connection.escapePath.map((point) => ({
                      ...point,
                    })),
                    outward: connection.outward
                      ? { ...connection.outward }
                      : null,
                  }
                : null,
              netId: memberNet(),
            };
          }),
        ...(mosBulk
          ? {
              mosBulk: {
                status: mosBulk.status,
                netId: mosBulk.net
                  ? (logicalNets.byBaseNetId.get(mosBulk.net.id)?.id ??
                    mosBulk.net.id)
                  : null,
              },
            }
          : {}),
        ...(options.includeSourceSpans && instance.sourceRef
          ? { sourceRef: structuredClone(instance.sourceRef) }
          : {}),
        ...(labelsByInstance.has(instance.id)
          ? { annotations: labelsByInstance.get(instance.id)! }
          : {}),
      };
    });

  return instances;
}

function documentSnapshot(
  options: BuildAgentSessionSnapshotOptions,
  diagnosticsFor: typeof diagnosticSnapshot,
): AgentSnapshotDocument {
  const { document, resolver } = options;
  const logicalNets = resolveDocumentLogicalNets(document);
  const routingGeometry = resolveDocumentRoutingGeometry(document, resolver);
  const instances = selectAgentInstances(
    options,
    undefined,
    logicalNets,
    routingGeometry,
  );
  const routes = [...document.routes]
    .sort((left, right) => left.id.localeCompare(right.id, "en"))
    .map((route) => {
      const geometry = routingGeometry.routes.get(route.id);
      return {
        id: route.id,
        netId: logicalNets.byBaseNetId.get(route.netId)?.id ?? route.netId,
        ...(route.members
          ? {
              members: route.members.map((member) => ({
                ...member,
                netId:
                  logicalNets.byBaseNetId.get(member.netId)?.id ?? member.netId,
              })),
            }
          : {}),
        start: structuredClone(route.start),
        legs: structuredClone(route.legs),
        ...(route.presentation ? { presentation: route.presentation } : {}),
        ...(route.styleOverride
          ? { styleOverride: structuredClone(route.styleOverride) }
          : {}),
        polyline: geometry ? [...geometry.centerline] : null,
      };
    });

  const bounds = enclosingBounds([
    ...instances.flatMap((instance) =>
      instance.bounds ? [instance.bounds] : [],
    ),
    ...document.junctions.map((junction) => pointBounds(junction.position)),
    ...document.annotations.map((annotation) =>
      pointBounds(
        annotation.anchor.kind === "free"
          ? annotation.anchor.position
          : annotation.anchor.fallbackPosition,
      ),
    ),
    ...routes.flatMap(
      (route) => route.polyline?.map((point) => pointBounds(point)) ?? [],
    ),
  ]);

  return {
    id: document.id,
    name: document.name,
    revision: document.revision,
    sourceStatus: document.sourceStatus,
    ...(document.sourceBinding
      ? {
          sourceBinding: {
            cellName: document.sourceBinding.cellName,
            ...(options.includeSourceSpans
              ? { sourceRef: structuredClone(document.sourceBinding.sourceRef) }
              : {}),
          },
        }
      : {}),
    bounds,
    ...(document.netlist ? { netlist: structuredClone(document.netlist) } : {}),
    ...(document.mosBulkDefaults
      ? { mosBulkDefaults: structuredClone(document.mosBulkDefaults) }
      : {}),
    ...(document.inductorCouplings?.length
      ? { inductorCouplings: inductorCouplingSnapshot(document) }
      : {}),
    presentation: structuredClone(document.presentation),
    ...(options.drawingPresentation
      ? { drawingOrder: resolveDrawingOrder(document) }
      : {}),
    cellInterface: document.netlist
      ? {
          name: document.netlist.name,
          terminals: document.netlist.terminals.map((terminal) => ({
            ...terminal,
          })),
        }
      : null,
    instances,
    nets: [...logicalNets.groups].map((net) => ({
      id: net.id,
      name: net.name ?? null,
      scope: net.scope ?? "local",
      powerDomain: net.powerDomain,
      terminals: document.nets
        .filter((baseNet) => net.baseNetIds.includes(baseNet.id))
        .flatMap((baseNet) => baseNet.terminals)
        .sort(
          (left, right) =>
            left.instanceId.localeCompare(right.instanceId, "en") ||
            left.pinName.localeCompare(right.pinName, "en"),
        ),
      routeIds: document.routes
        .filter((route) =>
          (route.members ?? [route]).some((member) =>
            net.baseNetIds.includes(member.netId),
          ),
        )
        .map((route) => route.id)
        .sort((left, right) => left.localeCompare(right, "en")),
      junctionIds: document.junctions
        .filter((junction) =>
          (junction.members ?? [junction]).some((member) =>
            net.baseNetIds.includes(member.netId),
          ),
        )
        .map((junction) => junction.id)
        .sort((left, right) => left.localeCompare(right, "en")),
    })),
    routes,
    junctions: [...document.junctions]
      .sort((left, right) => left.id.localeCompare(right.id, "en"))
      .map((junction) => ({
        ...withoutKeptStyle(junction),
        netId:
          logicalNets.byBaseNetId.get(junction.netId)?.id ?? junction.netId,
        ...(junction.members
          ? {
              members: junction.members.map((member) => ({
                ...member,
                netId:
                  logicalNets.byBaseNetId.get(member.netId)?.id ?? member.netId,
              })),
            }
          : {}),
      })),
    noConnects: [...document.noConnects]
      .sort((left, right) => left.id.localeCompare(right.id, "en"))
      .map((noConnect) => withoutKeptStyle(noConnect)),
    annotations: [...document.annotations]
      .sort((left, right) => left.id.localeCompare(right.id, "en"))
      .map((annotation) => ({
        ...withoutKeptStyle(annotation),
        resolvedText: flattenRichText(
          resolveAnnotationText(document, annotation, logicalNets, resolver),
        ),
      })),
    // ADR 0010 WP-R4: each drafting object carries its canonical shape plus the
    // derived resolved geometry (position(s)/bounds/diagnostics) from the
    // single resolveDraftingObjectGeometry entry; the Document's anchor JSON is
    // unchanged.
    drafting: {
      objects: [...(document.drafting?.objects ?? [])]
        .sort((left, right) => left.id.localeCompare(right.id, "en"))
        .map((object) => {
          const geometry = resolveDraftingObjectGeometry(
            document,
            resolver,
            object,
          );
          return {
            object: withoutKeptStyle(object),
            resolvedGeometry: geometry,
            diagnostics: geometry.diagnostics,
          };
        }),
    },
    layoutGroups: [...document.layoutGroups]
      .sort((left, right) => left.id.localeCompare(right.id, "en"))
      .map((group) => structuredClone(group)),
    constraints: [...document.constraints]
      .sort((left, right) => left.id.localeCompare(right.id, "en"))
      .map((constraint) => structuredClone(constraint)),
    diagnostics: diagnosticsFor(options.project, document, resolver),
  };
}

/** The Document's couplings, in its order, each member named by Reference. */
function inductorCouplingSnapshot(
  document: SchematicDocument,
): NonNullable<AgentSnapshotDocument["inductorCouplings"]> {
  const references = new Map(
    document.instances.map((instance) => [
      instance.id,
      instance.reference ?? null,
    ]),
  );
  return (document.inductorCouplings ?? []).map((coupling) => ({
    id: coupling.id,
    name: coupling.name,
    members: [
      {
        instanceId: coupling.members[0].instanceId,
        reference: references.get(coupling.members[0].instanceId) ?? null,
        dotPin: coupling.members[0].dotPin,
      },
      {
        instanceId: coupling.members[1].instanceId,
        reference: references.get(coupling.members[1].instanceId) ?? null,
        dotPin: coupling.members[1].dotPin,
      },
    ],
    k: coupling.k,
    ...(coupling.arrow === false ? { arrow: false as const } : {}),
  }));
}

/**
 * The Agent view leaves out the Document style a copied object keeps; an edit
 * that states none keeps it, so reading and writing back loses nothing.
 */
function withoutKeptStyle<T extends { documentStyle?: unknown }>(object: T): T {
  const copy = structuredClone(object);
  delete copy.documentStyle;
  return copy;
}

export function buildAgentSessionSnapshot(
  options: BuildAgentSessionSnapshotOptions,
): AgentSessionSnapshot {
  return assembleAgentSessionSnapshot(options, diagnosticSnapshot);
}

/** Internal service path, with the same document projection and canonical bytes. */
export default function assembleAgentSessionSnapshot(
  options: BuildAgentSessionSnapshotOptions,
  diagnosticsFor: typeof diagnosticSnapshot,
): AgentSessionSnapshot {
  const content = {
    project: projectIndex(options),
    document: documentSnapshot(options, diagnosticsFor),
  };
  const canonical = canonicalSnapshotContent(content);
  // ADR 0010: the Snapshot identity hash covers only electrical facts
  // (instances and pin inventory, Nets and their terminal membership,
  // hierarchical edges). Placement, route geometry, Junction placement,
  // annotations, drafting objects, and diagnostics never change it, so
  // an electrically identical Document hashes identically across presentation
  // edits. When only a single Document is available (no Project view), the
  // hash is computed over that one Document's electrical projection.
  const projectView: Pick<
    CircuitProject,
    "id" | "topDocumentId" | "documents"
  > = options.project ?? {
    id: "anonymous",
    topDocumentId: options.document.id,
    documents: [options.document],
  };
  const topologyHash = electricalTopologyHash(projectView);
  return AgentSessionSnapshotSchema.parse({
    snapshotVersion: AGENT_SNAPSHOT_VERSION,
    electricalTopologyHash: topologyHash,
    byteLength: utf8ByteLength(canonical),
    ...content,
  });
}
