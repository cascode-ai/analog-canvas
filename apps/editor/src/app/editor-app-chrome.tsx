import {
  ProductNavigation,
  CommunityLinks,
} from "../components/product-navigation";
import {
  type ReactNode,
  type ComponentProps,
  type MouseEvent,
  useContext,
} from "react";

import { ProjectMenu } from "./project-menu";
import { AccountMenu, AccountStatePreload } from "../components/account";
import { DrawingToolbar } from "../features/editor-shell/drawing-toolbar";
import { EditorTestTelemetry } from "../features/editor-shell/editor-test-telemetry";
import { FileCommandMenu } from "../features/editor-shell/file-command-menu";
import { ToolIcon } from "../features/editor-shell/tool-icon";
import type { SelectionAlignmentMode } from "../features/selection/align-selection";
import { dismissOpenCommandMenus } from "./editor-runtime-helpers";
import type { NativeExternalTarget } from "../hosts/native-external-links";

/** A command done closes its menu, as the menus always did. */
function closeMenuAfterCommand(event: MouseEvent<HTMLDivElement>): void {
  const target = event.target;
  if (target instanceof Element && target.closest("button"))
    dismissOpenCommandMenus();
}

interface CommandAction {
  enabled: boolean;
  execute: () => void;
}

interface LabeledCommandAction extends CommandAction {
  label: string;
}

interface AlignmentAction extends CommandAction {
  mode: SelectionAlignmentMode;
  label: string;
}

/** Every Cell command is in the hierarchy tree; the menu only opens it. */
export interface HierarchyMenuCommands {
  treeOpen: boolean;
  onToggleTree: () => void;
}

export interface EditorAppChromeProps {
  communityEnabled?: boolean;
  identityEnabled?: boolean;
  signInReturnTo?: string | undefined;
  externalLinksEnabled?: boolean;
  userComponentsEnabled?: boolean;
  hostActions?: ReactNode;
  onOpenExternalLink?: ((target: NativeExternalTarget) => void) | undefined;
  projectTabs?: ReactNode;
  projectHome?: ReactNode;
  projectName: string;
  hasUnsavedWork: boolean;
  onOpenGallery: () => void;
  fileCommands: ComponentProps<typeof FileCommandMenu>;
  searchOpen: boolean;
  onInsertComponent: () => void;
  userComponentsOpen: boolean;
  onOpenUserComponents: () => void;
  placeProjectCell: CommandAction;
  selectionFilterOpen: boolean;
  onOpenSelectionFilter: () => void;
  onOpenSearch: () => void;
  deleteSelection: CommandAction;
  copySelectionImages: readonly LabeledCommandAction[];
  rotate: CommandAction;
  mirrorLeftRight: CommandAction;
  mirrorTopBottom: CommandAction;
  alignmentActions: readonly AlignmentAction[];
  instanceCodeOpen: boolean;
  testbenchOpen: boolean;
  netlistPreflightOpen: boolean;
  onOpenInstanceCode: () => void;
  onOpenTestbench: () => void;
  onOpenNetlistPreflight: () => void;
  onOpenNetlistConfiguration: () => void;
  netlistFormat: "spice" | "spectre";
  onExportNetlist: (format: "spice" | "spectre") => void;
  agentAction: {
    label: string;
    execute: () => void;
    /**
     * The connection the button shows: live while an Agent is paired, held
     * while it is paused or its link is down, none otherwise.
     */
    connection?: "live" | "held" | null;
  } | null;
  simulationAction?: () => void;
  simulationState?: "closed" | "open" | "maximized" | "minimized";
  publishGalleryOpen: boolean;
  onPublishGallery: () => void;
  drawingToolbar: ComponentProps<typeof DrawingToolbar>;
  hierarchy: HierarchyMenuCommands;
  telemetry: ComponentProps<typeof EditorTestTelemetry>;
}

/** Persistent command chrome above the document workspace. */
export function EditorAppChrome({
  communityEnabled = true,
  identityEnabled = true,
  signInReturnTo,
  externalLinksEnabled = true,
  userComponentsEnabled = communityEnabled,
  hostActions,
  onOpenExternalLink,
  projectTabs,
  projectHome,
  projectName,
  hasUnsavedWork,
  onOpenGallery,
  fileCommands,
  searchOpen,
  onInsertComponent,
  userComponentsOpen,
  onOpenUserComponents,
  placeProjectCell,
  selectionFilterOpen,
  onOpenSelectionFilter,
  onOpenSearch,
  deleteSelection,
  copySelectionImages,
  rotate,
  mirrorLeftRight,
  mirrorTopBottom,
  alignmentActions,
  instanceCodeOpen,
  testbenchOpen,
  netlistPreflightOpen,
  onOpenInstanceCode,
  onOpenTestbench,
  onOpenNetlistPreflight,
  netlistFormat,
  onOpenNetlistConfiguration,
  onExportNetlist,
  agentAction,
  simulationAction,
  simulationState = "closed",
  publishGalleryOpen,
  onPublishGallery,
  drawingToolbar,
  hierarchy,
  telemetry,
}: EditorAppChromeProps) {
  const copyNetlist = (format: "spice" | "spectre") => {
    dismissOpenCommandMenus();
    onExportNetlist(format);
  };
  const hasSelectionActions =
    deleteSelection.enabled ||
    copySelectionImages.some((action) => action.enabled) ||
    rotate.enabled ||
    mirrorLeftRight.enabled ||
    mirrorTopBottom.enabled ||
    alignmentActions.length > 0;
  // A plain click leaves through the editor's own guard for unsaved work; a
  // modified click opens the Gallery in another tab as any link would.
  function openGallery(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    onOpenGallery();
  }
  return (
    <header className="app-chrome">
      <div className="app-chrome-main">
        <div className="app-brand">
          {!import.meta.env?.ICM_DESKTOP && communityEnabled ? (
            <ProductNavigation openGallery={openGallery} />
          ) : (
            <span
              className="gallery-home-link"
              title="Desktop preview · Save projects to local files"
            >
              <span className="app-brand-mark" aria-hidden="true" />
              <h1 title="Analog Canvas">Analog Canvas</h1>
            </span>
          )}
          {projectHome}
          {/* File holds Project Info and the file commands; project tabs
              select projects. */}
          <ProjectMenu
            label="File"
            name={projectName}
            dirty={hasUnsavedWork}
            onOpen={() => fileCommands.nativeFiles?.refresh()}
          >
            <FileCommandMenu
              {...fileCommands}
              externalLinksEnabled={externalLinksEnabled}
              onOpenExternalLink={onOpenExternalLink}
              embedded
            />
          </ProjectMenu>
          <details
            className="command-menu"
            name="editor-command-menu"
            data-testid="edit-menu"
          >
            <summary>Edit</summary>
            <div
              className="command-popover header-menu-popover"
              onClick={closeMenuAfterCommand}
            >
              <div className="command-section" role="group" aria-label="Edit">
                <button type="button" onClick={onInsertComponent}>
                  Insert component… (I)
                </button>
                {userComponentsEnabled ? (
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    aria-expanded={userComponentsOpen}
                    onClick={onOpenUserComponents}
                  >
                    {communityEnabled
                      ? "Community Components…"
                      : "My Components…"}
                  </button>
                ) : null}
                {placeProjectCell.enabled ? (
                  <button type="button" onClick={placeProjectCell.execute}>
                    Place Cell from this Project…
                  </button>
                ) : null}
                <button
                  type="button"
                  data-testid="project-search-button"
                  aria-haspopup="dialog"
                  aria-expanded={searchOpen}
                  onClick={onOpenSearch}
                >
                  Find in Circuit… (Ctrl+F)
                </button>
                {hasSelectionActions ? (
                  <>
                    <span className="command-group-label">Selection</span>
                    {deleteSelection.enabled ? (
                      <button type="button" onClick={deleteSelection.execute}>
                        Delete
                      </button>
                    ) : null}
                    {copySelectionImages.map((action) =>
                      action.enabled ? (
                        <button
                          key={action.label}
                          type="button"
                          onClick={action.execute}
                        >
                          {action.label}
                        </button>
                      ) : null,
                    )}
                    {rotate.enabled ? (
                      <button type="button" onClick={rotate.execute}>
                        <ToolIcon name="rotate" />
                        Rotate
                      </button>
                    ) : null}
                    {mirrorLeftRight.enabled ? (
                      <button type="button" onClick={mirrorLeftRight.execute}>
                        Mirror left/right (Shift+R)
                      </button>
                    ) : null}
                    {mirrorTopBottom.enabled ? (
                      <button type="button" onClick={mirrorTopBottom.execute}>
                        Mirror top/bottom (Ctrl+R)
                      </button>
                    ) : null}
                    {alignmentActions.map((action) => (
                      <button
                        key={action.mode}
                        type="button"
                        onClick={action.execute}
                        disabled={!action.enabled}
                      >
                        {action.label}
                      </button>
                    ))}
                  </>
                ) : null}
                <span className="command-group-label">Advanced</span>
                <button
                  type="button"
                  data-testid="selection-filter-button"
                  aria-haspopup="dialog"
                  aria-expanded={selectionFilterOpen}
                  onClick={onOpenSelectionFilter}
                >
                  Choose Selectable Objects… (Ctrl+Shift+F)
                </button>
              </div>
            </div>
          </details>
          <details
            className="command-menu"
            name="editor-command-menu"
            data-testid="circuit-menu"
          >
            <summary>Circuit</summary>
            <div
              className="command-popover header-menu-popover"
              onClick={closeMenuAfterCommand}
            >
              <div
                className="command-section"
                role="group"
                aria-label="Hierarchy"
              >
                <span className="command-section-title" aria-hidden="true">
                  Hierarchy
                </span>
                <button
                  type="button"
                  data-testid="hierarchy-entry"
                  aria-pressed={hierarchy.treeOpen}
                  onClick={hierarchy.onToggleTree}
                >
                  {hierarchy.treeOpen
                    ? "Hide hierarchy tree"
                    : "Show hierarchy tree"}
                </button>
              </div>
              <div
                className="command-section"
                role="group"
                aria-label="Netlist"
              >
                <span className="command-section-title" aria-hidden="true">
                  Netlist
                </span>
                <button
                  type="button"
                  data-testid="copy-netlist"
                  title={`Copy as-authored ${netlistFormat === "spice" ? "SPICE (.spi)" : "Spectre (.scs)"} netlist`}
                  onClick={() => copyNetlist(netlistFormat)}
                >
                  Copy Netlist
                </button>
                <button type="button" onClick={onOpenNetlistConfiguration}>
                  Netlist Settings…
                </button>
                <button
                  type="button"
                  aria-expanded={instanceCodeOpen}
                  onClick={onOpenInstanceCode}
                >
                  Edit Device Data…
                </button>
                <button
                  type="button"
                  data-testid="testbench-entry"
                  aria-expanded={testbenchOpen}
                  onClick={onOpenTestbench}
                >
                  Testbench…
                </button>
                <button
                  type="button"
                  aria-haspopup="dialog"
                  aria-expanded={netlistPreflightOpen}
                  onClick={() => onOpenNetlistPreflight()}
                >
                  Review Netlist Issues…
                </button>
              </div>
            </div>
          </details>
        </div>

        <div className="app-chrome-actions">
          {/* Simulation, Agent, and Share are the right-side actions on both
              wide and half-width layouts. Keeping them in one fixed group
              leaves File, Edit, and Circuit anchored beside the brand. */}
          {simulationAction ? (
            <button
              type="button"
              className="app-action"
              data-testid="open-analog-simulation"
              aria-label="Analog simulation"
              aria-pressed={
                simulationState === "open" || simulationState === "maximized"
              }
              onClick={simulationAction}
            >
              <svg
                className="app-action-icon"
                viewBox="0 0 16 16"
                aria-hidden="true"
              >
                <path
                  d="M1.5 8c1.2-4 2.6-4 3.8 0s2.6 4 3.8 0 2.6-4 3.8 0"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
              <span className="app-action-label">
                {simulationState === "minimized"
                  ? "Simulate · Minimized"
                  : "Simulate"}
              </span>
            </button>
          ) : null}
          {agentAction ? (
            <button
              type="button"
              className="app-action app-action-agent"
              data-testid="open-agent"
              data-connection={agentAction.connection ?? undefined}
              title={agentAction.label}
              aria-label="Agent"
              onClick={() => {
                dismissOpenCommandMenus();
                agentAction.execute();
              }}
            >
              <svg
                className="app-action-icon"
                viewBox="0 0 16 16"
                aria-hidden="true"
              >
                <path
                  d="M8 1.5 9.4 6.6 14.5 8 9.4 9.4 8 14.5 6.6 9.4 1.5 8 6.6 6.6Z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                />
              </svg>

              {agentAction.connection ? (
                <span className="app-action-light" aria-hidden="true" />
              ) : null}
            </button>
          ) : null}
          {communityEnabled ? (
            <button
              type="button"
              className="app-action app-action-primary"
              data-testid="publish-gallery-button"
              aria-haspopup="dialog"
              aria-expanded={publishGalleryOpen}
              title="Share to Gallery"
              onClick={onPublishGallery}
            >
              Share to Gallery
            </button>
          ) : null}
          {/* Who is signed in, as the Gallery shows it; Sign in otherwise. */}
          {!import.meta.env?.ICM_DESKTOP && identityEnabled ? (
            <EditorAccountMenu signInReturnTo={signInReturnTo} />
          ) : null}
          {hostActions}
          {onOpenExternalLink ? (
            <CommunityLinks
              surface="editor"
              onOpenExternalLink={onOpenExternalLink}
            />
          ) : null}
          <div className="tokenzhang-credit">
            <span className="tokenzhang-credit-kicker">Presented by</span>
            <a
              className="tokenzhang-link"
              data-native-external-link={
                onOpenExternalLink ? "owner" : undefined
              }
              href={
                externalLinksEnabled || onOpenExternalLink
                  ? "https://tokenzhang.com"
                  : undefined
              }
              onClick={
                onOpenExternalLink
                  ? (event) => {
                      event.preventDefault();
                      onOpenExternalLink("owner");
                    }
                  : undefined
              }
              target="_blank"
              rel="noreferrer"
              aria-label="TokenZhang"
              title="TokenZhang"
            >
              <img
                className="tokenzhang-link-icon"
                src="/tokenzhang-favicon.png"
                alt=""
                width={12}
                height={12}
              />
              <span className="tokenzhang-link-label">TokenZhang</span>
            </a>
          </div>
        </div>
        {!import.meta.env?.ICM_DESKTOP && communityEnabled && (
          <CommunityLinks surface="editor" />
        )}
      </div>
      <DrawingToolbar {...drawingToolbar} />
      {projectTabs}
      <EditorTestTelemetry {...telemetry} />
    </header>
  );
}

/** Keep the online context read inside the Web-only account branch. */
function EditorAccountMenu({
  signInReturnTo,
}: {
  signInReturnTo?: string | undefined;
}) {
  const preload = useContext(AccountStatePreload);
  return (
    <AccountMenu
      inEditor
      alwaysVisible
      preload={preload}
      signInReturnTo={signInReturnTo}
    />
  );
}
