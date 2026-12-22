import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type ComponentType,
  type RefObject,
} from "react";

import { takeChosenFiles } from "../../components/chosen-files";
import type { NativeExternalTarget } from "../../hosts/native-external-links";
import type { RecentProjectFile } from "../../hosts/native-project-store";
import { PluginsLink } from "../plugins/plugins-link";
import type { RnlAppearance } from "@icm/rnl";

const rnlImports = [
  { id: "rnl-files", label: "RNL…", appearance: "canvas" },
  {
    id: "rnl-source-files",
    label: "RNL (preserve source appearance)…",
    appearance: "source",
  },
] as const;

export interface FileCommandMenuProps {
  NativeFileCommands?: ComponentType<
    NonNullable<FileCommandMenuProps["nativeFiles"]>
  >;
  nativeFiles?: {
    projectName: string;
    path: string | null;
    recent: RecentProjectFile[];
    busy: boolean;
    refresh(): void;
    open(id?: string): void;
    saveAs(options?: { name: string; intoLibrary: boolean }): void;
    forget(id: string): void;
    newProject?(): void;
  };
  cloudEnabled?: boolean;
  canRevert: boolean;
  hasRecoverySessions: boolean;
  checkAndSave: { enabled: boolean; execute: () => void };
  projectInputRef: RefObject<HTMLInputElement | null>;
  onNewProject: () => void;
  onSave: () => void;
  onImportProject: (file: File | null) => void;
  onImportSpice: (
    files: readonly File[],
    namingProfile?: "native" | "cadence-bang",
  ) => void;
  onImportRnl?: (files: readonly File[], appearance: RnlAppearance) => void;
  onExportProject: () => void;
  onExportSvg: () => void;
  onExportRaster: (format: "png" | "pdf") => void;
  onOpenExportOptions: () => void;
  onPrint: () => void;
  /**
   * Saves the netlist the Netlist panel shows, in the format it shows it in,
   * as a file.
   */
  onExportNetlist: () => void;
  onExportRnlSourceUpdate?: (() => void) | undefined;
  onRevert: () => void;
  onOpenRecovery: () => void;
  /** Opens Project Info, where the circuit and its Cell are named. */
  onOpenInfo?: () => void;
  /** Whether Import and Export may link to the site's plugin page. */
  externalLinksEnabled?: boolean | undefined;
  onOpenExternalLink?: ((target: NativeExternalTarget) => void) | undefined;
  /**
   * Drawn as the File group inside another menu (the header's File menu),
   * which refreshes the native file list when it opens, not as a menu of its
   * own.
   */
  embedded?: boolean;
}

function CommandSubmenu({
  id,
  title,
  open,
  onToggle,
  onClose,
  children,
}: {
  id: string;
  title: string;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = options.current;
    const menu = list?.closest<HTMLElement>(
      ".file-command-popover, .project-menu-popover",
    );
    if (!open || !list || !menu || getComputedStyle(menu).overflowY !== "auto")
      return;
    const shown = list.getBoundingClientRect();
    const view = menu.getBoundingClientRect();
    // Bring the options into view; when they do not fit, their first ones.
    menu.scrollTop += Math.max(
      0,
      Math.min(shown.bottom - view.bottom, shown.top - view.top),
    );
  }, [open]);
  return (
    <div
      className="export-submenu"
      onKeyDown={(event) => {
        if (open && event.key === "ArrowLeft") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
          trigger.current?.focus();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight" || event.key === "ArrowDown") {
            event.preventDefault();
            if (!open) onToggle();
            requestAnimationFrame(() =>
              trigger.current?.parentElement
                ?.querySelector<HTMLElement>(
                  ".export-submenu-options button, .export-submenu-options .file-import",
                )
                ?.focus(),
            );
          }
        }}
      >
        {title}
        <span aria-hidden="true">›</span>
      </button>
      <div
        ref={options}
        className="export-submenu-options"
        id={id}
        role="group"
        aria-label={title}
        hidden={!open}
      >
        {children}
      </div>
    </div>
  );
}

export function FileCommandMenu({
  NativeFileCommands,
  nativeFiles,
  cloudEnabled = true,
  canRevert,
  hasRecoverySessions,
  checkAndSave,
  projectInputRef,
  onNewProject,
  onSave,
  onImportProject,
  onImportSpice,
  onImportRnl,
  onExportProject,
  onExportSvg,
  onExportRaster,
  onOpenExportOptions,
  onPrint,
  onExportNetlist,
  onExportRnlSourceUpdate,
  onRevert,
  onOpenRecovery,
  onOpenInfo,
  externalLinksEnabled,
  onOpenExternalLink,
  embedded = false,
}: FileCommandMenuProps) {
  const pluginsLink = (
    <PluginsLink
      externalLinksEnabled={externalLinksEnabled}
      onOpenExternalLink={onOpenExternalLink}
    />
  );
  const [openSubmenu, setOpenSubmenu] = useState<"import" | "export" | null>(
    null,
  );
  const activateFileLabel = (
    event: ReactKeyboardEvent<HTMLLabelElement>,
  ): void => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.currentTarget.querySelector("input")?.click();
  };
  // Private Cloud Projects are listed on the account page and in the
  // project tabs' Shelf, not here.
  const commands = (
    <>
      {onOpenInfo ? (
        <button type="button" aria-haspopup="dialog" onClick={onOpenInfo}>
          Project Info
        </button>
      ) : null}
      <button type="button" onClick={onNewProject}>
        New Project
      </button>
      <button
        type="button"
        data-testid="save-cloud-project"
        aria-keyshortcuts={cloudEnabled || nativeFiles ? "Ctrl+S" : undefined}
        onClick={onSave}
        disabled={nativeFiles?.busy}
      >
        {cloudEnabled || nativeFiles ? "Save" : "Export Project File…"}
        {cloudEnabled || nativeFiles ? (
          <span aria-hidden="true"> (Ctrl+S)</span>
        ) : null}
      </button>
      {nativeFiles && NativeFileCommands ? (
        <NativeFileCommands {...nativeFiles} newProject={onNewProject} />
      ) : null}
      {cloudEnabled ? (
        <>
          <button
            type="button"
            data-testid="check-and-save"
            aria-keyshortcuts="Ctrl+Shift+S"
            disabled={!checkAndSave.enabled}
            onClick={checkAndSave.execute}
            title="Check ERC and visual issues, and save this Cloud Project"
          >
            Check and Save
            <span aria-hidden="true"> (Ctrl+Shift+S)</span>
          </button>
        </>
      ) : null}
      <div>
        <CommandSubmenu
          id="file-import-options"
          title="Import"
          open={openSubmenu === "import"}
          onToggle={() => {
            setOpenSubmenu((current) =>
              current === "import" ? null : "import",
            );
          }}
          onClose={() => setOpenSubmenu(null)}
        >
          <label
            className="file-import"
            tabIndex={0}
            onKeyDown={activateFileLabel}
          >
            Project File…
            <input
              ref={projectInputRef}
              data-testid="project-file"
              type="file"
              accept=".json,.icproj.json,application/json"
              onChange={(event) =>
                onImportProject(takeChosenFiles(event.currentTarget)[0] ?? null)
              }
            />
          </label>
          <label
            className="file-import"
            tabIndex={0}
            onKeyDown={activateFileLabel}
          >
            SPICE / SCS…
            <input
              data-testid="spice-files"
              type="file"
              accept=".spi,.cir,.ckt,.sp,.net,.cdl,.scs,.inc,.lib"
              multiple
              onChange={(event) =>
                onImportSpice(takeChosenFiles(event.currentTarget))
              }
            />
          </label>
          <label
            className="file-import"
            tabIndex={0}
            onKeyDown={activateFileLabel}
          >
            SPICE / SCS folder…
            <input
              data-testid="spice-folder"
              type="file"
              {...{ webkitdirectory: "" }}
              onChange={(event) =>
                onImportSpice(takeChosenFiles(event.currentTarget))
              }
            />
          </label>
          <label
            className="file-import"
            tabIndex={0}
            onKeyDown={activateFileLabel}
          >
            Cadence SPICE (`!` globals)…
            <input
              data-testid="cadence-spice-files"
              type="file"
              accept=".spi,.cir,.ckt,.sp,.net,.cdl,.scs,.inc,.lib"
              multiple
              onChange={(event) =>
                onImportSpice(
                  takeChosenFiles(event.currentTarget),
                  "cadence-bang",
                )
              }
            />
          </label>
          {onImportRnl &&
            rnlImports.map(({ id, label, appearance }) => (
              <label
                className="file-import"
                key={id}
                tabIndex={0}
                onKeyDown={activateFileLabel}
              >
                {label}
                <input
                  data-testid={id}
                  type="file"
                  accept=".spi,.cir,.ckt,.sp,.net,.cdl,.scs,.inc,.lib,.rnl"
                  multiple
                  onChange={(event) =>
                    onImportRnl(
                      takeChosenFiles(event.currentTarget),
                      appearance,
                    )
                  }
                />
              </label>
            ))}
          {pluginsLink}
        </CommandSubmenu>
      </div>
      <div>
        <CommandSubmenu
          id="file-export-options"
          title="Export"
          open={openSubmenu === "export"}
          onToggle={() => {
            setOpenSubmenu((current) =>
              current === "export" ? null : "export",
            );
          }}
          onClose={() => setOpenSubmenu(null)}
        >
          <button
            type="button"
            aria-label="Export Project File…"
            onClick={onExportProject}
          >
            Project File…
          </button>
          <button type="button" aria-label="Export SVG" onClick={onExportSvg}>
            Drawing as SVG
          </button>
          <button
            type="button"
            aria-label="Export PNG"
            onClick={() => onExportRaster("png")}
          >
            Drawing as PNG
          </button>
          <button
            type="button"
            aria-label="Export PDF"
            onClick={() => onExportRaster("pdf")}
          >
            Drawing as PDF
          </button>
          <button
            type="button"
            aria-label="Export Netlist"
            onClick={onExportNetlist}
          >
            Netlist…
          </button>
          {onExportRnlSourceUpdate ? (
            <button
              type="button"
              aria-label="Export RNL Source Update…"
              onClick={onExportRnlSourceUpdate}
            >
              RNL Source Update…
            </button>
          ) : null}
          {externalLinksEnabled !== false && !onOpenExternalLink && (
            <a
              className="plugins-link"
              href="/devices"
              target="_blank"
              rel="noopener noreferrer"
            >
              Device capabilities
            </a>
          )}
          {pluginsLink}
        </CommandSubmenu>
      </div>
      <button type="button" onClick={onOpenExportOptions}>
        Export options…
      </button>
      <button type="button" onClick={onPrint}>
        Print drawing…
      </button>
      {canRevert ? (
        <button type="button" onClick={onRevert}>
          Revert to Last Saved
        </button>
      ) : null}
      {hasRecoverySessions ? (
        <button type="button" onClick={onOpenRecovery}>
          Recover Unsaved Work…
        </button>
      ) : null}
    </>
  );
  if (embedded)
    return (
      <div className="command-section" role="group" aria-label="File">
        {/* The File menu's own summary names these commands. */}
        {commands}
      </div>
    );
  return (
    <details
      className="command-menu"
      name="editor-command-menu"
      onToggle={(event) => {
        if (event.currentTarget.open) nativeFiles?.refresh();
        else setOpenSubmenu(null);
      }}
    >
      <summary>File</summary>
      <div className="command-popover file-command-popover">{commands}</div>
    </details>
  );
}
