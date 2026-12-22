// How the editor is entered and left: the link a window opens with, links
// opened into restored tabs, a Gallery entry opening in a tab, and leaving
// for the Gallery.
import { loadBranch } from "../gallery-lineage";
import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { CircuitProject, GridRect } from "@icm/model";
import type { ProjectWorkspace } from "../document/project-workspace";
import type { UseRecoveryCoordinatorResult } from "../document/recovery-coordinator";
import type { useProjectFileLifecycle } from "../document/use-project-file-lifecycle";
import type { useUnsavedWorkGuard } from "../document/use-unsaved-work-guard";
import type {
  GalleryEntryContext,
  createGalleryExampleCommands,
} from "../features/editor-shell/gallery-example-commands";
import type { useNetlistExportPreferences } from "../features/netlist-export/netlist-export-preferences";
import { prepareNetlistExample } from "../features/netlist-export/netlist-process";
import {
  BOARD_EDITOR,
  pendingBoardGalleryEntry,
  takeBoardGalleryEntry,
} from "../board-editor";
import {
  ARENA_ENTRY_NOTICES,
  arenaProjectCopy,
  loadArenaEntryProject,
} from "../arena-entry";
import {
  arenaEntryOf,
  rememberArenaEntryOnSignIn,
} from "../arena-entry-address";
import { requestSignIn } from "../components/sign-in-request";
import type { EditorServices } from "../services/editor-services";
import { DEFAULT_VIEWBOX } from "./default-view-box";
import type { useAgentProjectResources } from "./use-agent-hosts";
import type { useGalleryPublishing } from "./use-gallery-publishing";
import type { useProjectTabSessions } from "./use-project-tab-sessions";

type ProjectFileLifecycle = ReturnType<typeof useProjectFileLifecycle>;
type GalleryExampleCommands = ReturnType<typeof createGalleryExampleCommands>;
type GalleryPublishing = ReturnType<typeof useGalleryPublishing>;
type ProjectTabSessions = ReturnType<typeof useProjectTabSessions>;
type AgentProjectResourcesOptions = Parameters<
  typeof useAgentProjectResources
>[0];
type BootLink = ReturnType<typeof useBootLink>;

/**
 * Takes `new=1` out of the address once the new circuit is open. The address
 * is what the window's tabs are saved under, so a refresh then brings back
 * what was drawn, and only a fresh New Circuit starts another.
 */
function forgetNewProjectRequest(): void {
  const url = new URL(window.location.href);
  if (url.searchParams.get("new") !== "1") return;
  url.searchParams.delete("new");
  window.history.replaceState(
    window.history.state,
    "",
    url.pathname + url.search + url.hash,
  );
}

/** Opens what the window's link asks for, once, as the editor boots. */
export function useBootLink({
  project,
  showTest,
  initialGalleryEntryId,
  restoredWorkspace,
  capabilities,
  bootRequestsNewProject,
  preparedInitialProject,
  setStatus,
  netlistPreferences,
  openProjectInTabRef,
  restoreAfterRefresh,
  replaceActiveProject,
  openCloudProjectById,
  openGalleryEntryById,
}: {
  project: CircuitProject;
  showTest: (folderId: string) => void;
  initialGalleryEntryId: string | null;
  restoredWorkspace: ProjectWorkspace | null;
  capabilities: EditorServices["capabilities"];
  bootRequestsNewProject: boolean;
  preparedInitialProject: CircuitProject;
  setStatus: Dispatch<SetStateAction<string>>;
  netlistPreferences: ReturnType<typeof useNetlistExportPreferences>;
  openProjectInTabRef: AgentProjectResourcesOptions["openProjectInTabRef"];
  restoreAfterRefresh: ProjectFileLifecycle["restoreAfterRefresh"];
  replaceActiveProject: ProjectFileLifecycle["replaceActiveProject"];
  openCloudProjectById: ProjectFileLifecycle["openCloudProjectById"];
  openGalleryEntryById: GalleryExampleCommands["openGalleryEntryById"];
}) {
  // The Board queues its first circuit before navigating to the Gallery link.
  // That route checks availability while the Board queue owns the open.
  const [boardOwnsGalleryLink] = useState(
    () =>
      initialGalleryEntryId !== null &&
      initialGalleryEntryId === pendingBoardGalleryEntry(),
  );
  // A Gallery URL is an explicit open intent, even when another project tab
  // was active when this browser window last saved its workspace.
  const restoredGalleryLink = useRef(
    capabilities.community &&
      restoredWorkspace &&
      !restoreAfterRefresh &&
      !boardOwnsGalleryLink
      ? initialGalleryEntryId
      : null,
  );
  const restoredCloudLink = useRef(
    restoredWorkspace && !restoreAfterRefresh && !initialGalleryEntryId
      ? new URLSearchParams(window.location.search).get("project")
      : null,
  );
  // So is New Circuit: it opens a new tab beside the ones brought back,
  // rather than showing the circuit this window drew last.
  const restoredNewLink = useRef(
    restoredWorkspace !== null &&
      !restoreAfterRefresh &&
      bootRequestsNewProject,
  );

  // boot Project only; ordinary sessions never re-run these.
  const [pendingTest, setPendingTest] = useState<{
    projectId: string;
    folderId: string;
  }>();
  useEffect(() => {
    if (pendingTest && project.id === pendingTest.projectId) {
      setPendingTest(undefined);
      if (project.simulationFolders.some((f) => f.id === pendingTest.folderId))
        showTest(pendingTest.folderId);
      else setStatus("The saved test is missing.");
    }
  }, [pendingTest, project, showTest, setStatus]);
  const bootTargetHandled = useRef(false);
  useEffect(() => {
    if (
      import.meta.env?.ICM_DESKTOP ||
      !capabilities.community ||
      bootTargetHandled.current
    )
      return;
    bootTargetHandled.current = true;
    // A safe recovery refresh reloads the same URL: the pending restore owns
    // this boot. Re-running the URL's boot target here would fork the
    // working-copy identity and orphan the snapshot the restore is about to
    // read.
    if (restoreAfterRefresh || boardOwnsGalleryLink) return;
    // A Schematic Arena "Draw it yourself" link (#1695) opens that side's
    // drawing as a new project of the Voter's own, beside whatever this
    // window brought back; a sign-in reloads or returns to this address.
    const arenaEntry = arenaEntryOf(window.location.search);
    if (arenaEntry) {
      setStatus("Opening the drawing from the Schematic Arena…");
      void loadArenaEntryProject(arenaEntry).then(async (result) => {
        if (result.ok) {
          const copy = arenaProjectCopy(result.project);
          await openProjectInTabRef.current(copy, DEFAULT_VIEWBOX, {
            source: "opened-file",
            persistenceState: "dirty",
          });
          forgetArenaEntryAddress();
          setStatus(`Opened ${copy.name}`);
          return;
        }
        if (result.reason === "sign-in") {
          rememberArenaEntryOnSignIn(arenaEntry);
          requestSignIn();
        } else forgetArenaEntryAddress();
        setStatus(ARENA_ENTRY_NOTICES[result.reason]);
      });
      return;
    }
    const branchParams = new URLSearchParams(window.location.search);
    const branchId = branchParams.get("branch");
    const revision = branchParams.get("revision");
    const sharedId = branchParams.get("branchTests");
    const test =
      sharedId &&
      (branchParams.has("folderId") || branchParams.has("binding") || revision);
    if ((branchId && revision) || sharedId) {
      const opening = test
        ? import("../components/gallery-version-project").then(
            ({ branchPublicTest }) => branchPublicTest(sharedId!, branchParams),
          )
        : branchId && revision
          ? loadBranch(branchId, revision)
          : import("../components/gallery-version-project").then(
              ({ branchSharedProject }) => branchSharedProject(sharedId!),
            );
      void opening
        .then(async (branch) => {
          const opened = await openProjectInTabRef.current(
            branch,
            DEFAULT_VIEWBOX,
            {
              source: "opened-file",
              persistenceState: "dirty",
            },
          );
          if (!opened) return;
          window.history.replaceState(null, "", "/editor");
          if (test) {
            setPendingTest({
              projectId: branch.id,
              folderId: branchParams.get("folderId")!,
            });
            setStatus("Independent copy opened");
            return;
          }
          setStatus(
            sharedId
              ? branch.simulationFolders.length
                ? "Independent copy opened - Open Simulation to run shared Testbenches"
                : "Independent copy opened"
              : "Opened independent Branch",
          );
        })
        .catch((error: unknown) =>
          setStatus(error instanceof Error ? error.message : String(error)),
        );
      return;
    }
    if (restoredWorkspace) return;
    const exampleId = new URLSearchParams(window.location.search).get(
      "example",
    );
    // A tile on the shelf opens straight into its Project.
    const shelfProjectId = new URLSearchParams(window.location.search).get(
      "project",
    );
    const requestsNewProject = bootRequestsNewProject;
    if (initialGalleryEntryId) {
      void openGalleryEntryById(initialGalleryEntryId, false, true);
      return;
    }
    const historySearch = new URLSearchParams(window.location.search);
    const historyEntryId = historySearch.get("history");
    if (historyEntryId) {
      const versionId = historySearch.get("version");
      const versionNo = Number(historySearch.get("versionNo"));
      if (!versionId || !Number.isInteger(versionNo) || versionNo < 1) {
        setStatus("Invalid historical branch link");
        return;
      }
      setStatus("Opening historical version as a new branch…");
      void import("../components/gallery-version-project")
        .then(async ({ loadGalleryVersionProject }) => {
          const snapshot = await loadGalleryVersionProject(
            historyEntryId,
            versionId,
            fetch,
            versionNo,
          );
          await openProjectInTabRef.current(snapshot, DEFAULT_VIEWBOX, {
            source: "opened-file",
            persistenceState: "dirty",
          });
        })
        .catch((error: unknown) =>
          setStatus(error instanceof Error ? error.message : String(error)),
        );
      return;
    }
    const referenceId = historySearch.get("reference");
    if (referenceId) {
      setStatus("Opening reference design…");
      void import("../features/quick-tour/reference-projects")
        .then(({ loadReferenceProject }) => loadReferenceProject(referenceId))
        .then((project) => {
          // A fresh window holds only the blank boot Project: replace it.
          replaceActiveProject(project, DEFAULT_VIEWBOX, {
            source: "opened-file",
            persistenceState: "dirty",
          });
          setStatus("Opened an unsaved copy of the reference design");
        })
        .catch((error: unknown) =>
          setStatus(error instanceof Error ? error.message : String(error)),
        );
      return;
    }
    if (requestsNewProject) {
      replaceActiveProject(preparedInitialProject, DEFAULT_VIEWBOX);
      setStatus("Created a new Project");
      return;
    }
    if (shelfProjectId) {
      setStatus("Opening your Cloud Project…");
      void openCloudProjectById(shelfProjectId, true);
      return;
    }
    if (exampleId) {
      void import("../examples/library-examples")
        .then(
          ({
            createLibraryExampleProject,
            libraryExampleOpens,
            libraryProjectExamples,
          }) => {
            const exampleProject = createLibraryExampleProject(exampleId);
            const example = libraryProjectExamples.find(
              (candidate) => candidate.id === exampleId,
            );
            if (!exampleProject || !example) return;
            if (!libraryExampleOpens(exampleProject)) {
              setStatus("Built-in examples are available only on localhost");
              return;
            }
            replaceActiveProject(
              prepareNetlistExample(
                exampleProject,
                netlistPreferences.preferences.profiles[
                  netlistPreferences.selected
                ],
              ),
              DEFAULT_VIEWBOX,
            );
            setStatus(`Opened example: ${example.name}`);
          },
        )
        .catch(() => {
          setStatus("Built-in example could not load");
        });
    }
  }, [initialGalleryEntryId, restoreAfterRefresh]);
  return { restoredGalleryLink, restoredCloudLink, restoredNewLink };
}

/** Opens a Gallery entry in a tab, or in the boot placeholder it replaces. */
export function useGalleryTabEntry({
  initialGalleryEntryId,
  restoredWorkspace,
  preparedInitialProject,
  project,
  setGalleryEntryContext,
  codeDraftDirty,
  openGalleryProjectInTabRef,
  isDirtyWork,
  hasUnsafeWork,
  replaceActiveProject,
  createTabSession,
  projectTabs,
}: {
  initialGalleryEntryId: string | null;
  restoredWorkspace: ProjectWorkspace | null;
  preparedInitialProject: CircuitProject;
  project: CircuitProject;
  setGalleryEntryContext: GalleryPublishing["setGalleryEntryContext"];
  codeDraftDirty: boolean;
  openGalleryProjectInTabRef: RefObject<
    (
      project: CircuitProject,
      view: GridRect,
      context: GalleryEntryContext,
    ) => Promise<boolean>
  >;
  isDirtyWork: ProjectFileLifecycle["isDirtyWork"];
  hasUnsafeWork: ProjectFileLifecycle["hasUnsafeWork"];
  replaceActiveProject: ProjectFileLifecycle["replaceActiveProject"];
  createTabSession: ProjectTabSessions["createTabSession"];
  projectTabs: ProjectTabSessions["projectTabs"];
}) {
  openGalleryProjectInTabRef.current = (next, view, context) => {
    // A fresh deep link has only a boot placeholder, not a user Project to
    // preserve. Fill it so opening a Gallery circuit does not leave an empty
    // extra tab; restored workspaces always take the additive path below.
    if (
      !restoredWorkspace &&
      initialGalleryEntryId === context.id &&
      projectTabs.tabs.length === 1 &&
      project.id === preparedInitialProject.id &&
      !isDirtyWork() &&
      !hasUnsafeWork() &&
      !codeDraftDirty
    ) {
      replaceActiveProject(next, view);
      setGalleryEntryContext(context);
      return Promise.resolve(true);
    }
    return projectTabs.open(
      () => ({
        ...createTabSession(next, view, {
          source: "opened-file",
          persistenceState: "unbound",
        }),
        publication: context,
      }),
      null,
      context.id,
    );
  };
}

function findGalleryTab(
  projectTabs: ProjectTabSessions["projectTabs"],
  entryId: string,
) {
  return projectTabs
    .entries()
    .find(({ session }) => session.publication?.id === entryId);
}

function useBoardGalleryLinks(
  restoringWorkspace: boolean,
  projectTabs: ProjectTabSessions["projectTabs"],
  openGalleryEntryById: GalleryExampleCommands["openGalleryEntryById"],
  setStatus: Dispatch<SetStateAction<string>>,
): void {
  const receiver = useRef({
    ready: false,
    draining: false,
    projectTabs,
    openGalleryEntryById,
  });
  receiver.current.projectTabs = projectTabs;
  receiver.current.openGalleryEntryById = openGalleryEntryById;

  useEffect(() => {
    if (restoringWorkspace || window.name !== BOARD_EDITOR.target) return;
    const current = receiver.current;
    current.ready = true;
    async function openPending() {
      if (current.draining) return;
      current.draining = true;
      try {
        while (current.ready) {
          const id = takeBoardGalleryEntry();
          if (!id) return;
          const matching = findGalleryTab(current.projectTabs, id);
          if (matching) await current.projectTabs.select(matching.id);
          else await current.openGalleryEntryById(id, false, true);
        }
      } catch (error) {
        setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        current.draining = false;
      }
    }
    const receive = () => void openPending();
    window.addEventListener(BOARD_EDITOR.event, receive);
    receive();
    return () => {
      current.ready = false;
      window.removeEventListener(BOARD_EDITOR.event, receive);
    };
  }, [restoringWorkspace, setStatus]);
}

/** Opens the link a window was given into the tabs it brought back. */
export function useRestoredTabLinks({
  restoringWorkspace,
  bootRequestsNewProject,
  setStatus,
  codeDraftDirty,
  openCloudProjectById,
  openGalleryEntryById,
  refreshGalleryEntry,
  restoredGalleryLink,
  restoredCloudLink,
  restoredNewLink,
  restoredTabs,
  projectTabs,
}: {
  restoringWorkspace: boolean;
  bootRequestsNewProject: boolean;
  setStatus: Dispatch<SetStateAction<string>>;
  codeDraftDirty: boolean;
  openCloudProjectById: ProjectFileLifecycle["openCloudProjectById"];
  openGalleryEntryById: GalleryExampleCommands["openGalleryEntryById"];
  refreshGalleryEntry: GalleryExampleCommands["refreshGalleryEntry"];
  restoredGalleryLink: BootLink["restoredGalleryLink"];
  restoredCloudLink: BootLink["restoredCloudLink"];
  restoredNewLink: BootLink["restoredNewLink"];
  restoredTabs: ProjectTabSessions["restoredTabs"];
  projectTabs: ProjectTabSessions["projectTabs"];
}) {
  useBoardGalleryLinks(
    restoringWorkspace,
    projectTabs,
    openGalleryEntryById,
    setStatus,
  );
  useEffect(() => {
    const entryId = restoredGalleryLink.current;
    if (restoringWorkspace || !entryId) return;
    const matching = findGalleryTab(projectTabs, entryId);
    if (matching && matching.id !== projectTabs.activeId) {
      void projectTabs.select(matching.id).then((selected) => {
        if (!selected) restoredGalleryLink.current = null;
      });
      return;
    }
    restoredGalleryLink.current = null;
    if (!matching) {
      void openGalleryEntryById(entryId, false, true);
    } else if (
      !matching.session.dirty &&
      !matching.session.unsafe &&
      !codeDraftDirty
    ) {
      void refreshGalleryEntry(matching.session.publication!);
    }
  }, [restoringWorkspace, projectTabs.activeId]);
  useEffect(() => {
    const cloudId = restoredCloudLink.current;
    if (restoringWorkspace || !cloudId) return;
    restoredCloudLink.current = null;
    void openCloudProjectById(cloudId, true);
  }, [restoringWorkspace]);
  useEffect(() => {
    if (restoringWorkspace || !restoredNewLink.current) return;
    restoredNewLink.current = false;
    forgetNewProjectRequest();
    // Tabs that could not be restored leave their message standing.
    if (restoredTabs.value) setStatus("Created a new Project");
  }, [restoringWorkspace]);
  useEffect(() => {
    // A new circuit this window opened fresh is simply the working one now.
    if (bootRequestsNewProject && !restoredNewLink.current)
      forgetNewProjectRequest();
  }, []);
}

/**
 * Leaves the editor for the Gallery wall, keeping a recovery copy.
 */
export function createLeaveEditor({
  project,
  stageRecovery,
  flushRecovery,
  captureAuthoredProject,
  cloudBinding,
  isDirtyWork,
  guardDirtyReplacement,
  dropDiscardedWork,
  allowNextBrowserUnload,
}: {
  project: CircuitProject;
  stageRecovery: UseRecoveryCoordinatorResult["stage"];
  flushRecovery: UseRecoveryCoordinatorResult["flushNow"];
  captureAuthoredProject: () => Promise<CircuitProject | null>;
  cloudBinding: ProjectFileLifecycle["cloudBinding"];
  isDirtyWork: ProjectFileLifecycle["isDirtyWork"];
  guardDirtyReplacement: ProjectFileLifecycle["guardDirtyReplacement"];
  dropDiscardedWork: ProjectTabSessions["dropDiscardedWork"];
  allowNextBrowserUnload: ReturnType<typeof useUnsavedWorkGuard>;
}) {
  // The header's Gallery link leaves through the guard for unsaved work, with
  // a recovery copy kept.
  const leaveFor = (intent: string, path: string) => (): void => {
    void guardDirtyReplacement(
      intent,
      async (discarded) => {
        if (discarded) await dropDiscardedWork();
        else {
          const snapshot = await captureAuthoredProject();
          if (!snapshot) return;
          stageRecovery(snapshot, {
            unsavedAtSnapshot: isDirtyWork() || snapshot !== project,
            cloudBinding,
          });
          await flushRecovery();
        }
        allowNextBrowserUnload();
        window.location.assign(path);
      },
      { leavesEditor: true },
    );
  };
  return {
    toGallery: leaveFor("Go to Gallery", "/"),
  };
}

/** The entry is handled: a reload opens the editor, not another copy. */
function forgetArenaEntryAddress(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete("arena-battle");
  url.searchParams.delete("arena-side");
  window.history.replaceState(window.history.state, "", url);
}
