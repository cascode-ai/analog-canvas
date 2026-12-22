import { restoreCopyCredit } from "../gallery-lineage";
import type { EditorExportDelivery } from "../hosts/export-delivery";
import type { CloudProjectStore } from "../services/editor-services";
import type {
  NativeFileBinding,
  NativeProjectStore,
  NativeSaveOutcome,
} from "../hosts/native-project-store";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { createEmptyProject, createId } from "@icm/model";
import type { CircuitProject, GridRect, SchematicDocument } from "@icm/model";
import {
  CURRENT_PROJECT_FILE_VERSION,
  ProjectWriterNotActiveError,
  formatProjectFile,
  serializeCompactProject,
  serializeProject,
} from "@icm/project-protocol";
import {
  builtInSymbols,
  findUnsupportedProjectSymbolIds,
  createProjectSymbolResolver,
} from "@icm/symbols";

import { materializeRazaviProjectBulkConnections } from "../presentation/razavi-presentation";
import type {
  BrowserRecoveryFormalFileHint,
  BrowserRecoveryGeneration,
  BrowserRecoverySource,
} from "./browser-recovery-contract";
import type { RecoveryCoordinator } from "./recovery-coordinator";
import {
  readDismissedStartupRecoveries,
  rememberDismissedStartupRecovery,
} from "./startup-recovery-dismissals";
import {
  downloadTextArtifact,
  formatProjectOpenDiagnostics,
  projectFileBaseName,
  requestProjectDownload,
  stageProjectFile,
} from "./project-file-service";
import {
  projectChangeToken,
  sameProjectContent,
} from "./project-session-lifecycle";
import {
  createProjectSaveCoordinator,
  type ProjectSaveSnapshot,
} from "./project-save-coordinator";
import { projectHasMeaningfulContent } from "./project-content";
import { normalizeImportedProject } from "./project-import-normalization";
import type {
  CloudProjectBinding,
  CloudProjectSaveOutcome,
  CloudProjectSummary,
} from "../features/editor-shell/cloud-projects";
import {
  forgetRecentCloudProject,
  readRecentCloudProjectId,
  rememberRecentCloudProject,
} from "./cloud-project-session";
import { CLOUD_PROJECT_COPY } from "./cloud-project-copy";

export const REFRESH_RESTORE_STORAGE_KEY = "icm.restore-after-refresh.v1";

export interface ProjectFileSession {
  nativeBinding?: NativeFileBinding | null;
  persistenceState: PersistenceState;
  cloudBinding: CloudProjectBinding | null;
  savedBaseline: SavedProjectBaseline | null;
  safeSnapshotToken: string | null;
  /** Absent in tabs saved before publications were tracked. */
  publishedSnapshotToken?: string | null;
}

export interface SavedProjectBaseline {
  project: CircuitProject;
  viewBox: GridRect;
}

export type PersistenceState =
  "unbound" | "clean" | "dirty" | "saving" | "offline" | "conflict" | "failed";

/** Why the last Save in a dialog did not let it continue. */
export type SaveProblem =
  { kind: "signed-out" } | { kind: "failed"; message: string };

interface ReplaceGuardState {
  intent: string;
  /** `discarded` is true after Continue without saving. */
  perform: (discarded: boolean) => void | Promise<void>;
  /** Shown in the dialog, not only in the status bar behind it (#2155). */
  problem?: SaveProblem;
}

/** What a Cloud Save that did not save says, in the status bar and dialogs. */
function sameWritableProjectFile(
  left: CircuitProject,
  right: CircuitProject,
): boolean {
  try {
    return serializeCompactProject(left) === serializeCompactProject(right);
  } catch (error) {
    // A Project from a region with a newer writer can still open normally.
    if (error instanceof ProjectWriterNotActiveError) return false;
    throw error;
  }
}

function cloudSaveFailureText(
  outcome: Exclude<CloudProjectSaveOutcome, { status: "saved" }>,
  limit: number,
): string {
  switch (outcome.status) {
    case "signed-out":
      return `Sign in to save this ${CLOUD_PROJECT_COPY.singular}`;
    case "unreachable":
      return `${CLOUD_PROJECT_COPY.plural} unavailable; work remains local (${outcome.message})`;
    case "conflict":
      return `${CLOUD_PROJECT_COPY.singular} changed elsewhere at revision ${outcome.project.revision}; current work was not overwritten`;
    case "too-large":
      return `Project is too large for ${CLOUD_PROJECT_COPY.plural}; download a backup`;
    case "limit":
      return `${CLOUD_PROJECT_COPY.singular} limit reached (${outcome.projects.length}/${limit})`;
    case "not-found":
      return `${CLOUD_PROJECT_COPY.singular} no longer exists; current work remains local`;
    case "pending":
    case "rejected":
      return outcome.message;
  }
}

export interface ReplaceProjectOptions {
  nativeBinding?: NativeFileBinding | null;
  source?: BrowserRecoverySource;
  keepWorkingCopy?: boolean;
  formalFileHint?: BrowserRecoveryFormalFileHint;
  persistenceState?: PersistenceState;
  cloudBinding?: CloudProjectBinding | null;
  savedBaseline?: SavedProjectBaseline | null;
  /** An Agent opened it, which the Publish dialog notes beside the AI mark. */
  agentEdited?: boolean;
}

type RecoveryLifecycle = Pick<
  RecoveryCoordinator,
  | "workingCopyId"
  | "stage"
  | "cancelPending"
  | "flushNow"
  | "beginWorkingCopy"
  | "noteFormalFileHint"
  | "discover"
  | "readSessionProject"
  | "deleteSession"
> & {
  ready: boolean;
  sessions: RecoveryCoordinator["sessions"];
};

export interface UseProjectFileLifecycleOptions {
  /** Reuse canonical bytes for the exact committed snapshot; never acknowledges a save. */
  serializeReadable?: (project: CircuitProject) => string;
  nativeProjectStore?: NativeProjectStore;
  projectStore: CloudProjectStore | null;
  exportDelivery?: EditorExportDelivery;
  restoreWorkingSession?: boolean;
  externalWorkspaceRestored?: boolean;
  openProjectInTab?(
    project: CircuitProject,
    viewBox: GridRect,
    options: ReplaceProjectOptions,
    background?: boolean,
  ): Promise<boolean>;
  /** Null means unopened; otherwise activate its live draft before any GET. */
  selectOpenCloudProject?(
    id: string,
    background: boolean,
  ): Promise<boolean> | null;
  galleryEntryId?: string | undefined;
  project: CircuitProject;
  projectSessionId: string;
  viewBox: GridRect;
  defaultViewBox: GridRect;
  recovery: RecoveryLifecycle;
  installProject(
    project: CircuitProject,
    viewBox: GridRect,
    options: ReplaceProjectOptions,
  ): SchematicDocument;
  setStatus(message: string): void;
  onCloudProjectSaved(project: CloudProjectSummary): void;
  /** Commit feature-owned text buffers before taking a durable Project snapshot. */
  beforeSnapshot?(): Promise<CircuitProject | null>;
  hasPendingEdits?(): boolean;
  /** What keeps a Project from opening now, for a refusal to name (#1462). */
  describeOpenBlocker?(): string | null;
  /** Management of a Cloud resource shares the save acknowledgement boundary. */
  describeCloudSaveBlocker?(): string | null;
  /** Feature-local drafts follow an explicit recovery fork, never an arbitrary import. */
  onRecoverBuffers?(
    from: string,
    to: string,
    projectId: string,
  ): string | undefined;
}

export function useProjectFileLifecycle({
  serializeReadable = serializeProject,
  projectStore,
  nativeProjectStore,
  exportDelivery,
  restoreWorkingSession = false,
  externalWorkspaceRestored = false,
  openProjectInTab,
  selectOpenCloudProject,
  galleryEntryId,
  project,
  projectSessionId,
  viewBox,
  defaultViewBox,
  recovery,
  installProject,
  setStatus,
  onCloudProjectSaved,
  beforeSnapshot,
  hasPendingEdits,
  onRecoverBuffers,
  describeOpenBlocker,
  describeCloudSaveBlocker,
}: UseProjectFileLifecycleOptions) {
  // Read-only initializer: consuming the one-shot flag here would be a render
  // side effect, and a discarded render (StrictMode's double pass, a Suspense
  // retry) would eat the flag before the committed render sees it.
  const [restoreAfterRefresh] = useState(
    () =>
      !externalWorkspaceRestored &&
      typeof window !== "undefined" &&
      (restoreWorkingSession ||
        window.sessionStorage.getItem(REFRESH_RESTORE_STORAGE_KEY) === "true"),
  );
  const [startupRestoreReady, setStartupRestoreReady] =
    useState(!restoreAfterRefresh);
  useEffect(() => {
    if (restoreAfterRefresh) {
      window.sessionStorage.removeItem(REFRESH_RESTORE_STORAGE_KEY);
    }
  }, [restoreAfterRefresh]);
  const [startupCloudProjectId] = useState(() =>
    projectStore ? readRecentCloudProjectId() : null,
  );
  const refreshRestoreAttemptedRef = useRef(false);
  const [saveCoordinator] = useState(() =>
    createProjectSaveCoordinator<CloudProjectSaveOutcome>(),
  );
  const [nativeSaveCoordinator] = useState(() =>
    createProjectSaveCoordinator<NativeSaveOutcome>(),
  );
  const [nativeBinding, setNativeBindingState] =
    useState<NativeFileBinding | null>(null);
  const nativeBindingRef = useRef(nativeBinding);
  const nativeSavedTokenRef = useRef<string | null>(null);
  const setNativeBinding = (binding: NativeFileBinding | null) => {
    nativeBindingRef.current = binding;
    setNativeBindingState(binding);
  };
  const liveProjectRef = useRef(project);
  liveProjectRef.current = project;
  const liveSessionRef = useRef(projectSessionId);
  liveSessionRef.current = projectSessionId;
  const replacementEpochRef = useRef(0);
  /** Change token of the last snapshot published or exported; see hasUnsafeWork. */
  const safeSnapshotTokenRef = useRef<string | null>(null);
  /** Change token of the last snapshot published; see hasUnsavedChanges. */
  const publishedSnapshotTokenRef = useRef<string | null>(null);
  const [persistenceState, setPersistenceState] =
    useState<PersistenceState>("unbound");
  const [cloudBinding, setCloudBinding] = useState<CloudProjectBinding | null>(
    null,
  );
  const [savedProjectBaseline, setSavedProjectBaselineState] =
    useState<SavedProjectBaseline | null>(null);
  const savedProjectBaselineRef = useRef(savedProjectBaseline);
  const setSavedProjectBaseline = (baseline: SavedProjectBaseline | null) => {
    savedProjectBaselineRef.current = baseline;
    setSavedProjectBaselineState(baseline);
  };
  const persistenceChangeRef = useRef<{
    session: string;
    token: string;
  } | null>(null);
  const [replaceGuard, setReplaceGuard] = useState<ReplaceGuardState | null>(
    null,
  );
  const [replaceGuardSaving, setReplaceGuardSaving] = useState(false);
  /** A Save by hand found no account: Sign in to save is open. */
  const [saveSignInOpen, setSaveSignInOpen] = useState(false);
  /** A Save by hand met a newer Cloud version: its two ways out are open. */
  const [saveConflictOpen, setSaveConflictOpen] = useState(false);
  const [recoveryDialogOpen, setRecoveryDialogOpen] = useState(false);
  // Offered once: Ignore and Restore are remembered across reloads.
  const [dismissedStartupRecoveries, setDismissedStartupRecoveries] = useState(
    readDismissedStartupRecoveries,
  );

  function isDirtyWork(): boolean {
    return (
      hasPendingEdits?.() === true ||
      persistenceState === "dirty" ||
      persistenceState === "saving" ||
      persistenceState === "offline" ||
      persistenceState === "conflict" ||
      persistenceState === "failed"
    );
  }

  function holdsLiveProject(token: string | null): boolean {
    return (
      token !== null && projectChangeToken(liveProjectRef.current) === token
    );
  }

  /**
   * What the unsaved marks and a tab's close question show: dirty work,
   * unless the Gallery holds exactly these bytes. A publication is kept with
   * its history, so it saves the drawing the way the Cloud does; an exported
   * file is interchange and does not.
   */
  function hasUnsavedChanges(): boolean {
    if (hasPendingEdits?.()) return true;
    return (
      isDirtyWork() && !holdsLiveProject(publishedSnapshotTokenRef.current)
    );
  }

  /**
   * What an in-app replacement (New, Open, Revert, restore) asks about: the
   * persistence state says the work has not reached the Cloud or its file,
   * AND no equally safe copy of exactly these bytes exists anywhere else.
   * Publishing to the gallery or exporting the Project file stamps the
   * current snapshot safe — the drawing is recoverable from there, so
   * prompting again would be crying wolf. Any size counts: replacing takes
   * the tab's Undo with it, as closing the tab does.
   */
  function hasUnsafeReplacement(): boolean {
    if (hasPendingEdits?.()) return true;
    if (nativeProjectStore) return isDirtyWork();
    if (!isDirtyWork()) return false;
    return !holdsLiveProject(safeSnapshotTokenRef.current);
  }

  /**
   * The leave/refresh guards' predicate: unsafe work that is also a
   * meaningful drawing; a throwaway sketch is not worth a browser prompt.
   */
  function hasUnsafeWork(): boolean {
    if (!hasUnsafeReplacement()) return false;
    if (hasPendingEdits?.() || nativeProjectStore) return true;
    return projectHasMeaningfulContent(liveProjectRef.current);
  }

  function noteProjectSnapshotSafe(snapshot = liveProjectRef.current): void {
    safeSnapshotTokenRef.current = projectChangeToken(snapshot);
  }

  function noteProjectPublished(snapshot = liveProjectRef.current): void {
    noteProjectSnapshotSafe(snapshot);
    publishedSnapshotTokenRef.current = projectChangeToken(snapshot);
  }

  function replaceActiveProject(
    nextProject: CircuitProject,
    nextViewBox: GridRect = defaultViewBox,
    options: ReplaceProjectOptions = {},
  ): SchematicDocument {
    restoreCopyCredit(nextProject, options.cloudBinding);
    replacementEpochRef.current++;
    const previousBinding = nativeBindingRef.current;
    if (previousBinding && previousBinding.id !== options.nativeBinding?.id)
      void nativeProjectStore?.release(previousBinding.id).catch(() => {});
    setNativeBinding(options.nativeBinding ?? null);
    recovery.cancelPending();
    if (options.keepWorkingCopy !== true) {
      recovery.beginWorkingCopy(options.source ?? "new");
    }
    if (options.formalFileHint !== undefined) {
      recovery.noteFormalFileHint(options.formalFileHint);
    }
    const prepared = materializeRazaviProjectBulkConnections(nextProject);
    safeSnapshotTokenRef.current = null;
    publishedSnapshotTokenRef.current = null;
    const nextDocument = installProject(prepared.project, nextViewBox, options);
    const nextPersistenceState =
      options.persistenceState ??
      (options.source === "spice-import" || options.source === "recovered"
        ? "dirty"
        : options.source === "cloud-project"
          ? "clean"
          : "unbound");
    setPersistenceState(nextPersistenceState);
    const nextCloudBinding = options.cloudBinding ?? null;
    setCloudBinding(nextCloudBinding);
    setSavedProjectBaseline(options.savedBaseline ?? null);
    if (nextCloudBinding) {
      rememberRecentCloudProject(nextCloudBinding.id);
    } else {
      forgetRecentCloudProject();
    }
    recovery.stage(prepared.project, {
      unsavedAtSnapshot:
        nextPersistenceState !== "clean" && nextPersistenceState !== "unbound",
      cloudBinding: nextCloudBinding,
    });
    return nextDocument;
  }

  async function performProjectSaveToCloud(
    snapshot: ProjectSaveSnapshot,
    asNew = false,
  ): Promise<CloudProjectSaveOutcome> {
    if (!projectStore)
      return {
        status: "rejected",
        message: "Use Export Project File in this preview",
      };
    const savedCandidate = snapshot.project;
    setPersistenceState("saving");
    setStatus(
      `Saving ${savedCandidate.name} to ${CLOUD_PROJECT_COPY.destination}`,
    );
    recovery.stage(savedCandidate, { unsavedAtSnapshot: true, cloudBinding });
    void recovery.flushNow();
    const outcome = await projectStore.save(
      savedCandidate,
      asNew ? null : cloudBinding,
      galleryEntryId,
    );
    if (!snapshot.isCurrent()) return outcome;
    if (outcome.status === "saved") {
      const nextBinding = {
        id: outcome.project.id,
        revision: outcome.project.revision,
        ...(outcome.project.saveToken
          ? { saveToken: outcome.project.saveToken }
          : {}),
        galleryEntryId: outcome.project.galleryEntryId ?? null,
      };
      setCloudBinding(nextBinding);
      rememberRecentCloudProject(nextBinding.id);
      setSavedProjectBaseline({
        project: savedCandidate,
        viewBox: { ...viewBox },
      });
      const liveProject = liveProjectRef.current;
      let stillMatchesSavedCandidate = snapshot.matchesCurrentProject();
      recovery.stage(liveProject, {
        unsavedAtSnapshot: !stillMatchesSavedCandidate,
        cloudBinding: nextBinding,
      });
      void recovery.flushNow();
      if (!snapshot.isCurrent()) return outcome;
      stillMatchesSavedCandidate = snapshot.matchesCurrentProject();
      setPersistenceState(stillMatchesSavedCandidate ? "clean" : "dirty");
      onCloudProjectSaved(outcome.project);
      setStatus(
        stillMatchesSavedCandidate
          ? `Saved ${savedCandidate.name} to ${CLOUD_PROJECT_COPY.destination}`
          : `Saved ${savedCandidate.name} to ${CLOUD_PROJECT_COPY.destination}; newer edits remain unsaved`,
      );
      return outcome;
    }
    setPersistenceState(
      outcome.status === "pending"
        ? "dirty"
        : outcome.status === "unreachable"
          ? "offline"
          : outcome.status === "conflict"
            ? "conflict"
            : "failed",
    );
    setStatus(cloudSaveFailureText(outcome, projectStore.limit));
    return outcome;
  }

  function saveProjectToCloud(
    candidate?: CircuitProject,
    asNew = false,
  ): Promise<CloudProjectSaveOutcome> {
    const blocker = describeCloudSaveBlocker?.();
    if (blocker) {
      setStatus(`Can't save yet: ${blocker}. No work was discarded.`);
      return Promise.resolve({ status: "rejected", message: blocker });
    }
    return saveCoordinator.save({
      sessionId: projectSessionId,
      current: () => ({
        id: liveSessionRef.current,
        project: liveProjectRef.current,
      }),
      ...(candidate ? { candidate } : {}),
      ...(beforeSnapshot ? { beforeSnapshot } : {}),
      asNew,
      write: (snapshot) => performProjectSaveToCloud(snapshot, asNew),
      rejected: (reason) => ({
        status: "rejected",
        message:
          reason === "busy"
            ? "Another Cloud save is in progress; retry Save As after it completes"
            : reason === "drafts"
              ? "Source edits need attention; no work was discarded"
              : "Project changed before Cloud save; no new save was started",
      }),
      failed: (error, stillCurrent) => {
        const message = error instanceof Error ? error.message : "Save failed";
        if (stillCurrent) {
          setPersistenceState("failed");
          setStatus(`Save failed; work remains local (${message})`);
        }
        return { status: "rejected", message };
      },
    });
  }

  /**
   * A Cloud Save the person asked for (File > Save, Ctrl/Cmd+S, Check and
   * save). Agent saves, the replace guard's Save and continue and Shelf
   * renames call saveProjectToCloud directly.
   */
  function saveProjectToCloudByHand(
    candidate?: CircuitProject,
  ): Promise<CloudProjectSaveOutcome> {
    return saveProjectToCloud(candidate).then((outcome) => {
      // Signed out, the person is asked how to keep the work instead of a
      // line in the status bar (#2161).
      if (outcome.status === "signed-out") setSaveSignInOpen(true);
      // Saved elsewhere since: a copy, or the newer version (#3170).
      if (outcome.status === "conflict") setSaveConflictOpen(true);
      return outcome;
    });
  }

  /** The person's Save: the Project's file, the Cloud, or an export. */
  function saveByHand(): Promise<unknown> {
    return nativeProjectStore
      ? saveProjectToNative()
      : projectStore
        ? saveProjectToCloudByHand()
        : exportProjectFile();
  }

  function saveProjectToNative(
    candidate?: CircuitProject,
    asNew = false,
    intoLibrary = false,
    copyName?: string,
  ): Promise<NativeSaveOutcome> {
    return nativeSaveCoordinator.save({
      sessionId: projectSessionId,
      current: () => ({
        id: liveSessionRef.current,
        project: liveProjectRef.current,
      }),
      ...(candidate ? { candidate } : {}),
      ...(beforeSnapshot ? { beforeSnapshot } : {}),
      asNew,
      async write(snapshot) {
        if (!nativeProjectStore)
          return {
            status: "failed",
            message: "Local file storage is unavailable",
          };
        const binding = nativeBindingRef.current;
        const { writeNativeProject } =
          await import("../hosts/native-project-workspace");
        return writeNativeProject(
          snapshot,
          {
            store: nativeProjectStore,
            workingCopyId: recovery.workingCopyId,
            binding,
            previousState: persistenceState,
            recovery,
            view: viewBox,
            currentProject: () => liveProjectRef.current,
            acknowledge: (file) => {
              nativeSavedTokenRef.current = projectChangeToken(
                snapshot.project,
              );
              setNativeBinding(file);
            },
            installCopy: (copy, baseline, file, dirty) => {
              replaceActiveProject(copy, viewBox, {
                nativeBinding: file,
                savedBaseline: baseline,
                persistenceState: dirty ? "dirty" : "clean",
              });
              nativeSavedTokenRef.current = projectChangeToken(
                baseline.project,
              );
            },
            setBaseline: setSavedProjectBaseline,
            setState: setPersistenceState,
            report: setStatus,
          },
          asNew,
          intoLibrary,
          copyName,
        );
      },
      rejected: (reason) => ({
        status: "failed",
        message:
          reason === "busy"
            ? "Another save is in progress"
            : "Finish current edits before saving",
      }),
      failed: (error, current) => {
        const message = error instanceof Error ? error.message : "Save failed";
        if (current) {
          setPersistenceState("failed");
          setStatus(`Save failed: ${message}`);
        }
        return { status: "failed", message };
      },
    });
  }

  async function exportProjectFile(): Promise<void> {
    const exportSessionId = liveSessionRef.current;
    const snapshot = beforeSnapshot
      ? await beforeSnapshot()
      : liveProjectRef.current;
    if (!snapshot) return;
    if (!projectStore && exportDelivery) {
      const fileName = `${projectFileBaseName(snapshot.name)}.icproj.json`;
      try {
        const result = await exportDelivery.deliverFile({
          bytes: serializeReadable(snapshot),
          mediaType: "application/json",
          suggestedName: fileName,
        });
        if (liveSessionRef.current !== exportSessionId) return;
        if (result.status === "saved") {
          noteProjectSnapshotSafe(snapshot);
          setStatus(`Exported: ${fileName}`);
        } else
          setStatus(
            result.status === "cancelled"
              ? "Export cancelled"
              : `Export requested: ${fileName}`,
          );
      } catch (error) {
        if (liveSessionRef.current === exportSessionId)
          setStatus(
            `Export failed: ${error instanceof Error ? error.message : String(error)}`,
          );
      }
      return;
    }
    const outcome = requestProjectDownload(snapshot, {
      serializeProject: serializeReadable,
    });
    if (outcome.status !== "download-requested") {
      setStatus(`Export failed: ${outcome.message}`);
      return;
    }
    // The bytes now live in a local file: leaving no longer loses them.
    noteProjectSnapshotSafe(snapshot);
    recovery.noteFormalFileHint({
      name: outcome.fileName,
      lastDownloadRequestedAt: new Date().toISOString(),
    });
    setStatus(`Export requested: ${outcome.fileName}`);
  }

  async function downloadCurrentProjectBackup(): Promise<void> {
    const snapshot = beforeSnapshot
      ? await beforeSnapshot()
      : liveProjectRef.current;
    if (!snapshot) return;
    let projectText: string;
    try {
      projectText = serializeReadable(snapshot);
    } catch (error) {
      setStatus(
        `Backup failed: ${error instanceof Error ? error.message : "serialization failed"}`,
      );
      return;
    }
    const fileName = `${projectFileBaseName(project.name)}-backup.icproj.json`;
    const outcome = downloadTextArtifact(projectText, fileName);
    setStatus(
      outcome.status === "download-requested"
        ? `Backup requested: ${outcome.fileName}`
        : `Backup failed: ${outcome.message}`,
    );
  }

  async function guardDirtyReplacement(
    intent: string,
    perform: (discarded: boolean) => void | Promise<void>,
    /** Leaving the editor keeps the window's tabs, so it asks only as the
     * browser leave prompt does. */
    { leavesEditor = false }: { leavesEditor?: boolean } = {},
  ): Promise<void> {
    replacementEpochRef.current++;
    if (nativeProjectStore && nativeSaveCoordinator.isSaving()) {
      setStatus(
        "Wait for the file save to finish before replacing this Project",
      );
      return;
    }
    const snapshot = beforeSnapshot
      ? await beforeSnapshot()
      : liveProjectRef.current;
    if (!snapshot) return;
    if (!(leavesEditor ? hasUnsafeWork() : hasUnsafeReplacement())) {
      await perform(false);
      return;
    }
    recovery.stage(snapshot, { unsavedAtSnapshot: true, cloudBinding });
    await recovery.flushNow();
    setReplaceGuard({
      intent,
      perform,
    });
  }

  function cancelReplaceGuard(): void {
    if (replaceGuardSaving) return;
    setReplaceGuard(null);
  }

  function confirmReplaceGuard(): void {
    if (replaceGuardSaving) return;
    const guard = replaceGuard;
    if (!guard) return;
    setReplaceGuardSaving(true);
    void (async () => {
      recovery.cancelPending();
      await recovery.deleteSession(recovery.workingCopyId);
      setReplaceGuard(null);
      await guard.perform(true);
      setReplaceGuardSaving(false);
    })();
  }

  function saveAndContinueReplaceGuard(): void {
    const guard = replaceGuard;
    if (!guard || replaceGuardSaving) return;
    setReplaceGuardSaving(true);
    void (async () => {
      if (nativeProjectStore) {
        const savingSession = liveSessionRef.current;
        const outcome = await saveProjectToNative();
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
        if (
          outcome.status === "saved" &&
          liveSessionRef.current === savingSession &&
          !hasPendingEdits?.() &&
          projectChangeToken(liveProjectRef.current) ===
            nativeSavedTokenRef.current
        ) {
          setReplaceGuard(null);
          await guard.perform(false);
        } else if (outcome.status === "failed" || outcome.status === "conflict")
          noteReplaceGuardProblem({ kind: "failed", message: outcome.message });
        setReplaceGuardSaving(false);
        return;
      }
      if (!projectStore) {
        await exportAndContinue(guard);
        setReplaceGuardSaving(false);
        return;
      }
      const savingSession = liveSessionRef.current;
      const savingEpoch = replacementEpochRef.current;
      const outcome = await saveProjectToCloud();
      const baseline = savedProjectBaselineRef.current;
      if (
        outcome.status === "saved" &&
        liveSessionRef.current === savingSession &&
        replacementEpochRef.current === savingEpoch &&
        !hasPendingEdits?.() &&
        baseline !== null &&
        sameProjectContent(liveProjectRef.current, baseline.project)
      ) {
        setReplaceGuard(null);
        await guard.perform(false);
      } else
        noteReplaceGuardProblem(
          outcome.status === "signed-out"
            ? { kind: "signed-out" }
            : {
                kind: "failed",
                message:
                  outcome.status === "saved"
                    ? "Saved, but newer edits remain unsaved. Save again to continue."
                    : cloudSaveFailureText(outcome, projectStore.limit),
              },
        );
      setReplaceGuardSaving(false);
    })();
  }

  /** Shows why the guard's Save did not continue, in the guard itself. */
  function noteReplaceGuardProblem(problem: SaveProblem): void {
    setReplaceGuard((current) => (current ? { ...current, problem } : current));
  }

  /** Exports the Project file, then continues once the file holds this work. */
  async function exportAndContinue(guard: ReplaceGuardState): Promise<void> {
    const guardSessionId = liveSessionRef.current;
    await exportProjectFile();
    if (liveSessionRef.current === guardSessionId && !hasUnsafeReplacement()) {
      setReplaceGuard(null);
      await guard.perform(false);
    }
  }

  /** The guard's file way out when the Cloud cannot take the work. */
  function exportAndContinueReplaceGuard(): void {
    const guard = replaceGuard;
    if (!guard || replaceGuardSaving) return;
    setReplaceGuardSaving(true);
    void exportAndContinue(guard).finally(() => setReplaceGuardSaving(false));
  }

  function createNewProject(): void {
    void guardDirtyReplacement("Create a new Project", () => {
      const next = createEmptyProject(
        createId("project"),
        "New Circuit",
        createId("document"),
      );
      replaceActiveProject(next, defaultViewBox, { source: "new" });
      setStatus("Created a new Project");
    });
  }

  /** Puts the last saved version of this Project back, without asking;
   * null when it has none. */
  function restoreSavedProjectBaseline(): SchematicDocument | null {
    const baseline = savedProjectBaseline;
    if (!baseline) return null;
    return replaceActiveProject(baseline.project, baseline.viewBox, {
      source: "cloud-project",
      persistenceState: "clean",
      cloudBinding,
      savedBaseline: baseline,
      nativeBinding: nativeBindingRef.current,
    });
  }

  function revertToSavedProjectBaseline(): void {
    if (!savedProjectBaseline || !isDirtyWork()) return;
    void guardDirtyReplacement("Revert to the last saved Project", () => {
      const restored = restoreSavedProjectBaseline();
      if (restored)
        setStatus(`Reverted to saved Project revision ${restored.revision}`);
    });
  }

  function openRecoveryDialog(): void {
    void (async () => {
      await recovery.discover();
      setRecoveryDialogOpen(true);
    })();
  }

  function restoreRecoverySession(
    workingCopyId: string,
    generation: BrowserRecoveryGeneration,
  ): void {
    void (async () => {
      const read = await recovery.readSessionProject(workingCopyId, generation);
      if (read.status !== "valid") {
        setStatus(
          read.status === "unsupported-schema"
            ? "Recovery uses a newer Project schema and cannot be restored; download it instead"
            : `Recovery is not readable: ${
                read.status === "missing" ? "no stored record" : read.message
              }`,
        );
        return;
      }
      const unsupported = findUnsupportedProjectSymbolIds(
        read.project,
        builtInSymbols,
      );
      if (unsupported.length > 0) {
        setStatus(
          `Recovery uses unsupported non-Razavi symbols: ${unsupported.join(", ")}`,
        );
        return;
      }
      await guardDirtyReplacement(
        `Restore recovered Project ${read.project.name}`,
        async () => {
          const nextWorkingCopy = recovery.beginWorkingCopy("recovered");
          const bufferNotice = onRecoverBuffers?.(
            workingCopyId,
            nextWorkingCopy,
            read.project.id,
          );
          const recoveredDocument = replaceActiveProject(
            read.project,
            defaultViewBox,
            {
              source: "recovered",
              keepWorkingCopy: true,
              persistenceState: "dirty",
              cloudBinding: read.record.cloudBinding ?? null,
            },
          );
          setRecoveryDialogOpen(false);
          await recovery.discover();
          setStatus(
            `Restored recovery revision ${recoveredDocument.revision}${bufferNotice ? `. ${bufferNotice}` : ""}`,
          );
        },
      );
    })();
  }

  function downloadRecoveryBackup(
    workingCopyId: string,
    generation: BrowserRecoveryGeneration,
  ): void {
    void (async () => {
      const read = await recovery.readSessionProject(workingCopyId, generation);
      const summary = recovery.sessions.find(
        (session) => session.workingCopyId === workingCopyId,
      );
      if (read.status === "valid" || read.status === "unsupported-schema") {
        const text =
          read.status === "valid"
            ? formatProjectFile(read.record.projectText)
            : read.projectText;
        const name =
          summary?.projectName ??
          (read.status === "valid" ? read.record.projectName : "recovery");
        const fileName = `${projectFileBaseName(name)}-backup.icproj.json`;
        const outcome = downloadTextArtifact(text, fileName);
        setStatus(
          outcome.status === "download-requested"
            ? `Download requested: ${outcome.fileName}`
            : `Download failed: ${outcome.message}`,
        );
        return;
      }
      setStatus(
        `Backup not available: ${
          read.status === "missing" ? "no stored record" : read.message
        }`,
      );
    })();
  }

  function deleteRecoverySessionFromDialog(workingCopyId: string): void {
    void (async () => {
      const removed = await recovery.deleteSession(workingCopyId);
      await recovery.discover();
      setStatus(
        removed ? "Deleted recovery copy" : "Could not delete recovery copy",
      );
    })();
  }

  async function openProjectFile(
    file: File | null,
    options: {
      allowExactCurrentReplacement?: boolean;
      inTab?: boolean;
      nativeBinding?: NativeFileBinding;
    } = {},
  ): Promise<boolean> {
    if (!file) return false;
    const staged = await stageProjectFile(file, (candidate) =>
      findUnsupportedProjectSymbolIds(candidate, builtInSymbols),
    );
    if (staged.status === "rejected") {
      setStatus(
        `Project not opened — ${formatProjectOpenDiagnostics(staged.diagnostics)}`,
      );
      return false;
    }
    const normalized = normalizeImportedProject(
      staged.project,
      createProjectSymbolResolver(staged.project, builtInSymbols),
      { preserveCollapsedMemberPlacements: true },
    );
    const openedProject = normalized.project;
    const normalizedDocumentCount = normalized.changedDocumentIds.length;
    const drawn = normalized.drawnInstanceCount;
    const drawnNote =
      drawn > 0
        ? `, drew ${drawn} ${drawn === 1 ? "Instance" : "Instances"} the file kept off the sheet`
        : "";
    const openOptions: ReplaceProjectOptions = {
      ...(options.nativeBinding
        ? {
            nativeBinding: options.nativeBinding,
            savedBaseline: {
              project: structuredClone(openedProject),
              viewBox: defaultViewBox,
            },
          }
        : {}),
      source: "opened-file",
      formalFileHint: { name: staged.fileName },
      persistenceState:
        staged.migrated || normalizedDocumentCount > 0
          ? "dirty"
          : options.nativeBinding
            ? "clean"
            : nativeProjectStore
              ? "dirty"
              : "unbound",
    };
    let applied = false;
    const performOpen = async () => {
      if (options.inTab && openProjectInTab) {
        if (
          !(await openProjectInTab(openedProject, defaultViewBox, openOptions))
        )
          return;
      } else replaceActiveProject(openedProject, defaultViewBox, openOptions);
      applied = true;
      setStatus(
        staged.migrated
          ? `${
              // A current file can still migrate a retired value (its
              // Symbol Library lock) without changing schema.
              staged.sourceSchemaVersion === CURRENT_PROJECT_FILE_VERSION
                ? `Imported and updated ${staged.fileName} to the current format`
                : `Imported and upgraded ${staged.fileName} from schema ${staged.sourceSchemaVersion} to schema ${CURRENT_PROJECT_FILE_VERSION}`
            }${normalizedDocumentCount > 0 ? ` and normalized connectivity and Wire topology in ${normalizedDocumentCount} Cell${normalizedDocumentCount === 1 ? "" : "s"}${drawnNote}` : ""} — ${projectStore ? "save to Cloud or export" : "export"} to keep the upgrade`
          : normalizedDocumentCount > 0
            ? `Opened ${staged.fileName} and normalized connectivity and Wire topology in ${normalizedDocumentCount} Cell${normalizedDocumentCount === 1 ? "" : "s"}${drawnNote} — ${projectStore ? "save to Cloud or export" : "export"} to keep the repair`
            : `Opened ${staged.fileName} at revision ${staged.topDocumentRevision}`,
      );
    };
    if (options.inTab && openProjectInTab) {
      await performOpen();
      return applied;
    }
    if (
      options.allowExactCurrentReplacement &&
      sameWritableProjectFile(openedProject, project)
    ) {
      await performOpen();
      return applied;
    }
    await guardDirtyReplacement(`Open ${file.name}`, performOpen);
    return applied;
  }

  async function openCloudProjectById(
    projectId: string,
    inTab = false,
    background = false,
    /** Runs once the Project has been read, just before its tab opens. */
    beforeOpening?: () => void,
  ): Promise<{ applied: boolean; message?: string }> {
    if (!projectStore)
      return { applied: false, message: "Cloud storage is unavailable" };
    if (inTab && !beforeOpening) {
      const existing = selectOpenCloudProject?.(projectId, background);
      if (existing) {
        const applied = await existing;
        return {
          applied,
          ...(applied
            ? {}
            : {
                message: `Can't open a Project yet: ${describeOpenBlocker?.() ?? "another Project operation is running"}`,
              }),
        };
      }
    }
    const fetched = await projectStore.open(projectId);
    if (fetched.status !== "opened") {
      if (fetched.status === "not-found") forgetRecentCloudProject();
      setStatus(
        fetched.status === "signed-out"
          ? "Sign in again to open Cloud Projects"
          : fetched.status === "not-found"
            ? "That Cloud Project no longer exists"
            : `Could not open the Cloud Project: ${fetched.message}`,
      );
      return { applied: false, message: `Cloud open ${fetched.status}` };
    }
    const cloud = fetched.project;
    const staged = await stageProjectFile(
      {
        name: `${cloud.name}.icproj.json`,
        text: () => Promise.resolve(cloud.projectText),
      },
      (candidate) => findUnsupportedProjectSymbolIds(candidate, builtInSymbols),
    );
    if (staged.status === "rejected") {
      setStatus(
        `Cloud Project not opened — ${formatProjectOpenDiagnostics(staged.diagnostics)}`,
      );
      return {
        applied: false,
        message: formatProjectOpenDiagnostics(staged.diagnostics),
      };
    }
    let applied = false;
    const install = async () => {
      const baseline = {
        project: structuredClone(staged.project),
        viewBox: { ...defaultViewBox },
      };
      const openOptions: ReplaceProjectOptions = {
        source: "cloud-project",
        persistenceState: "clean",
        cloudBinding: {
          id: cloud.id,
          revision: cloud.revision,
          ...(cloud.saveToken ? { saveToken: cloud.saveToken } : {}),
          galleryEntryId: cloud.galleryEntryId ?? null,
        },
        savedBaseline: baseline,
      };
      if (inTab && openProjectInTab) {
        beforeOpening?.();
        if (
          !(await openProjectInTab(
            staged.project,
            defaultViewBox,
            openOptions,
            background,
          ))
        )
          return;
      } else replaceActiveProject(staged.project, defaultViewBox, openOptions);
      applied = true;
      setStatus(`Opened Cloud Project ${cloud.name}`);
    };
    if (
      (inTab && openProjectInTab) ||
      sameWritableProjectFile(staged.project, project)
    ) {
      await install();
      return {
        applied,
        ...(applied
          ? {}
          : {
              message: `Can't open a Project yet: ${describeOpenBlocker?.() ?? "another Project operation is running"}`,
            }),
      };
    }
    await guardDirtyReplacement(`Open Cloud Project ${cloud.name}`, install);
    return { applied };
  }

  /**
   * The conflict's newer version, in a tab of its own. This tab keeps its
   * drawing as an unsaved one that no longer belongs to the Cloud Project.
   */
  async function openNewerCloudVersion(): Promise<void> {
    setSaveConflictOpen(false);
    const binding = cloudBinding;
    const baseline = savedProjectBaseline;
    if (!binding) return;
    const opened = await openCloudProjectById(binding.id, true, false, () =>
      // The tab strip keeps the outgoing tab as last rendered.
      flushSync(() => {
        setCloudBinding(null);
        setSavedProjectBaseline(null);
        setPersistenceState("dirty");
      }),
    );
    if (opened.applied) {
      setStatus(
        "Opened the newer version. Your unsaved drawing stays in its own tab.",
      );
      return;
    }
    setCloudBinding(binding);
    setSavedProjectBaseline(baseline);
    setPersistenceState("conflict");
  }

  useEffect(() => {
    if (!restoreAfterRefresh || !recovery.ready) return;
    if (refreshRestoreAttemptedRef.current) return;
    refreshRestoreAttemptedRef.current = true;
    void (async () => {
      const read = await recovery.readSessionProject(
        recovery.workingCopyId,
        "latest",
      );
      if (read.status !== "valid") {
        setStatus("No restorable recovery was found for this refresh");
        return;
      }
      const unsupported = findUnsupportedProjectSymbolIds(
        read.project,
        builtInSymbols,
      );
      if (unsupported.length > 0) {
        setStatus(
          `Recovery uses unsupported non-Razavi symbols: ${unsupported.join(", ")}`,
        );
        return;
      }
      const restoredDocument = replaceActiveProject(
        read.project,
        defaultViewBox,
        {
          source: "recovered",
          keepWorkingCopy: true,
          persistenceState:
            read.record.unsavedAtSnapshot === false && read.record.cloudBinding
              ? "clean"
              : read.record.unsavedAtSnapshot === false
                ? "unbound"
                : "dirty",
          cloudBinding: read.record.cloudBinding ?? null,
          savedBaseline:
            read.record.unsavedAtSnapshot === false && read.record.cloudBinding
              ? {
                  project: structuredClone(read.project),
                  viewBox: { ...defaultViewBox },
                }
              : null,
        },
      );
      setStatus(`Restored recovery revision ${restoredDocument.revision}`);
      setStartupRestoreReady(true);
    })();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the recovery coordinator methods are stable for one mounted editor
  }, [restoreAfterRefresh, recovery.ready, recovery.workingCopyId]);

  const currentProjectChangeToken = projectChangeToken(project);
  useEffect(() => {
    const baseline = persistenceChangeRef.current;
    if (baseline === null || baseline.session !== projectSessionId) {
      persistenceChangeRef.current = {
        session: projectSessionId,
        token: currentProjectChangeToken,
      };
      return;
    }
    if (baseline.token !== currentProjectChangeToken) {
      persistenceChangeRef.current = {
        session: projectSessionId,
        token: currentProjectChangeToken,
      };
      const matchesSavedProject =
        savedProjectBaseline !== null &&
        sameProjectContent(savedProjectBaseline.project, project);
      setPersistenceState(matchesSavedProject ? "clean" : "dirty");
    }
  }, [
    currentProjectChangeToken,
    projectSessionId,
    savedProjectBaseline,
    project,
  ]);

  const startupRecovery =
    !externalWorkspaceRestored && !restoreAfterRefresh && !isDirtyWork()
      ? (recovery.sessions.find(
          (session) =>
            session.workingCopyId === recovery.workingCopyId &&
            session.latest?.review === "valid" &&
            session.latest.unsavedAtSnapshot === true &&
            !dismissedStartupRecoveries.has(session.latest.recordId) &&
            // Tiny sketches are not worth a banner; the manual Recover menu
            // still lists every snapshot.
            session.latest.meaningfulContent,
        ) ?? null)
      : null;
  const canRestoreStartupCloudProject =
    recovery.ready &&
    !externalWorkspaceRestored &&
    !restoreAfterRefresh &&
    !isDirtyWork() &&
    startupRecovery === null;

  return {
    /** Automatic refresh is valid only for the untouched initiating session. */
    captureReplacementTarget: () => {
      const session = liveSessionRef.current;
      const snapshot = liveProjectRef.current;
      const epoch = replacementEpochRef.current;
      return () =>
        liveSessionRef.current === session &&
        liveProjectRef.current === snapshot &&
        replacementEpochRef.current === epoch &&
        !hasPendingEdits?.() &&
        !describeOpenBlocker?.();
    },
    captureFileSession: (): ProjectFileSession => ({
      nativeBinding: nativeBindingRef.current,
      persistenceState,
      cloudBinding,
      savedBaseline: savedProjectBaseline,
      safeSnapshotToken: safeSnapshotTokenRef.current,
      publishedSnapshotToken: publishedSnapshotTokenRef.current,
    }),
    restoreFileSession: (session: ProjectFileSession) => {
      replacementEpochRef.current++;
      setNativeBinding(session.nativeBinding ?? null);
      setPersistenceState(session.persistenceState);
      setCloudBinding(session.cloudBinding);
      setSavedProjectBaseline(session.savedBaseline);
      safeSnapshotTokenRef.current = session.safeSnapshotToken;
      publishedSnapshotTokenRef.current =
        session.publishedSnapshotToken ?? null;
      persistenceChangeRef.current = null;
      setReplaceGuard(null);
      setSaveSignInOpen(false);
      setSaveConflictOpen(false);
      setRecoveryDialogOpen(false);
      if (session.cloudBinding)
        rememberRecentCloudProject(session.cloudBinding.id);
      else forgetRecentCloudProject();
    },
    startupRestoreReady,
    persistenceState,
    cloudBinding,
    nativeBinding,
    noteGalleryPublication: (id: string | null) =>
      setCloudBinding((current) =>
        current ? { ...current, galleryEntryId: id } : current,
      ),
    savedProjectBaseline,
    replaceGuard,
    replaceGuardSaving,
    saveSignInOpen,
    closeSaveSignIn: () => setSaveSignInOpen(false),
    saveConflictOpen,
    closeSaveConflict: () => setSaveConflictOpen(false),
    openNewerCloudVersion,
    recoveryDialogOpen,
    startupRecovery,
    startupCloudProjectId,
    canRestoreStartupCloudProject,
    restoreAfterRefresh,
    setRecoveryDialogOpen,
    isDirtyWork,
    hasUnsavedChanges,
    hasUnsafeWork,
    noteProjectPublished,
    replaceActiveProject,
    saveProjectToCloud,
    saveProjectToCloudByHand,
    saveByHand,
    saveProjectToNative,
    isSaveInFlight: () =>
      saveCoordinator.isSaving() || nativeSaveCoordinator.isSaving(),
    saveBusy: persistenceState === "saving",
    exportProjectFile,
    downloadCurrentProjectBackup,
    guardDirtyReplacement,
    cancelReplaceGuard,
    confirmReplaceGuard,
    saveAndContinueReplaceGuard,
    exportAndContinueReplaceGuard,
    dismissStartupRecovery: () => {
      const recordId = startupRecovery?.latest?.recordId;
      if (recordId)
        setDismissedStartupRecoveries(
          rememberDismissedStartupRecovery(recordId),
        );
    },
    createNewProject,
    revertToSavedProjectBaseline,
    restoreSavedProjectBaseline,
    openRecoveryDialog,
    restoreRecoverySession,
    downloadRecoveryBackup,
    deleteRecoverySessionFromDialog,
    openProjectFile,
    openCloudProjectById,
  };
}
