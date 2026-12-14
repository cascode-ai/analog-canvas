import { projectItem, useShelfFolders } from "./shelf-folders";
import { MAX_PROJECT_NAME_LENGTH } from "@icm/model";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TilePreview } from "./tile-preview";
import { InlineConfirm } from "./inline-confirm";
import { ProjectConflicts } from "./project-conflicts";
import { readSessionUser } from "./account";

import {
  CLOUD_PROJECT_LIMIT,
  cloudProjectPreviewUrl,
  deleteCloudProject,
  editShelfProject,
  openCloudProject,
  setShelfFavorite,
  listCloudProjects,
  saveCloudProject,
  type CloudProjectSummary,
} from "../features/editor-shell/cloud-projects";
import { noteCloudProjectDeleted } from "../document/cloud-project-session";
import { dateTimeLabel } from "../date-label";
import { formatProjectFile, parseProject } from "@icm/project-protocol";
import {
  VersionHistoryDialog,
  type VersionHistorySource,
} from "./version-history-dialog";
import { Masonry } from "./masonry";
import { MyDuplicateCheck } from "./my-duplicate-check";
import { downloadBlob } from "../hosts/download-link";

/**
 * "My shelf": a member's own saved circuits as a wall rather than a list of
 * names in a menu. Every tile is private — the worker scopes both the listing
 * and each thumbnail to the signed-in account — so the shelf is a personal
 * corner of the same server the community gallery lives on.
 */

export type ShelfState =
  | { status: "loading" }
  | { status: "signed-out" }
  | { status: "unreachable"; message: string }
  | { status: "ready"; projects: readonly CloudProjectSummary[] };

export async function loadShelf(
  fetchLike: typeof fetch = fetch,
): Promise<ShelfState> {
  const outcome = await listCloudProjects(fetchLike);
  if (outcome.status === "listed") {
    return { status: "ready", projects: outcome.projects };
  }
  if (outcome.status === "signed-out") return { status: "signed-out" };
  return { status: "unreachable", message: outcome.message };
}

/** A null server list after a delete keeps the other tiles already shown. */
export function shelfAfterDelete(
  state: ShelfState,
  deletedId: string,
  projects: readonly CloudProjectSummary[] | null,
): ShelfState {
  if (projects) return { status: "ready", projects };
  return state.status === "ready"
    ? {
        status: "ready",
        projects: state.projects.filter((item) => item.id !== deletedId),
      }
    : state;
}

/** Opening a shelf tile hands the id to the editor, which loads the Project. */
export function shelfProjectHref(projectId: string): string {
  return `/editor?project=${encodeURIComponent(projectId)}`;
}

export function ShelfWall() {
  const [state, setState] = useState<ShelfState>({ status: "loading" });
  const shelf = useShelfFolders(state.status === "ready");
  const [history, setHistory] = useState<CloudProjectSummary | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(
    null,
  );

  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<{
    project: CloudProjectSummary;
    x: number;
    y: number;
  } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const outside = (event: PointerEvent) => {
      if (
        !menuRef.current?.contains(event.target as Node) &&
        !menuButtonRef.current?.contains(event.target as Node)
      )
        setMenu(null);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenu(null);
        menuButtonRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", key);
    };
  }, [menu]);
  const showMenu = (project: CloudProjectSummary, x: number, y: number) => {
    setMenu({
      project,
      x: Math.max(8, Math.min(x, window.innerWidth - 220)),
      y: Math.max(8, Math.min(y, window.innerHeight - 290)),
    });
  };
  const replaceSummary = (project: CloudProjectSummary) =>
    setState((current) =>
      current.status === "ready"
        ? {
            status: "ready",
            projects: [
              project,
              ...current.projects.filter((item) => item.id !== project.id),
            ],
          }
        : current,
    );

  const historySource = useMemo<VersionHistorySource | undefined>(() => {
    if (!history) return undefined;
    const endpoint = `/api/projects/${encodeURIComponent(history.id)}`;
    let revision = history.revision;
    let saveToken = history.saveToken;
    return {
      currentLabel: "Current draft",
      async loadVersions() {
        const response = await fetch(`${endpoint}/versions`, {
          credentials: "same-origin",
        });
        if (!response.ok) return null;
        const result = await response.json();
        revision = result.revision;
        saveToken = result.saveToken;
        return result.versions;
      },
      async loadProject(versionId) {
        const response = await fetch(
          versionId
            ? `${endpoint}/versions/${encodeURIComponent(versionId)}/project`
            : endpoint,
          { credentials: "same-origin" },
        );
        if (!response.ok) throw new Error("Could not load this draft version.");
        const result = await response.json();
        return parseProject(
          versionId ? result.projectText : result.project.projectText,
        );
      },
      previewUrl: (versionId) =>
        `${endpoint}/versions/${encodeURIComponent(versionId)}/preview.svg`,
      async restore(versionId) {
        const response = await fetch(
          `${endpoint}/versions/${encodeURIComponent(versionId)}/restore`,
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "If-Match": saveToken ?? `revision-${revision}` },
          },
        );
        if (!response.ok)
          throw new Error(
            response.status === 409
              ? "This draft changed elsewhere. Reopen history before restoring; no changes were overwritten."
              : "Could not restore this draft version. Try again.",
          );
      },
      async branch(project) {
        const result = await saveCloudProject(project, null);
        if (result.status === "pending") throw new Error(result.message);
        if (result.status !== "saved")
          throw new Error(
            `Could not create a Shelf branch (${result.status}).`,
          );
        replaceSummary(result.project);
        setHistory(null);
        return true;
      },
    };
  }, [history]);

  async function act(
    project: CloudProjectSummary,
    action: "duplicate" | "rename" | "export" | "favorite",
    renamed?: string,
  ) {
    setMenu(null);
    if (busyId) return;
    const name = renamed?.trim();
    if (action === "rename" && (!name || name === project.name)) {
      setRenaming(null);
      return;
    }
    setBusyId(project.id);
    setError(null);
    try {
      if (action === "favorite") {
        replaceSummary(await setShelfFavorite(project.id, !project.favorite));
      } else if (action === "export") {
        const loaded = await openCloudProject(project.id);
        if (loaded.status !== "opened")
          throw new Error(
            loaded.status === "signed-out"
              ? "Sign in to export this Project."
              : loaded.status === "not-found"
                ? "This Project was not found."
                : loaded.message,
          );
        downloadBlob(
          new Blob([formatProjectFile(loaded.project.projectText)], {
            type: "application/json",
          }),
          `${loaded.project.name.replace(/[\\/:*?"<>|]/gu, "_")}.icproj.json`,
        );
      } else {
        const result = await editShelfProject(
          project.id,
          action === "rename"
            ? { kind: "rename", name: name! }
            : { kind: "duplicate" },
        );
        if (result.status === "saved") {
          replaceSummary(result.project);
          setRenaming(null);
          if (action === "rename")
            requestAnimationFrame(() => menuButtonRef.current?.focus());
        } else
          throw new Error(
            result.status === "conflict"
              ? "This Project changed in another tab. Refresh your shelf and try again; no changes were overwritten."
              : result.status === "limit"
                ? `Your shelf has reached its ${CLOUD_PROJECT_LIMIT}-Project limit. Export or remove a Project before duplicating.`
                : result.status === "pending" ||
                    result.status === "rejected" ||
                    result.status === "unreachable"
                  ? result.message
                  : `Could not ${action} this Project (${result.status}).`,
          );
      }
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not complete this action. Try again.",
      );
    } finally {
      setBusyId(null);
    }
  }

  const refresh = useCallback(() => {
    let cancelled = false;
    // A reader the page knows is signed out has no shelf to ask for: the
    // sign-in prompt shows at once (#2163).
    void readSessionUser()
      .then((session): Promise<ShelfState> | ShelfState =>
        session.available && !session.user
          ? { status: "signed-out" }
          : loadShelf(),
      )
      .then((next) => {
        if (!cancelled) setState(next);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => refresh(), [refresh]);

  async function removeProject(project: CloudProjectSummary): Promise<void> {
    if (busyId) return;
    setBusyId(project.id);
    const outcome = await deleteCloudProject(project.id);
    setBusyId(null);
    if (outcome.status === "deleted") {
      // An editor tab of it, when this browser tab returns to the editor,
      // becomes an unsaved draft instead of a saved Project that is gone.
      noteCloudProjectDeleted(project.id);
      setState((current) =>
        shelfAfterDelete(current, project.id, outcome.projects),
      );
    } else {
      setError(outcome.message);
      throw new Error(outcome.message);
    }
  }

  if (state.status === "loading") {
    return (
      <p className="gallery-status" data-testid="shelf-loading">
        Loading your shelf…
      </p>
    );
  }

  if (state.status === "signed-out") {
    return (
      <p className="gallery-status" data-testid="shelf-signed-out">
        Sign in to keep your own shelf. Circuits you save there stay private to
        your account until you publish one to the gallery.
      </p>
    );
  }

  if (state.status === "unreachable") {
    return (
      <p className="gallery-status" data-testid="shelf-unreachable">
        Could not reach your shelf: {state.message}
      </p>
    );
  }

  if (state.projects.length === 0) {
    return (
      <>
        {shelf.gallery()}
        <p className="gallery-status" data-testid="shelf-empty">
          Your shelf is empty. Open the <a href="/editor">editor</a>, draw
          something, and use File → Save to keep it here.
        </p>
        <MyDuplicateCheck />
      </>
    );
  }

  return (
    <section className="gallery-wall" data-testid="shelf-wall">
      {error ? (
        <p role="alert" className="shelf-action-error">
          {error}
        </p>
      ) : null}
      <p className="shelf-count" data-testid="shelf-count">
        {state.projects.length} of {CLOUD_PROJECT_LIMIT} saved · only you can
        see these
      </p>
      <MyDuplicateCheck />
      {shelf.gallery()}
      <Masonry
        aria-label="Circuits on your shelf"
        items={state.projects
          .filter((p) =>
            shelf.search
              ? shelf.matches(p.name)
              : shelf.location(p.id) === shelf.active,
          )
          .sort(
            (a, b) =>
              Number(!!b.favorite) - Number(!!a.favorite) ||
              b.updatedAt.localeCompare(a.updatedAt) ||
              a.id.localeCompare(b.id),
          )
          .map((project) => ({
            key: project.id,
            node: (
              <div
                className="gallery-tile-wrap"
                {...shelf.draggable(projectItem(project))}
              >
                <a
                  className="gallery-tile"
                  href={shelfProjectHref(project.id)}
                  data-testid={`shelf-tile-${project.id}`}
                >
                  <TilePreview
                    key={`${project.id}-${project.revision}`}
                    src={cloudProjectPreviewUrl(project.id, project.revision)}
                    alt={`Preview of ${project.name}`}
                  />
                  <span className="gallery-tile-copy">
                    <span className="gallery-tile-name">
                      {project.favorite ? (
                        <span aria-label="Favorite">★ </span>
                      ) : null}
                      {project.name}
                    </span>
                    {shelf.search ? (
                      <span className="gallery-tile-meta">
                        {shelf.pathLabel(shelf.location(project.id))}
                      </span>
                    ) : null}
                    <span className="gallery-tile-meta">
                      <time dateTime={project.updatedAt}>
                        {dateTimeLabel(project.updatedAt)}
                      </time>
                      {" · "}
                      <span className="shelf-tile-revision">
                        revision {project.revision}
                      </span>
                    </span>
                  </span>
                </a>
                <button
                  type="button"
                  className="shelf-tile-actions"
                  aria-label={`Actions for ${project.name}`}
                  aria-haspopup="menu"
                  aria-expanded={menu?.project.id === project.id}
                  data-testid={`shelf-actions-${project.id}`}
                  disabled={busyId !== null}
                  onClick={(event) => {
                    menuButtonRef.current = event.currentTarget;
                    if (menu?.project.id === project.id) {
                      setMenu(null);
                      return;
                    }
                    const rect = event.currentTarget.getBoundingClientRect();
                    showMenu(project, rect.left, rect.bottom);
                  }}
                >
                  •••
                </button>
                {renaming?.id === project.id ? (
                  <form
                    className="shelf-rename-form"
                    autoComplete="off"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void act(project, "rename", renaming.name);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape" && busyId === null) {
                        event.preventDefault();
                        setRenaming(null);
                        menuButtonRef.current?.focus();
                      }
                    }}
                  >
                    <input
                      aria-label="Project name"
                      autoComplete="off"
                      autoFocus
                      maxLength={MAX_PROJECT_NAME_LENGTH}
                      value={renaming.name}
                      disabled={busyId !== null}
                      onChange={(event) =>
                        setRenaming({
                          id: project.id,
                          name: event.target.value,
                        })
                      }
                    />
                    <button
                      type="submit"
                      disabled={busyId !== null || !renaming.name.trim()}
                    >
                      Save name
                    </button>
                    <button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => {
                        setRenaming(null);
                        menuButtonRef.current?.focus();
                      }}
                    >
                      Keep it
                    </button>
                  </form>
                ) : null}
                <InlineConfirm
                  className="shelf-tile-delete"
                  data-testid={`shelf-delete-${project.id}`}
                  aria-label={`Delete ${project.name} from your shelf`}
                  disabled={busyId !== null}
                  onConfirm={() => removeProject(project)}
                >
                  Delete
                </InlineConfirm>
                {project.conflicted ? (
                  <ProjectConflicts
                    id={project.id}
                    onResolved={() => void refresh()}
                  />
                ) : null}
              </div>
            ),
          }))}
      />
      {history && historySource ? (
        <VersionHistoryDialog
          entryId={history.id}
          entryName={history.name}
          source={historySource}
          onClose={() => setHistory(null)}
          onRestored={() => {
            setHistory(null);
            void refresh();
          }}
        />
      ) : null}
      {menu ? (
        <div
          className="shelf-context-menu"
          ref={menuRef}
          role="menu"
          aria-label={`Actions for ${menu.project.name}`}
          style={{ left: menu.x, top: menu.y }}
          onKeyDown={(event) => {
            const items = [
              ...event.currentTarget.querySelectorAll<HTMLElement>(
                '[role="menuitem"]',
              ),
            ];
            const index = items.indexOf(document.activeElement as HTMLElement);
            const next =
              event.key === "ArrowDown"
                ? (index + 1) % items.length
                : event.key === "ArrowUp"
                  ? (index + items.length - 1) % items.length
                  : event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? items.length - 1
                      : null;
            if (next !== null) {
              event.preventDefault();
              items[next]?.focus();
            }
          }}
        >
          <a
            role="menuitem"
            href={shelfProjectHref(menu.project.id)}
            target="_blank"
            rel="noreferrer"
            onClick={() => setMenu(null)}
          >
            Open in new tab
          </a>
          <button
            role="menuitem"
            type="button"
            onClick={() => {
              setHistory(menu.project);
              setMenu(null);
            }}
          >
            Version history
          </button>
          <button
            role="menuitem"
            type="button"
            disabled={busyId !== null}
            onClick={() => void act(menu.project, "duplicate")}
          >
            Duplicate
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              shelf.chooseMove(projectItem(menu.project));
              setMenu(null);
            }}
          >
            Move to…
          </button>
          <button
            role="menuitem"
            type="button"
            disabled={busyId !== null}
            onClick={() => {
              setRenaming({ id: menu.project.id, name: menu.project.name });
              setMenu(null);
            }}
          >
            Rename
          </button>
          <button
            role="menuitem"
            type="button"
            disabled={busyId !== null}
            onClick={() => void act(menu.project, "export")}
          >
            Export
          </button>
          <button
            role="menuitem"
            type="button"
            disabled={busyId !== null}
            onClick={() => void act(menu.project, "favorite")}
          >
            {menu.project.favorite ? "Remove favorite" : "Favorite"}
          </button>
        </div>
      ) : null}
    </section>
  );
}
