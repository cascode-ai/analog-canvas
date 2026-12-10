// The editor's menus bound to its commands: the header with its project tabs,
// File, Edit and Circuit menus and toolbars, and the canvas context menu.
import { takeChosenFiles } from "../components/chosen-files";
import {
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { flushSync } from "react-dom";
import { deriveRoutingAffectedClosure } from "@icm/derived";
import type { WireSource } from "@icm/edit-engine";
import type { CircuitProject, SchematicDocument } from "@icm/model";
import type { NetlistNamingProfile } from "@icm/netlist";
import type {
  createEditorCommandRouter,
  EditorCommandRequest,
} from "../commands/editor-command";
import type { UseRecoveryCoordinatorResult } from "../document/recovery-coordinator";
import type { useProjectFileLifecycle } from "../document/use-project-file-lifecycle";
import type { SchematicClipboard } from "../features/clipboard/clipboard";
import type { CellInsertCandidate } from "../features/component-insert/insert-component-dialog";
import { fullInsertLaunch } from "../features/component-insert/insert-launch";
import type { createEditorFileCommands } from "../features/editor-shell/editor-file-commands";
import { openOwnReference } from "../features/editor-shell/own-reference";
import { VisualExportDialog } from "../features/editor-shell/visual-export-dialog";
import { useSchematicPrint } from "../features/editor-shell/use-schematic-print";
import type { DiscardableDraft } from "../features/editor-shell/edit-blockers";
import { ProjectTabs } from "../features/editor-shell/project-tabs";
import type { useEditorPanels } from "../features/editor-shell/use-editor-panels";
import type { createEditorNavigationController } from "../features/hierarchy/editor-navigation-controller";
import type { createProjectStructureCommands } from "../features/hierarchy/project-structure-commands";
import {
  hasResettableLabels,
  resetLabelLookEdits,
} from "../features/instance-display/reset-label-look";
import type { useNetlistExportPreferences } from "../features/netlist-export/netlist-export-preferences";
import { SELECTION_ALIGNMENT_ACTIONS } from "../features/selection/align-selection";
import {
  CanvasContextMenu,
  type ContextMenuAction,
} from "../features/selection/canvas-context-menu";
import type { useSelectionController } from "../features/selection/selection-controller";
import type { summarizeVisualDiagnostics } from "../features/selection/selection-inspector-details";
import {
  hasDeletableVisualSelection,
  hasVisualSelection,
} from "../features/selection/visual-selection";
import type { useInteractionState } from "../interaction/interaction-state";
import {
  useEditorServices,
  type EditorServices,
} from "../services/editor-services";
import { EditorAppChrome } from "./editor-app-chrome";
import type { EditorProjectPanelMode } from "./editor-project-dock";
import { isOfficeDialog } from "./office-messages";
import type { createEditorTransactionCommands } from "./editor-transaction-commands";
import type { useProjectCheck } from "./use-project-check";
import type { useEditorAgentConnection } from "./use-agent-hosts";
import type { useEditorDerivedModel } from "./use-editor-derived-model";
import type { useGalleryPublishing } from "./use-gallery-publishing";
import {
  loadNativeProjectWorkspace,
  type useNativeProjectTabs,
} from "./use-native-project-tabs";
import type { useProjectTabSessions } from "./use-project-tab-sessions";
import type { useSimulationSurface } from "./use-simulation-surface";
import { galleryEntryIdOfPath } from "../page-routes";

type ProjectFileLifecycle = ReturnType<typeof useProjectFileLifecycle>;
type EditorPanels = ReturnType<typeof useEditorPanels>;
type SelectionController = ReturnType<typeof useSelectionController>;
type InteractionState = ReturnType<
  typeof useInteractionState<SchematicClipboard>
>;
type TransactionCommands = ReturnType<typeof createEditorTransactionCommands>;
type ProjectStructureCommands = ReturnType<
  typeof createProjectStructureCommands
>;
type EditorDerivedModel = ReturnType<typeof useEditorDerivedModel>;
type NavigationController = ReturnType<typeof createEditorNavigationController>;
type FileCommands = ReturnType<typeof createEditorFileCommands>;
type GalleryPublishing = ReturnType<typeof useGalleryPublishing>;
type SimulationSurface = ReturnType<typeof useSimulationSurface>;
type AgentConnection = ReturnType<typeof useEditorAgentConnection>;
type ProjectTabSessions = ReturnType<typeof useProjectTabSessions>;
type NativeProjectTabs = ReturnType<typeof useNativeProjectTabs>;

/** The header: project tabs, menus and toolbars, bound to the editor. */
export function EditorMenuBar({
  identity,
  projectStore,
  nativeProjectStore,
  NativeFileCommands,
  NativeProjectHome,
  initiallyOpenProjectHome,
  capabilities,
  publicAgentUiEnabled,
  publicSimulationUiEnabled,
  setStatus,
  userComponentsOpen,
  openUserComponents,
  leftPanelMode,
  setSelectionOpen,
  searchOpen,
  toggleLibraryPanel,
  toggleHierarchyPanel,
  toggleObjectsPanel,
  visibleLibraryPanelOpen,
  recoverySessions,
  project,
  document,
  visualSelection,
  selectionFilterOpen,
  netlistPreflightOpen,
  setNetlistPreflightOpen,
  projectPanel,
  setProjectPanel,
  netlistPreferences,
  netlistNamingProfile,
  documentSettingsOpen,
  setDocumentSettingsOpen,
  projectNameEditing,
  publishGalleryOpen,
  setPublishGalleryOpen,
  setOpenedFromCheckNotice,
  cloudProjects,
  reloadCloudProjects,
  cloudManagementBusy,
  renameShelfProject,
  deleteShelfProject,
  analogSimulationState,
  openAnalogSimulation,
  nativeBinding,
  savedProjectBaseline,
  isDirtyWork,
  hasUnsavedChanges,
  saveByHand,
  saveProjectToNative,
  isSaveInFlight,
  saveBusy,
  exportProjectFile,
  createNewProject,
  revertToSavedProjectBaseline,
  openRecoveryDialog,
  openProjectFile,
  openCloudProjectById,
  agentSession,
  openAgentConnection,
  tool,
  transact,
  renameProject,
  selectedEndpoint,
  projectInputRef,
  tabProjectInputRef,
  flightlines,
  displayedFlightlines,
  crossings,
  projectCheck,
  visualDiagnosticSummary,
  cellInsertCandidates,
  alignmentParticipantCount,
  internalSelection,
  projectInstanceCount,
  toggleProjectPanel,
  toggleExamplesPanel,
  placeCellInstance,
  editorCommands,
  importSpiceFiles,
  importRnlFiles,
  exportSvg,
  exportEdaSource,
  exportRaster,
  visualExport,
  exportDesignNetlist,
  exportRnlSourceUpdate,
  nativeWorkspaceSaving,
  createTabSession,
  projectTabs,
  discardableSwitchHold,
  discardHeldCodeDrafts,
  showProjectPanel,
  recentNativeFiles,
  nativeBusy,
  setNativeBusy,
  nativeOperation,
  refreshNativeFiles,
  openNativeProject,
  closeNativeTab,
  closeNativeTabs,
  saveNativeTab,
  leaveForGallery,
  powerPointAction,
}: {
  identity: EditorServices["identity"];
  projectStore: EditorServices["projectStore"];
  nativeProjectStore: EditorServices["nativeProjectStore"];
  NativeFileCommands: EditorServices["NativeFileCommands"];
  NativeProjectHome: EditorServices["NativeProjectHome"];
  initiallyOpenProjectHome: boolean;
  capabilities: EditorServices["capabilities"];
  publicAgentUiEnabled: boolean;
  publicSimulationUiEnabled: boolean;
  setStatus: Dispatch<SetStateAction<string>>;
  userComponentsOpen: boolean;
  openUserComponents(): void;
  leftPanelMode: EditorPanels["leftPanelMode"];
  setSelectionOpen: EditorPanels["setSelectionOpen"];
  searchOpen: EditorPanels["searchOpen"];
  toggleLibraryPanel: EditorPanels["toggleLibraryPanel"];
  toggleHierarchyPanel: EditorPanels["toggleHierarchyPanel"];
  toggleObjectsPanel: EditorPanels["toggleObjectsPanel"];
  visibleLibraryPanelOpen: boolean;
  recoverySessions: UseRecoveryCoordinatorResult["sessions"];
  project: CircuitProject;
  document: SchematicDocument;
  visualSelection: SelectionController["selection"];
  selectionFilterOpen: boolean;
  netlistPreflightOpen: boolean;
  setNetlistPreflightOpen: Dispatch<SetStateAction<boolean>>;
  projectPanel: EditorProjectPanelMode | null;
  setProjectPanel: Dispatch<SetStateAction<EditorProjectPanelMode | null>>;
  netlistPreferences: ReturnType<typeof useNetlistExportPreferences>;
  netlistNamingProfile: NetlistNamingProfile;
  documentSettingsOpen: boolean;
  setDocumentSettingsOpen: Dispatch<SetStateAction<boolean>>;
  projectNameEditing: RefObject<boolean>;
  publishGalleryOpen: GalleryPublishing["publishGalleryOpen"];
  setPublishGalleryOpen: GalleryPublishing["setPublishGalleryOpen"];
  setOpenedFromCheckNotice: GalleryPublishing["setOpenedFromCheckNotice"];
  cloudProjects: GalleryPublishing["cloudProjects"];
  cloudManagementBusy: ProjectTabSessions["cloudManagementBusy"];
  renameShelfProject: ProjectTabSessions["renameShelfProject"];
  deleteShelfProject: ProjectTabSessions["deleteShelfProject"];
  reloadCloudProjects: GalleryPublishing["reloadCloudProjects"];
  analogSimulationState: SimulationSurface["analogSimulationState"];
  openAnalogSimulation: SimulationSurface["openAnalogSimulation"];
  nativeBinding: ProjectFileLifecycle["nativeBinding"];
  savedProjectBaseline: ProjectFileLifecycle["savedProjectBaseline"];
  isDirtyWork: ProjectFileLifecycle["isDirtyWork"];
  hasUnsavedChanges: ProjectFileLifecycle["hasUnsavedChanges"];
  saveByHand: ProjectFileLifecycle["saveByHand"];
  saveProjectToNative: ProjectFileLifecycle["saveProjectToNative"];
  isSaveInFlight: ProjectFileLifecycle["isSaveInFlight"];
  saveBusy: ProjectFileLifecycle["saveBusy"];
  exportProjectFile: ProjectFileLifecycle["exportProjectFile"];
  createNewProject: ProjectFileLifecycle["createNewProject"];
  revertToSavedProjectBaseline: ProjectFileLifecycle["revertToSavedProjectBaseline"];
  openRecoveryDialog: ProjectFileLifecycle["openRecoveryDialog"];
  openProjectFile: ProjectFileLifecycle["openProjectFile"];
  openCloudProjectById: ProjectFileLifecycle["openCloudProjectById"];
  agentSession: AgentConnection["agentSession"];
  openAgentConnection: AgentConnection["openAgentConnection"];
  tool: InteractionState["tool"];
  transact: TransactionCommands["transact"];
  renameProject: ProjectStructureCommands["renameProject"];
  selectedEndpoint: WireSource | null;
  projectInputRef: RefObject<HTMLInputElement | null>;
  tabProjectInputRef: RefObject<HTMLInputElement | null>;
  flightlines: EditorDerivedModel["flightlines"];
  displayedFlightlines: EditorDerivedModel["displayedFlightlines"];
  crossings: EditorDerivedModel["crossings"];
  projectCheck: ReturnType<typeof useProjectCheck>;
  visualDiagnosticSummary: ReturnType<typeof summarizeVisualDiagnostics>;
  cellInsertCandidates: readonly CellInsertCandidate[];
  alignmentParticipantCount: number;
  internalSelection: ReturnType<typeof deriveRoutingAffectedClosure>;
  projectInstanceCount: number;
  toggleProjectPanel: (mode: EditorProjectPanelMode) => void;
  toggleExamplesPanel: () => void;
  placeCellInstance: () => void;
  editorCommands: ReturnType<typeof createEditorCommandRouter>;
  importSpiceFiles: FileCommands["importSpiceFiles"];
  importRnlFiles: FileCommands["importRnlFiles"];
  exportSvg: FileCommands["exportSvg"];
  exportEdaSource: FileCommands["exportEdaSource"];
  exportRaster: FileCommands["exportRaster"];
  visualExport: FileCommands["visualExport"];
  exportDesignNetlist: FileCommands["exportDesignNetlist"];
  exportRnlSourceUpdate?: FileCommands["exportRnlSourceUpdate"] | undefined;
  nativeWorkspaceSaving: RefObject<boolean>;
  createTabSession: ProjectTabSessions["createTabSession"];
  projectTabs: ProjectTabSessions["projectTabs"];
  discardableSwitchHold: ProjectTabSessions["discardableSwitchHold"];
  discardHeldCodeDrafts: (drafts: readonly DiscardableDraft[]) => void;
  showProjectPanel: (mode: EditorProjectPanelMode) => void;
  recentNativeFiles: NativeProjectTabs["recentNativeFiles"];
  nativeBusy: NativeProjectTabs["nativeBusy"];
  setNativeBusy: NativeProjectTabs["setNativeBusy"];
  nativeOperation: NativeProjectTabs["nativeOperation"];
  refreshNativeFiles: NativeProjectTabs["refreshNativeFiles"];
  openNativeProject: NativeProjectTabs["openNativeProject"];
  closeNativeTab: NativeProjectTabs["closeNativeTab"];
  closeNativeTabs: NativeProjectTabs["closeNativeTabs"];
  saveNativeTab: NativeProjectTabs["saveNativeTab"];
  leaveForGallery: () => void;
  /** A PowerPoint-launched session's save button; null otherwise. */
  powerPointAction?: ReactNode;
}) {
  const { NativeHeaderActions, openExternalLink } = useEditorServices();
  const [exportOptionsOpen, setExportOptionsOpen] = useState(false);
  const printSchematic = useSchematicPrint(document, visualExport, setStatus);
  // Once its initial linked target has opened, this window resumes the active
  // workspace after login even if that original tab was later closed. A link
  // still waiting for authentication retains its original open intent.
  const linkedTargetOpened = useRef(false);
  const address = useRef(
    typeof window === "undefined" ? null : new URL(window.location.href),
  ).current;
  const cloudId = address?.searchParams.get("project");
  const galleryId = address ? galleryEntryIdOfPath(address.pathname) : null;
  if (
    projectTabs.tabs.some(
      (tab) =>
        (cloudId && tab.cloudId === cloudId) ||
        (galleryId && tab.galleryId === galleryId),
    )
  )
    linkedTargetOpened.current = true;
  const chrome = (
    <EditorAppChrome
      signInReturnTo={
        linkedTargetOpened.current ? "/editor?resume=1" : undefined
      }
      communityEnabled={capabilities.community}
      userComponentsEnabled={
        capabilities.community || capabilities.localComponents === true
      }
      externalLinksEnabled={capabilities.externalLinks}
      hostActions={
        <>
          {powerPointAction}
          {NativeHeaderActions ? <NativeHeaderActions /> : null}
        </>
      }
      onOpenExternalLink={
        openExternalLink
          ? (target) => {
              void openExternalLink(target).catch((error) =>
                setStatus(String(error)),
              );
            }
          : undefined
      }
      identityEnabled={identity !== null}
      projectHome={
        NativeProjectHome ? (
          <NativeProjectHome
            initiallyOpen={initiallyOpenProjectHome}
            onOpen={(id) => void openNativeProject(id)}
            onNew={() => void projectTabs.open(() => createTabSession())}
          />
        ) : null
      }
      projectTabs={
        <>
          {/* The PowerPoint dialog edits one drawing: no tabs. */}
          {isOfficeDialog() ? null : (
            <ProjectTabs
              cloudEnabled={projectStore !== null}
              tabs={projectTabs.tabs}
              activeId={projectTabs.activeId}
              busy={
                projectTabs.busy ||
                cloudManagementBusy ||
                (nativeProjectStore !== undefined && (nativeBusy || saveBusy))
              }
              onSelect={projectTabs.select}
              heldBy={() => {
                const hold = discardableSwitchHold();
                if (!hold) return null;
                const { reason, drafts } = hold;
                return {
                  reason,
                  discard: () =>
                    flushSync(() => {
                      // Closing the panel drops its draft (#2180); a code
                      // draft outlives its panel and is dropped as such.
                      if (drafts.includes("document-settings"))
                        setDocumentSettingsOpen(false);
                      discardHeldCodeDrafts(drafts);
                    }),
                  resume: () => {
                    const [first] = drafts;
                    if (first !== "document-settings") {
                      showProjectPanel(
                        first === "netlist" ? "netlist" : "project-code",
                      );
                      return;
                    }
                    setSelectionOpen(true);
                    requestAnimationFrame(() =>
                      window.document
                        .querySelector<HTMLElement>(
                          '[data-testid="document-settings-code-editor"] [contenteditable="true"]',
                        )
                        ?.focus(),
                    );
                  },
                };
              }}
              onRename={(id, name) => {
                if (id === projectTabs.activeId) renameProject(name);
              }}
              onEditingChange={(editing) => {
                projectNameEditing.current = editing;
              }}
              onClose={(id) => {
                if (nativeProjectStore) void closeNativeTab(id);
                else void projectTabs.close(id, () => createTabSession());
              }}
              onCloseMany={(ids) => {
                if (nativeProjectStore) void closeNativeTabs(ids);
                else void projectTabs.closeMany(ids, () => createTabSession());
              }}
              {...(nativeProjectStore
                ? {
                    onSaveClose: async (id: string) => {
                      const { saveAndCloseNativeTab } =
                        await loadNativeProjectWorkspace();
                      return saveAndCloseNativeTab(id, {
                        busy: () =>
                          nativeOperation.current ||
                          nativeWorkspaceSaving.current ||
                          isSaveInFlight(),
                        setBusy: (busy) => {
                          nativeWorkspaceSaving.current = busy;
                          setNativeBusy(busy);
                        },
                        save: saveNativeTab,
                        entries: projectTabs.entries,
                        close: closeNativeTab,
                        report: setStatus,
                      });
                    },
                  }
                : {})}
              onNew={() => {
                void projectTabs.open(() => createTabSession());
              }}
              onOpenFile={() =>
                nativeProjectStore
                  ? void openNativeProject()
                  : tabProjectInputRef.current?.click()
              }
              cloudProjects={cloudProjects}
              onRenameShelf={renameShelfProject}
              onDeleteShelf={deleteShelfProject}
              onShelfOpened={() => {
                void reloadCloudProjects();
              }}
              onOpenShelf={(id) => {
                void openCloudProjectById(id, true);
              }}
            />
          )}
          <input
            ref={tabProjectInputRef}
            hidden
            type="file"
            accept=".json,.icproj.json"
            data-testid="tab-project-file"
            onChange={(event) => {
              const [file] = takeChosenFiles(event.currentTarget);
              if (file) void openProjectFile(file, { inTab: true });
            }}
          />
        </>
      }
      {...(publicSimulationUiEnabled
        ? { simulationAction: openAnalogSimulation }
        : {})}
      simulationState={analogSimulationState}
      projectName={project.name}
      hasUnsavedWork={hasUnsavedChanges()}
      onOpenGallery={leaveForGallery}
      fileCommands={{
        ...(NativeFileCommands ? { NativeFileCommands } : {}),
        ...(nativeProjectStore
          ? {
              nativeFiles: {
                projectName: project.name,
                path: nativeBinding?.path ?? null,
                recent: recentNativeFiles,
                busy: nativeBusy || saveBusy,
                refresh: () => void refreshNativeFiles(),
                open: (id?: string) => void openNativeProject(id),
                saveAs: (options?: { name: string; intoLibrary: boolean }) =>
                  void saveProjectToNative(
                    undefined,
                    true,
                    options?.intoLibrary,
                    options?.name,
                  ),
                forget: (id: string) => {
                  void nativeProjectStore
                    .forget(id)
                    .then(refreshNativeFiles)
                    .catch((error: unknown) => setStatus(String(error)));
                },
              },
            }
          : {}),
        cloudEnabled: projectStore !== null,
        canRevert: savedProjectBaseline !== null && isDirtyWork(),
        hasRecoverySessions: recoverySessions.some(
          (session) =>
            session.latest?.unsavedAtSnapshot === true ||
            (session.latest !== null && session.latest.review !== "valid"),
        ),
        checkAndSave: {
          enabled: !saveBusy && !projectCheck.busy,
          execute: () => void projectCheck.checkAndSave(),
        },
        projectInputRef,
        onNewProject: createNewProject,
        onSave: () => void saveByHand(),
        onImportProject: (file) => void openProjectFile(file),
        onImportSpice: (files, namingProfile) =>
          void importSpiceFiles(files, namingProfile),
        onImportRnl: (files, appearance) =>
          void importRnlFiles(files, appearance),
        onExportProject: () => void exportProjectFile(),
        onExportSvg: () => void exportSvg(),
        onExportRaster: (format) => void exportRaster(format),
        onOpenExportOptions: () => setExportOptionsOpen(true),
        onPrint: () => void printSchematic(),
        onExportEdaSource: (version) => void exportEdaSource(version),
        onExportRnlSourceUpdate: exportRnlSourceUpdate
          ? () => void exportRnlSourceUpdate()
          : undefined,
        // The file the Netlist panel's Save writes, whichever format it shows.
        onExportNetlist: () =>
          void exportDesignNetlist(
            netlistPreferences.mode,
            netlistNamingProfile,
            "file",
          ),
        onRevert: revertToSavedProjectBaseline,
        onOpenRecovery: openRecoveryDialog,
        onOpenInfo: openOwnReference,
      }}
      searchOpen={searchOpen}
      selectionFilterOpen={selectionFilterOpen}
      userComponentsOpen={userComponentsOpen}
      onOpenUserComponents={openUserComponents}
      onInsertComponent={() =>
        editorCommands.execute({
          id: "insert.start",
          launch: fullInsertLaunch(),
        })
      }
      placeProjectCell={{
        enabled: cellInsertCandidates.length > 0,
        execute: placeCellInstance,
      }}
      onOpenSelectionFilter={() =>
        editorCommands.execute({ id: "selection.filter.open" })
      }
      onOpenSearch={() => editorCommands.execute({ id: "search.open" })}
      deleteSelection={{
        enabled:
          hasDeletableVisualSelection(visualSelection, document) ||
          selectedEndpoint !== null,
        execute: () => editorCommands.execute({ id: "selection.delete" }),
      }}
      copySelectionImages={(["png", "svg"] as const).map((format) => ({
        label: `Copy selection as ${format.toUpperCase()}`,
        enabled: editorCommands.state({
          id: "selection.copy-image",
          format,
        }).enabled,
        execute: () =>
          editorCommands.execute({
            id: "selection.copy-image",
            format,
          }),
      }))}
      rotate={{
        enabled: editorCommands.state({ id: "transform.rotate" }).enabled,
        execute: () => editorCommands.execute({ id: "transform.rotate" }),
      }}
      mirrorLeftRight={{
        enabled: editorCommands.state({
          id: "transform.mirror",
          direction: "left-right",
        }).enabled,
        execute: () =>
          editorCommands.execute({
            id: "transform.mirror",
            direction: "left-right",
          }),
      }}
      mirrorTopBottom={{
        enabled: editorCommands.state({
          id: "transform.mirror",
          direction: "top-bottom",
        }).enabled,
        execute: () =>
          editorCommands.execute({
            id: "transform.mirror",
            direction: "top-bottom",
          }),
      }}
      alignmentActions={
        alignmentParticipantCount >= 2
          ? SELECTION_ALIGNMENT_ACTIONS.map(({ mode, label }) => {
              const state = editorCommands.state({
                id: "selection.align",
                mode,
              });
              return {
                mode,
                label,
                enabled: state.enabled,
                execute: () =>
                  editorCommands.execute({ id: "selection.align", mode }),
              };
            })
          : []
      }
      instanceCodeOpen={projectPanel === "instances"}
      testbenchOpen={projectPanel === "testbench"}
      onOpenTestbench={() => {
        toggleProjectPanel("testbench");
      }}
      netlistPreflightOpen={netlistPreflightOpen}
      onOpenInstanceCode={() => {
        toggleProjectPanel("instances");
      }}
      netlistFormat={netlistPreferences.format}
      onOpenNetlistConfiguration={() => {
        toggleProjectPanel("netlist-configuration");
      }}
      onOpenNetlistPreflight={() => setNetlistPreflightOpen(true)}
      onExportNetlist={(format) => void exportDesignNetlist(format)}
      agentAction={
        publicAgentUiEnabled && agentSession
          ? {
              label:
                agentSession.status === "idle"
                  ? "Connect Agent"
                  : agentSession.status === "connected" ||
                      agentSession.status === "working"
                    ? "Agent connected: manage the connection"
                    : "Manage Agent",
              execute: openAgentConnection,
              connection:
                agentSession.status === "connected" ||
                agentSession.status === "working"
                  ? "live"
                  : agentSession.status === "paused" ||
                      agentSession.status === "reconnecting" ||
                      agentSession.status === "offline"
                    ? "held"
                    : null,
            }
          : null
      }
      publishGalleryOpen={publishGalleryOpen}
      onPublishGallery={() => {
        setOpenedFromCheckNotice(false);
        setPublishGalleryOpen(true);
      }}
      drawingToolbar={{
        communityEnabled: capabilities.community,
        leftPanelMode,
        libraryPanelOpen: visibleLibraryPanelOpen,
        projectPanel:
          projectPanel === "project-code" || projectPanel === "testbench"
            ? projectPanel
            : projectPanel
              ? "netlist"
              : null,
        leftPanelsDisabled: false,
        styleProfileId: document.presentation.styleProfileId,
        onStartInsert: (launch) =>
          editorCommands.execute({ id: "insert.start", launch }),
        tool,
        documentSettingsOpen,
        ...(projectStore || nativeProjectStore
          ? {
              save: {
                enabled: !saveBusy && !(nativeProjectStore && nativeBusy),
                execute: () => void saveByHand(),
              },
            }
          : {}),
        undo: {
          enabled: editorCommands.state({ id: "history.undo" }).enabled,
          execute: () => editorCommands.execute({ id: "history.undo" }),
        },
        redo: {
          enabled: editorCommands.state({ id: "history.redo" }).enabled,
          execute: () => editorCommands.execute({ id: "history.redo" }),
        },
        onToggleExamples: toggleExamplesPanel,
        onToggleLibrary: toggleLibraryPanel,
        onToggleHierarchy: toggleHierarchyPanel,
        onToggleObjects: toggleObjectsPanel,
        // The PowerPoint dialog is for drawing; its netlist stays out of view.
        ...(isOfficeDialog()
          ? {}
          : {
              onToggleNetlist: () => toggleProjectPanel("netlist"),
              onToggleTestbench: () => toggleProjectPanel("testbench"),
              onToggleProjectCode: () => toggleProjectPanel("project-code"),
            }),
        onActivateTool: (nextTool) =>
          editorCommands.execute({
            id: "tool.activate",
            tool: nextTool,
          }),
        onAddText: () => editorCommands.execute({ id: "drafting.add-text" }),
        onOpenDocumentSettings: () => {
          setDocumentSettingsOpen((open) => !open);
          setProjectPanel(null);
          setSelectionOpen(true);
        },
        resetLabels: {
          enabled: hasResettableLabels(document),
          execute: () => {
            const edits = resetLabelLookEdits(document, project);
            if (edits.length === 0) {
              setStatus("Every label already has the default look");
              return;
            }
            if (transact(edits).ok)
              setStatus(
                `Reset ${edits.length} label${edits.length === 1 ? "" : "s"} to the default size and look`,
              );
          },
        },
      }}
      hierarchy={{
        treeOpen: leftPanelMode === "hierarchy" && visibleLibraryPanelOpen,
        onToggleTree: toggleHierarchyPanel,
      }}
      telemetry={{
        snapshot: {
          selectedInternalRouteCount: internalSelection.internalRoutes.length,
          revision: document.revision,
          sourceStatus: document.sourceStatus,
          documentCount: project.documents.length,
          projectName: project.name,
          activeDocumentId: document.id,
          activeDocumentName: document.name,
          activeInstanceCount: document.instances.length,
          instanceCount: projectInstanceCount,
          netCount: document.nets.length,
          activeTool: tool,
          flightlineCount: flightlines.length,
          displayedFlightlineCount: displayedFlightlines.length,
          crossingCount: crossings.length,
          annotationCount: document.annotations.length,
          structuralDiagnosticCount: visualDiagnosticSummary.structural.length,
          diagnosticCheckStatus: projectCheck.status,
          visualDiagnosticCount: visualDiagnosticSummary.observations.length,
          blockingDiagnosticCount: visualDiagnosticSummary.blockingCount,
        },
      }}
    />
  );
  return (
    <>
      {chrome}
      {exportOptionsOpen ? (
        <VisualExportDialog
          document={document}
          selection={visualSelection}
          commands={visualExport}
          onClose={() => setExportOptionsOpen(false)}
        />
      ) : null}
    </>
  );
}

/** The canvas context menu for the selection under the pointer. */
export function EditorCanvasContextMenu({
  canvasContextMenu,
  setCanvasContextMenu,
  document,
  visualSelection,
  hasHierarchyEnterSelection,
  alignmentParticipantCount,
  enterSelectedHierarchy,
  openSelectedComponentDefinition,
  hasDefinitionSelection,
  editorCommands,
  coupleInductors,
  drawingOrderActions = [],
}: {
  canvasContextMenu: { x: number; y: number };
  setCanvasContextMenu: Dispatch<
    SetStateAction<{ x: number; y: number } | null>
  >;
  document: SchematicDocument;
  visualSelection: SelectionController["selection"];
  hasHierarchyEnterSelection: boolean;
  alignmentParticipantCount: number;
  enterSelectedHierarchy: NavigationController["enterSelectedHierarchy"];
  openSelectedComponentDefinition: () => void;
  hasDefinitionSelection: boolean;
  editorCommands: ReturnType<typeof createEditorCommandRouter>;
  /** Offered only while two uncoupled inductors are the selection. */
  coupleInductors?: (() => void) | null;
  drawingOrderActions?: readonly ContextMenuAction[];
}) {
  const command = (
    label: string,
    request: EditorCommandRequest,
  ): ContextMenuAction => ({
    label,
    enabled: editorCommands.state(request).enabled,
    execute: () => editorCommands.execute(request),
  });
  return (
    <CanvasContextMenu
      position={canvasContextMenu}
      items={[
        {
          label: "Align",
          actions:
            alignmentParticipantCount >= 2
              ? SELECTION_ALIGNMENT_ACTIONS.map(({ label, mode }) =>
                  command(label, { id: "selection.align", mode }),
                )
              : [],
        },
        {
          label: "Edit Component Definition (E)",
          enabled: hasDefinitionSelection,
          execute: openSelectedComponentDefinition,
        },
        ...(hasHierarchyEnterSelection
          ? [
              {
                label: "Enter Cell (E)",
                enabled: true,
                execute: enterSelectedHierarchy,
              },
            ]
          : []),
        ...(coupleInductors
          ? [
              {
                label: "Couple inductors",
                enabled: true,
                execute: coupleInductors,
              },
            ]
          : []),
        command("Properties (Q)", { id: "properties.open" }),
        { label: "Arrange", actions: drawingOrderActions },
        {
          label: "Copy (C)",
          enabled:
            hasVisualSelection(visualSelection) &&
            editorCommands.state({ id: "selection.copy" }).enabled,
          execute: () => editorCommands.execute({ id: "selection.copy" }),
        },
        {
          label: "Transform",
          actions: [
            command("Rotate 90° (R)", { id: "transform.rotate" }),
            command("Mirror left/right (Shift+R)", {
              id: "transform.mirror",
              direction: "left-right",
            }),
            command("Mirror top/bottom (Ctrl+R)", {
              id: "transform.mirror",
              direction: "top-bottom",
            }),
          ],
        },
        {
          label: "Delete",
          enabled: hasDeletableVisualSelection(visualSelection, document),
          execute: () => editorCommands.execute({ id: "selection.delete" }),
        },
      ]}
      onClose={() => setCanvasContextMenu(null)}
    />
  );
}
