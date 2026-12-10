import type { Dispatch, MutableRefObject, SetStateAction } from "react";

import {
  resolveEndpointConnection,
  resolveDocumentStyleProfile,
  type Diagnostic,
  type GlobalNetTraceHop,
  type HierarchyFrame,
  type HierarchyNetTraceHop,
  type ObjectLocator,
  type ProjectConnectivityIndex,
  type SearchResult,
} from "@icm/derived";
import type { WireSource } from "@icm/edit-engine";
import type { NetlistDiagnostic } from "@icm/netlist";
import type {
  CircuitProject,
  GridRect,
  Point,
  RouteEndpoint,
  SchematicDocument,
} from "@icm/model";
import { buildSvgScene } from "@icm/render-svg";
import type { SymbolResolver } from "@icm/symbols";

import {
  fitViewCamera,
  focusCameraOnPoint,
  type CameraRectInput,
  type CanvasView,
} from "../../canvas/fit-view";
import {
  hierarchyPathReaches,
  referencedDocumentId,
} from "../../document/editor-session";
import { endpointNetId } from "../wiring/route-interaction-geometry";
import { drawingLocationPoint } from "../selection/drawing-location";

type Instance = SchematicDocument["instances"][number];
type SelectionKind =
  "instance" | "route" | "junction" | "annotation" | "drafting";
type SetViewBox = (
  next: GridRect | CameraRectInput | ((current: GridRect) => CameraRectInput),
  grid?: number,
) => void;

export interface EditorNavigationControllerDependencies {
  project: CircuitProject;
  document: SchematicDocument;
  /** The shown Cell's committed bounds; null when its scene degraded. */
  currentCellBounds?: CameraRectInput | null;
  resolver: SymbolResolver;
  connectivityIndex: ProjectConnectivityIndex;
  documentStack: readonly HierarchyFrame[];
  setDocumentStack: Dispatch<SetStateAction<HierarchyFrame[]>>;
  documentViewBoxes: MutableRefObject<Map<string, GridRect>>;
  viewBox: GridRect;
  defaultViewBox: GridRect;
  setViewBox: SetViewBox;
  /**
   * The canvas element's size and how much of it floating panels cover.
   * Absent when the canvas is not mounted, which leaves fit to the element.
   */
  measureCanvasView?: () => CanvasView | null;
  /**
   * Request a fit before paint once the editor has mounted the destination
   * Cell's scene and the navigation overlays (#1686).
   */
  requestFitAfterLayout?: (documentId: string) => void;
  /**
   * Handed the framing of a point a navigation focused while opening the
   * Properties dock: it measured the canvas before the dock was drawn over
   * it, so the editor frames the point again once it is (#2186).
   */
  onFocusBeforeDock?: (frameAgain: () => void) => void;
  /** Whether the Properties dock is open now. */
  selectionOpen?: boolean;
  locateInstanceOutline?: (documentId: string, instanceId: string) => void;
  openDocument: (documentId: string) => SchematicDocument | null | undefined;
  resetInteractionState: () => void;
  selectOnly: (kind: SelectionKind, ids: readonly string[]) => void;
  setSelectedEndpoint: (endpoint: WireSource | null) => void;
  setHighlightedNetOrigin: (
    origin: {
      documentId: string;
      netId: string;
      hierarchyPath: readonly HierarchyFrame[];
      endpoint?: RouteEndpoint;
    } | null,
  ) => void;
  highlightedNetOrigin: { netId: string } | null;
  selectedHighlightNetId: string | null;
  selectedHighlightEndpoint: RouteEndpoint | undefined;
  selectedHighlightIsActive: boolean;
  closeSearch: () => void;
  setSelectionOpen: (open: boolean) => void;
  setCellManagerOpen: (open: boolean) => void;
  selectedInstance: Instance | null | undefined;
  setStatus: (status: string) => void;
}

/** Own Cell-stack navigation and focus projection for locators/diagnostics. */
export function createEditorNavigationController({
  project,
  document,
  currentCellBounds,
  resolver,
  connectivityIndex,
  documentStack,
  setDocumentStack,
  documentViewBoxes,
  viewBox,
  defaultViewBox,
  setViewBox,
  measureCanvasView,
  requestFitAfterLayout,
  onFocusBeforeDock,
  selectionOpen = false,
  locateInstanceOutline,
  openDocument,
  resetInteractionState,
  selectOnly,
  setSelectedEndpoint,
  setHighlightedNetOrigin,
  highlightedNetOrigin,
  selectedHighlightNetId,
  selectedHighlightEndpoint,
  selectedHighlightIsActive,
  closeSearch,
  setSelectionOpen,
  setCellManagerOpen,
  selectedInstance,
  setStatus,
}: EditorNavigationControllerDependencies) {
  /** Show another Cell at its remembered view; true when it was opened. */
  const switchDocument = (nextDocumentId: string): boolean => {
    if (nextDocumentId === document.id) return false;
    documentViewBoxes.current.set(document.id, viewBox);
    const nextDocument = openDocument(nextDocumentId);
    if (!nextDocument) {
      setStatus(`Document not found: ${nextDocumentId}`);
      return false;
    }
    setViewBox(
      documentViewBoxes.current.get(nextDocument.id) ?? defaultViewBox,
      nextDocument.presentation.grid,
    );
    resetInteractionState();
    setStatus(`Opened Cell ${nextDocument.name}`);
    return true;
  };

  // Descending into a block or leaving it shows the whole Cell, as F does,
  // instead of whatever view that Cell last had (#1686).
  const switchDocumentAndFit = (nextDocumentId: string): void => {
    if (switchDocument(nextDocumentId)) fitDocument(nextDocumentId);
  };

  const selectDocumentFromHierarchy = (nextDocumentId: string): void => {
    if (!project.documents.some((cell) => cell.id === nextDocumentId)) {
      setStatus(`Document not found: ${nextDocumentId}`);
      return;
    }
    // A definition selection carries no occurrence identity, even with one caller.
    setDocumentStack([]);
    switchDocument(nextDocumentId);
  };

  const jumpToCaller = (parentDocumentId: string, instanceId: string): void => {
    const parent = project.documents.find(
      (cell) => cell.id === parentDocumentId,
    );
    if (!parent?.instances.some((instance) => instance.id === instanceId)) {
      setStatus("Caller no longer exists");
      return;
    }
    navigateToLocator(
      {
        documentId: parentDocumentId,
        kind: "instance",
        objectId: instanceId,
        hierarchyPath: parentDocumentId === document.id ? documentStack : [],
      },
      `Opened caller ${parent.name} · ${parent.instances.find((instance) => instance.id === instanceId)?.reference ?? instanceId}`,
    );
    setCellManagerOpen(false);
  };

  const navigateToLocator = (
    locator: ObjectLocator,
    statusMessage: string,
    options: {
      keepPanel?: boolean;
      drawingTargetId?: string;
      showInstanceOutline?: boolean;
      focusAt?: Point;
    } = {},
  ): void => {
    const targetDocument = project.documents.find(
      (candidate) => candidate.id === locator.documentId,
    );
    if (!targetDocument) {
      setStatus(`Document not found: ${locator.documentId}`);
      return;
    }
    const pathValid = hierarchyPathReaches(
      project,
      locator.documentId,
      locator.hierarchyPath,
    );
    const hierarchyPath = pathValid ? locator.hierarchyPath : [];
    documentViewBoxes.current.set(document.id, viewBox);
    const opened = openDocument(locator.documentId);
    if (!opened) {
      setStatus(`Document not found: ${locator.documentId}`);
      return;
    }
    setDocumentStack([...hierarchyPath]);
    setViewBox(
      documentViewBoxes.current.get(opened.id) ?? defaultViewBox,
      opened.presentation.grid,
    );
    resetInteractionState();

    // The point's neighbourhood lands in the canvas the docks leave visible.
    const focused: { point?: Point } = {};
    const frame = (point: Point) =>
      setViewBox(
        focusCameraOnPoint(
          point,
          opened.presentation.grid,
          measureCanvasView?.() ?? null,
        ),
        opened.presentation.grid,
      );
    const focusPoint = (point: Point) => {
      focused.point = point;
      frame(point);
    };
    const endpoint =
      locator.kind === "terminal"
        ? locator.endpoint
        : locator.kind === "no-connect"
          ? opened.noConnects.find(
              (noConnect) => noConnect.id === locator.objectId,
            )?.endpoint
          : undefined;
    if (endpoint) {
      const connection = resolveEndpointConnection(opened, resolver, endpoint);
      if (connection) {
        setSelectedEndpoint({
          endpoint,
          netId: endpointNetId(opened, endpoint),
          connection,
          preludeEdits: [],
        });
        focusPoint(connection.contactPoint);
      }
    } else if (locator.kind === "instance") {
      const instance = opened.instances.find(
        (item) => item.id === locator.objectId,
      );
      selectOnly("instance", [locator.objectId]);
      if (instance?.placement) {
        focusPoint(instance.placement.position);
        if (options.showInstanceOutline)
          locateInstanceOutline?.(opened.id, instance.id);
      }
    } else if (locator.kind === "route") {
      const route = opened.routes.find((item) => item.id === locator.objectId);
      selectOnly("route", [locator.objectId]);
      const centerline = route
        ? connectivityIndex.documents
            .get(opened.id)
            ?.routingGeometry.routes.get(route.id)?.centerline
        : undefined;
      const point = options.focusAt ?? centerline?.[0];
      if (route && point) focusPoint(point);
    } else if (locator.kind === "junction") {
      const junction = opened.junctions.find(
        (item) => item.id === locator.objectId,
      );
      selectOnly("junction", [locator.objectId]);
      if (junction) focusPoint(junction.position);
    } else if (
      locator.kind === "annotation" ||
      locator.kind === "drafting" ||
      options.drawingTargetId
    ) {
      const entry = options.drawingTargetId
        ? ({ kind: "drafting", id: options.drawingTargetId } as const)
        : locator.kind === "drafting"
          ? ({ kind: "drafting", id: locator.objectId } as const)
          : ({ kind: "annotation", id: locator.objectId } as const);
      const resolved = connectivityIndex.documents.get(opened.id);
      const point = drawingLocationPoint(entry, {
        document: opened,
        resolver,
        styleProfile: resolveDocumentStyleProfile(opened.presentation),
        routingGeometry: resolved?.routingGeometry,
        logicalNets: resolved?.logicalNetResolution,
      });
      if (point) {
        selectOnly(entry.kind, [entry.id]);
        focusPoint(point);
      }
    } else if (locator.kind === "net") {
      // Store the same resolved path that the document stack was set to:
      // diagnostics carry an empty locator path, and a mismatched origin
      // would keep the highlight from ever reading as active (so the first
      // H press would re-highlight instead of clearing it).
      setHighlightedNetOrigin({
        documentId: opened.id,
        netId: locator.objectId,
        hierarchyPath,
      });
      const route = opened.routes.find(
        (item) => item.netId === locator.objectId,
      );
      // Give the highlight a selection like every other locator kind, so the
      // H toggle and the dock's Highlight action stay reachable.
      if (route) selectOnly("route", [route.id]);
      const centerline = route
        ? connectivityIndex.documents
            .get(opened.id)
            ?.routingGeometry.routes.get(route.id)?.centerline
        : undefined;
      if (centerline?.[0]) focusPoint(centerline[0]);
    }
    // A list that navigates (the Netlist panel's issues) stays in the dock,
    // so the next finding is one click away.
    if (!options.keepPanel) {
      const point = focused.point;
      if (point && !selectionOpen) onFocusBeforeDock?.(() => frame(point));
      setSelectionOpen(true);
    }
    setStatus(statusMessage);
  };

  const navigateToNetlistDiagnostic = (
    diagnostic: NetlistDiagnostic,
    options: { from?: string; keepPanel?: boolean } = {},
  ): void => {
    navigateToLocator(
      diagnostic.primary,
      `${options.from ?? "Preflight"}: ${diagnostic.message}`,
      options,
    );
    if (diagnostic.primary.kind !== "document") return;
    fitDocument(diagnostic.primary.documentId);
  };

  const fitDocument = (documentId: string, statusMessage?: string): void => {
    const target = project.documents.find(
      (candidate) => candidate.id === documentId,
    );
    if (!target) return;
    // The Cell on show only has its view fitted, as the F key does: no
    // navigation, so a person's selection, drag or open dialog survives an
    // Agent's fit (#1444).
    if (statusMessage && target.id === document.id) setStatus(statusMessage);
    else if (statusMessage) {
      navigateToLocator(
        {
          documentId: target.id,
          hierarchyPath: [],
          kind: "document",
          objectId: target.id,
        },
        statusMessage,
      );
    }
    if (target !== document && requestFitAfterLayout) {
      requestFitAfterLayout(target.id);
      return;
    }
    // A Cell whose scene cannot be built fits the default view, as F does
    // on a degraded scene; the navigation that asked for the fit completes.
    const committed = target === document ? currentCellBounds : undefined;
    let bounds: CameraRectInput = committed ?? defaultViewBox;
    if (committed === undefined) {
      try {
        bounds = buildSvgScene(target, resolver).viewBox;
      } catch {
        // Keep the default view.
      }
    }
    const grid = target.presentation.grid;
    setViewBox(
      fitViewCamera(bounds, grid, measureCanvasView?.() ?? null),
      grid,
    );
    requestFitAfterLayout?.(target.id);
  };

  // The Cell Manager tree descends into one concrete block occurrence.
  const openCellOccurrence = (
    documentId: string,
    hierarchyPath: readonly HierarchyFrame[],
  ): void => {
    navigateToLocator(
      {
        documentId,
        hierarchyPath: [...hierarchyPath],
        kind: "document",
        objectId: documentId,
      },
      "Opened Cell occurrence",
    );
    fitDocument(documentId);
  };

  const enterHierarchy = (instanceId: string): void => {
    const instance = document.instances.find(
      (candidate) => candidate.id === instanceId,
    );
    const targetId = instance ? referencedDocumentId(project, instance) : null;
    if (!targetId) {
      setStatus(`${instanceId} has no child Cell`);
      return;
    }
    setDocumentStack((current) => [
      ...current,
      {
        parentDocumentId: document.id,
        instanceId,
        childDocumentId: targetId,
      },
    ]);
    switchDocumentAndFit(targetId);
  };

  const enterSelectedHierarchy = (): void => {
    if (
      selectedInstance &&
      referencedDocumentId(project, selectedInstance) !== null
    ) {
      enterHierarchy(selectedInstance.id);
      return;
    }
    setStatus("Select a hierarchical block before entering a Cell");
  };

  const returnToParentDocument = (): void => {
    const frame = documentStack.at(-1);
    if (!frame) return;
    const parent = project.documents.find(
      (cell) => cell.id === frame.parentDocumentId,
    );
    if (!parent) {
      setDocumentStack([]);
      setStatus("Parent Cell no longer exists");
      return;
    }
    setDocumentStack((current) => current.slice(0, -1));
    switchDocumentAndFit(frame.parentDocumentId);
    if (parent?.instances.some((instance) => instance.id === frame.instanceId))
      selectOnly("instance", [frame.instanceId]);
  };

  const returnToTopDocument = (): void => {
    setDocumentStack([]);
    switchDocumentAndFit(project.topDocumentId);
  };

  const selectSearchResult = (result: SearchResult): void => {
    navigateToLocator(
      result.locator,
      `Selected ${result.locator.kind} ${result.locator.objectId}`,
    );
    closeSearch();
  };

  const jumpToProjectDiagnostic = (diagnostic: Diagnostic): void => {
    const { drawingTargetId } = diagnostic.parameters;
    const occlusion = diagnostic.code === "VISUAL_DRAWING_OCCLUSION";
    navigateToLocator(
      diagnostic.primary,
      `${diagnostic.domain.toUpperCase()} ${diagnostic.code}: ${diagnostic.message}`,
      diagnostic.domain === "visual"
        ? {
            ...(typeof drawingTargetId === "string" ? { drawingTargetId } : {}),
            showInstanceOutline: occlusion,
            ...(occlusion && diagnostic.point
              ? { focusAt: diagnostic.point }
              : {}),
          }
        : undefined,
    );
  };

  const highlightNet = (
    netId: string,
    documentId = document.id,
    endpoint?: RouteEndpoint,
    hierarchyPath: readonly HierarchyFrame[] = documentId === document.id
      ? documentStack
      : [],
  ): void => {
    setHighlightedNetOrigin({
      documentId,
      netId,
      hierarchyPath,
      ...(endpoint ? { endpoint } : {}),
    });
    setStatus(`Highlighted Net ${netId}`);
  };

  const toggleHighlightedNet = (): void => {
    if (!selectedHighlightNetId) {
      // No selection to highlight from — but an active highlight must still
      // be clearable, or a highlight set by a diagnostic/agent with no
      // surviving selection would be stuck on screen.
      if (highlightedNetOrigin !== null) {
        setHighlightedNetOrigin(null);
        setStatus(`Cleared Net highlight ${highlightedNetOrigin.netId}`);
        return;
      }
      setStatus(
        "Select a wire, connected pin, or Net Label before highlighting a Net",
      );
      return;
    }
    if (selectedHighlightIsActive) {
      setHighlightedNetOrigin(null);
      setStatus(`Cleared Net highlight ${selectedHighlightNetId}`);
      return;
    }
    highlightNet(
      selectedHighlightNetId,
      document.id,
      selectedHighlightEndpoint,
    );
  };

  const navigateTraceHop = (
    hop: HierarchyNetTraceHop | GlobalNetTraceHop,
  ): void => {
    navigateToLocator(
      {
        documentId: hop.to.documentId,
        hierarchyPath: hop.to.hierarchyPath,
        kind: "net",
        objectId: hop.to.netId,
      },
      hop.direction === "global"
        ? `Traced global Net ${hop.foldedName} to ${hop.to.netId}`
        : `Traced Net ${hop.to.netId} via ${hop.frame.instanceId}.${hop.frame.parentPinName}`,
    );
  };

  return {
    switchDocument,
    selectDocumentFromHierarchy,
    jumpToCaller,
    navigateToLocator,
    navigateToNetlistDiagnostic,
    fitDocument,
    openCellOccurrence,
    enterHierarchy,
    enterSelectedHierarchy,
    returnToParentDocument,
    returnToTopDocument,
    selectSearchResult,
    jumpToProjectDiagnostic,
    highlightNet,
    toggleHighlightedNet,
    navigateTraceHop,
  };
}
