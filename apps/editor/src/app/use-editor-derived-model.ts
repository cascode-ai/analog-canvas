import { editorSnapshotDerived } from "./editor-snapshot-derived-cache";
import { useMemo } from "react";

import {
  buildProjectSearchIndex,
  endpointKey,
  hasExplicitMosBulkRoute,
  isMosBulkTerminal,
  isVisibleEndpoint,
  resolveCommittedDocumentLogicalNets,
  resolveEndpointConnection,
  traceHierarchyNetView,
} from "@icm/derived";
import type {
  Flightline,
  HierarchyFrame,
  ProjectConnectivityIndex,
} from "@icm/derived";
import { signalEndpointMembers, type WireSource } from "@icm/edit-engine";
import type {
  CircuitProject,
  RouteEndpoint,
  SchematicDocument,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";
import type { RoutingGuidanceView } from "../interaction/interaction-state";

import {
  buildEndpointObjectIndex,
  endpointNetId,
  type EndpointObjectIndex,
  type RouteGeometryRecord,
} from "../features/wiring/route-interaction-geometry";

export interface HighlightedNetOrigin {
  documentId: string;
  netId: string;
  hierarchyPath: readonly HierarchyFrame[];
  endpoint?: RouteEndpoint;
}

interface UseEditorDerivedModelOptions {
  project: CircuitProject;
  document: SchematicDocument;
  resolver: SymbolResolver;
  projectConnectivityIndex: ProjectConnectivityIndex;
  documentStack: readonly HierarchyFrame[];
  highlightedNetOrigin: HighlightedNetOrigin | null;
  selectedHighlightNetId: string | null;
  selectedHighlightEndpoint: RouteEndpoint | undefined;
  searchActive: boolean;
  searchQuery: string;
  hiddenGroupObjects?: ReadonlySet<string> | undefined;
  routingGuidanceView: RoutingGuidanceView;
  wireSource: WireSource | null;
  bulkDrawInstanceId: string | null;
}

function hierarchyPathsMatch(
  left: readonly HierarchyFrame[],
  right: readonly HierarchyFrame[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (frame, index) =>
        frame.parentDocumentId === right[index]?.parentDocumentId &&
        frame.instanceId === right[index]?.instanceId &&
        frame.childDocumentId === right[index]?.childDocumentId,
    )
  );
}

export function displayedRoutingGuidance(
  flightlines: readonly Flightline[],
  view: RoutingGuidanceView,
  focusedNetIds: ReadonlySet<string>,
  highlightedNetId: string | null,
): readonly Flightline[] {
  if (view === "hidden") return [];
  const scoped =
    view === "focused" && focusedNetIds.size > 0
      ? flightlines.filter((flightline) =>
          [flightline.netId, flightline.fromNetId, flightline.toNetId].some(
            (netId) => netId !== null && focusedNetIds.has(netId),
          ),
        )
      : flightlines;
  return highlightedNetId
    ? scoped.filter(
        (flightline) =>
          ![
            flightline.netId,
            flightline.fromNetId,
            flightline.toNetId,
          ].includes(highlightedNetId),
      )
    : scoped;
}

function visibleWireSources(
  document: SchematicDocument,
  resolver: SymbolResolver,
  index: EndpointObjectIndex,
): WireSource[] {
  return [
    ...document.instances.flatMap((instance) => {
      if (!instance.placement) return [];
      const resolved = resolver.resolve(
        instance.symbolId,
        instance.symbolVariantId,
      );
      if (!resolved) return [];
      return resolved.definition.pins
        .filter((pin) =>
          isVisibleEndpoint(
            document,
            resolver,
            {
              kind: "terminal",
              instanceId: instance.id,
              pinName: pin.name,
            },
            index,
          ),
        )
        .flatMap((pin): WireSource[] => {
          const endpoint: RouteEndpoint = {
            kind: "terminal",
            instanceId: instance.id,
            pinName: pin.name,
          };
          const connection = resolveEndpointConnection(
            document,
            resolver,
            endpoint,
            index,
          );
          const members = signalEndpointMembers(
            document,
            resolver,
            endpoint,
            index,
          );
          return connection
            ? [
                {
                  endpoint,
                  connection,
                  netId: endpointNetId(document, endpoint, index),
                  preludeEdits: [],
                  ...(members ? { members, netId: members[0]!.netId } : {}),
                  ...(isMosBulkTerminal(document, endpoint)
                    ? { routePresentation: "bulk-dashed" as const }
                    : {}),
                },
              ]
            : [];
        });
    }),
    ...document.junctions
      .filter((junction) => {
        const role = junction.role ?? "branch";
        return role === "branch" || role === "route-anchor";
      })
      .flatMap((junction): WireSource[] => {
        const endpoint: RouteEndpoint = {
          kind: "junction",
          junctionId: junction.id,
        };
        const connection = resolveEndpointConnection(
          document,
          resolver,
          endpoint,
          index,
        );
        return connection
          ? [
              {
                endpoint,
                connection,
                netId: junction.netId,
                preludeEdits: [],
                ...(junction.members
                  ? {
                      members: signalEndpointMembers(
                        document,
                        resolver,
                        endpoint,
                        index,
                      )!,
                    }
                  : {}),
              },
            ]
          : [];
      }),
  ];
}

export function visibleBulkWireSources(
  document: SchematicDocument,
  resolver: SymbolResolver,
  bulkWireActive: boolean,
  index: EndpointObjectIndex,
  hiddenGroupObjects?: ReadonlySet<string> | null,
): WireSource[] {
  if (!bulkWireActive) return [];
  return document.instances.flatMap((instance): WireSource[] => {
    if (!instance.placement || hiddenGroupObjects?.has(instance.id)) return [];
    const endpoint: RouteEndpoint = {
      kind: "terminal",
      instanceId: instance.id,
      pinName: "B",
    };
    if (!isMosBulkTerminal(document, endpoint)) return [];
    const connection = resolveEndpointConnection(
      document,
      resolver,
      endpoint,
      index,
    );
    if (!connection) return [];
    const hasDefaultOnlyBinding =
      Boolean(instance.mosBulkBinding) &&
      !hasExplicitMosBulkRoute(document, instance.id);
    return [
      {
        endpoint,
        connection,
        // A MOS body still on its default Cell supply binding leaves that
        // default when wired; exposing the default netId here would merge the
        // new bulk route into VDD/VSS.
        netId: hasDefaultOnlyBinding
          ? null
          : endpointNetId(document, endpoint, index),
        preludeEdits: document.noConnects.flatMap((noConnect) =>
          noConnect.endpoint.kind === "terminal" &&
          noConnect.endpoint.instanceId === instance.id &&
          noConnect.endpoint.pinName === "B"
            ? [
                {
                  kind: "remove_no_connect" as const,
                  noConnectId: noConnect.id,
                },
              ]
            : [],
        ),
        routePresentation: "bulk-dashed",
      },
    ];
  });
}

/**
 * One revision-scoped read model for editor consumers. It owns no interaction
 * state and emits no edits; App supplies the current session focus only.
 */
export function useEditorDerivedModel({
  project,
  document,
  resolver,
  projectConnectivityIndex,
  documentStack,
  highlightedNetOrigin,
  selectedHighlightNetId,
  selectedHighlightEndpoint,
  searchActive,
  searchQuery,
  hiddenGroupObjects,
  routingGuidanceView,
  wireSource,
  bulkDrawInstanceId,
}: UseEditorDerivedModelOptions) {
  const documentConnectivity = projectConnectivityIndex.documents.get(
    document.id,
  );
  const logicalNets = useMemo(
    () => resolveCommittedDocumentLogicalNets(document),
    [document],
  );
  const routeGeometryRecords = useMemo(
    () =>
      document.routes.flatMap((route): RouteGeometryRecord[] => {
        if (hiddenGroupObjects?.has(route.id)) return [];
        const geometry = documentConnectivity?.routingGeometry.routes.get(
          route.id,
        );
        return geometry ? [{ route, geometry }] : [];
      }),
    [document, documentConnectivity, hiddenGroupObjects],
  );
  const highlightedTrace = useMemo(
    () =>
      highlightedNetOrigin
        ? traceHierarchyNetView(
            projectConnectivityIndex,
            highlightedNetOrigin.documentId,
            highlightedNetOrigin.netId,
            highlightedNetOrigin.endpoint,
            highlightedNetOrigin.hierarchyPath,
          )
        : undefined,
    [highlightedNetOrigin, projectConnectivityIndex],
  );
  const highlightedNet = useMemo(
    () =>
      highlightedTrace?.highlights.find(
        (highlight) =>
          highlight.documentId === document.id &&
          hierarchyPathsMatch(highlight.hierarchyPath, documentStack),
      ),
    [document.id, documentStack, highlightedTrace],
  );
  const highlightedNetId = highlightedNet?.netId ?? null;
  const selectedHighlightIsActive = Boolean(
    selectedHighlightNetId &&
    highlightedNetOrigin?.documentId === document.id &&
    hierarchyPathsMatch(highlightedNetOrigin.hierarchyPath, documentStack) &&
    highlightedNetOrigin.netId === selectedHighlightNetId &&
    (!highlightedNetOrigin.endpoint ||
      (selectedHighlightEndpoint &&
        endpointKey(highlightedNetOrigin.endpoint) ===
          endpointKey(selectedHighlightEndpoint))),
  );
  const searchIndex = useMemo(() => {
    if (!searchActive) return undefined;
    return buildProjectSearchIndex(project, {
      connectivityIndex: projectConnectivityIndex,
      resolver,
    });
  }, [project, projectConnectivityIndex, resolver, searchActive]);
  const { results: searchResults, truncated: searchTruncated } = useMemo(
    () =>
      searchIndex?.searchWithCoverage(searchQuery) ?? {
        results: [],
        truncated: false,
      },
    [searchIndex, searchQuery],
  );
  const flightlines = useMemo(
    () => [
      ...new Map(
        (documentConnectivity?.routingGuidance ?? [])
          .filter(
            (line) =>
              !hiddenGroupObjects ||
              [line.from, line.to].every(
                (endpoint) =>
                  !hiddenGroupObjects.has(
                    endpoint.kind === "terminal"
                      ? endpoint.instanceId
                      : endpoint.junctionId,
                  ),
              ),
          )
          .map((line) => [line.id, line] as const),
      ).values(),
    ],
    [documentConnectivity, hiddenGroupObjects],
  );
  const displayedFlightlines = useMemo(() => {
    const focusedNetIds = new Set(
      [wireSource?.netId, selectedHighlightNetId, highlightedNetId].filter(
        (netId): netId is string => netId !== null && netId !== undefined,
      ),
    );
    return displayedRoutingGuidance(
      flightlines,
      routingGuidanceView,
      focusedNetIds,
      highlightedNetId,
    );
  }, [
    flightlines,
    highlightedNetId,
    routingGuidanceView,
    selectedHighlightNetId,
    wireSource?.netId,
  ]);
  const crossings = useMemo(
    () =>
      editorSnapshotDerived.crossings(
        document,
        resolver,
        documentConnectivity?.routingGeometry,
      ),
    [document, documentConnectivity, resolver],
  );
  const endpointIndex = useMemo(
    () => buildEndpointObjectIndex(document),
    [document],
  );
  const visibleEndpoints = useMemo(() => {
    const sources = visibleWireSources(document, resolver, endpointIndex);
    return hiddenGroupObjects
      ? sources.filter(
          ({ endpoint }) =>
            !hiddenGroupObjects.has(
              endpoint.kind === "terminal"
                ? endpoint.instanceId
                : endpoint.junctionId,
            ),
        )
      : sources;
  }, [document, endpointIndex, resolver, hiddenGroupObjects]);
  const bulkWireActive =
    wireSource?.routePresentation === "bulk-dashed" &&
    (!bulkDrawInstanceId || !hiddenGroupObjects?.has(bulkDrawInstanceId));
  const visibleBulkEndpoints = useMemo(
    () =>
      visibleBulkWireSources(
        document,
        resolver,
        bulkWireActive,
        endpointIndex,
        hiddenGroupObjects,
      ),
    [bulkWireActive, document, endpointIndex, resolver, hiddenGroupObjects],
  );
  const wiringEndpoints = useMemo(() => {
    const byKey = new Map<string, WireSource>();
    for (const endpoint of [...visibleEndpoints, ...visibleBulkEndpoints]) {
      byKey.set(endpointKey(endpoint.endpoint), endpoint);
    }
    return [...byKey.values()];
  }, [visibleBulkEndpoints, visibleEndpoints]);
  const contactComponents = useMemo(
    () =>
      [...(documentConnectivity?.logicalNets.values() ?? [])].flatMap(
        (net) => net.routedComponents,
      ),
    [documentConnectivity],
  );

  return {
    projectConnectivityIndex,
    logicalNets,
    routeGeometryRecords,
    highlightedTrace,
    highlightedNet,
    highlightedNetId,
    selectedHighlightIsActive,
    searchResults,
    searchTruncated,
    flightlines,
    displayedFlightlines,
    crossings,
    visibleEndpoints,
    wiringEndpoints,
    contactComponents,
  };
}
