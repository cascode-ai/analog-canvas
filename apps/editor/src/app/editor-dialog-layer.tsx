import {
  Suspense,
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";

import type { AgentFileCandidateSummary } from "@icm/agent-adapter";

import { ChunkLoadBanner } from "../components/chunk-load-fallback";
import { EditorNotices } from "../components/editor-notices";
import { NewDeployBanner } from "../components/new-deploy-banner";
import {
  RecoveryAvailableBanner,
  RecoveryFailureBanner,
  WorkspaceReopenBanner,
} from "../components/recovery-banners";
import {
  LazyCellManagerDialog,
  LazyCellPropertiesDialog,
  LazyCellSymbolAuthoringDialog,
  LazyImportCellDialog,
  LazyConnectAgentPanel,
  LazyInsertComponentDialog,
  LazyNetlistPreflightDialog,
  LazyProjectSearchDialog,
  LazyPublishGalleryDialog,
  LazyRecentRecoveryDialog,
  LazyReplaceGuardDialog,
  LazySaveConflictDialog,
  LazySaveSignInDialog,
  LazyVersionHistoryDialog,
} from "./lazy-editor-dialogs";

export interface EditorDialogLayerProps {
  /** Brief outcomes that stand first in the notice column. */
  notices?: ReactNode;
  chunkLoadFailure: ComponentProps<typeof ChunkLoadBanner> | null;
  recoveryFailure: ComponentProps<typeof RecoveryFailureBanner> | null;
  recoveryAvailable: ComponentProps<typeof RecoveryAvailableBanner> | null;
  workspaceReopen: ComponentProps<typeof WorkspaceReopenBanner> | null;
  recentRecovery: ComponentProps<typeof LazyRecentRecoveryDialog> | null;
  replaceGuard: ComponentProps<typeof LazyReplaceGuardDialog> | null;
  saveSignIn: ComponentProps<typeof LazySaveSignInDialog> | null;
  saveConflict: ComponentProps<typeof LazySaveConflictDialog> | null;
  search: ComponentProps<typeof LazyProjectSearchDialog> | null;
  insertComponent: ComponentProps<typeof LazyInsertComponentDialog> | null;
  cellManager: ComponentProps<typeof LazyCellManagerDialog> | null;
  cellProperties: ComponentProps<typeof LazyCellPropertiesDialog> | null;
  cellSymbolAuthoring?: ComponentProps<
    typeof LazyCellSymbolAuthoringDialog
  > | null;
  importCell: ComponentProps<typeof LazyImportCellDialog> | null;
  netlistPreflight: ComponentProps<typeof LazyNetlistPreflightDialog> | null;
  publishGallery: ComponentProps<typeof LazyPublishGalleryDialog> | null;
  versionHistory: ComponentProps<typeof LazyVersionHistoryDialog> | null;
  agentConnection: ComponentProps<typeof LazyConnectAgentPanel> | null;
  agentFileApproval: {
    candidate: AgentFileCandidateSummary;
    onReject: () => void;
    onApprove: () => void;
  } | null;
}

export function EditorDialogLoading() {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="editor-action-dialog"
      aria-label="Loading dialog"
      onCancel={(event) => event.preventDefault()}
    >
      <p className="editor-action-dialog-body" role="status">
        Loading dialog…
      </p>
    </dialog>
  );
}

/** All modal/overlay UI kept outside the persistent editor workspace. */
export function EditorDialogLayer({
  notices,
  chunkLoadFailure,
  recoveryFailure,
  recoveryAvailable,
  workspaceReopen,
  recentRecovery,
  replaceGuard,
  saveSignIn,
  saveConflict,
  search,
  insertComponent,
  cellManager,
  cellProperties,
  cellSymbolAuthoring,
  importCell,
  netlistPreflight,
  publishGallery,
  versionHistory,
  agentConnection,
  agentFileApproval,
}: EditorDialogLayerProps) {
  return (
    <>
      <EditorNotices>
        {notices}
        {chunkLoadFailure ? <ChunkLoadBanner {...chunkLoadFailure} /> : null}
        <NewDeployBanner />
        {recoveryFailure ? (
          <RecoveryFailureBanner {...recoveryFailure} />
        ) : null}
        {recoveryAvailable ? (
          <RecoveryAvailableBanner {...recoveryAvailable} />
        ) : workspaceReopen ? (
          <WorkspaceReopenBanner {...workspaceReopen} />
        ) : null}
      </EditorNotices>
      <Suspense fallback={<EditorDialogLoading />}>
        {recentRecovery ? (
          <LazyRecentRecoveryDialog {...recentRecovery} />
        ) : null}
        {replaceGuard ? <LazyReplaceGuardDialog {...replaceGuard} /> : null}
        {saveSignIn ? <LazySaveSignInDialog {...saveSignIn} /> : null}
        {saveConflict ? <LazySaveConflictDialog {...saveConflict} /> : null}
        {search ? <LazyProjectSearchDialog {...search} /> : null}
        {insertComponent ? (
          <LazyInsertComponentDialog {...insertComponent} />
        ) : null}
        {cellManager ? <LazyCellManagerDialog {...cellManager} /> : null}
        {cellProperties ? (
          <LazyCellPropertiesDialog {...cellProperties} />
        ) : null}
        {cellSymbolAuthoring ? (
          <LazyCellSymbolAuthoringDialog {...cellSymbolAuthoring} />
        ) : null}
        {importCell ? <LazyImportCellDialog {...importCell} /> : null}
        {netlistPreflight ? (
          <LazyNetlistPreflightDialog {...netlistPreflight} />
        ) : null}
        {publishGallery ? (
          <LazyPublishGalleryDialog {...publishGallery} />
        ) : null}
        {versionHistory ? (
          <LazyVersionHistoryDialog {...versionHistory} />
        ) : null}
        {agentConnection ? (
          <LazyConnectAgentPanel {...agentConnection} />
        ) : null}
      </Suspense>
      {agentFileApproval ? (
        <div className="agent-panel" data-testid="agent-file-approval">
          <section
            className="agent-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Approve Agent file import"
          >
            <div className="agent-panel-header">
              <h2>Approve Agent file import</h2>
            </div>
            <p>
              The Agent staged a {agentFileApproval.candidate.kind} candidate.
              It has not changed this Project. Replacing it will end the current
              Agent session.
            </p>
            <dl className="agent-file-candidate-summary">
              <div>
                <dt>Project</dt>
                <dd>{agentFileApproval.candidate.projectName}</dd>
              </div>
              <div>
                <dt>Documents</dt>
                <dd>{agentFileApproval.candidate.documentCount}</dd>
              </div>
              <div>
                <dt>Instances</dt>
                <dd>{agentFileApproval.candidate.instanceCount}</dd>
              </div>
            </dl>
            {agentFileApproval.candidate.diagnostics.length > 0 ? (
              <ul className="agent-panel-audit">
                {agentFileApproval.candidate.diagnostics.map(
                  (diagnostic, index) => (
                    <li key={`${diagnostic.severity}-${index}`}>
                      <span>{diagnostic.severity}</span>
                      <span>{diagnostic.message}</span>
                    </li>
                  ),
                )}
              </ul>
            ) : null}
            <div className="agent-panel-controls">
              <button
                type="button"
                data-testid="agent-file-reject"
                onClick={agentFileApproval.onReject}
              >
                Reject
              </button>
              <button
                type="button"
                data-testid="agent-file-approve"
                onClick={agentFileApproval.onApprove}
              >
                Replace Project
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </>
  );
}
