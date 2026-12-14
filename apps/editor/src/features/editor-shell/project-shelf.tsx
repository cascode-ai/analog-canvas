import { MAX_PROJECT_NAME_LENGTH } from "@icm/model";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ContextMenu } from "../../components/context-menu";
import { InlineConfirm } from "../../components/inline-confirm";
import { projectItem, useShelfFolders } from "../../components/shelf-folders";
import {
  cloudProjectPreviewUrl,
  setShelfFavorite,
  type CloudProjectSummary,
} from "./cloud-projects";

type View = { expanded: string[]; scroll: number };
function readView(key: string): View {
  try {
    const view = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (Array.isArray(view?.expanded)) return view;
  } catch {
    /* Browser storage may be unavailable. */
  }
  return { expanded: [], scroll: 0 };
}
export function ProjectShelf({
  user,
  active,
  open,
  projects,
  busy,
  onOpen,
  onRename,
  onDelete,
  reload,
}: {
  user: string | null;
  active: string | undefined;
  open: boolean;
  projects: readonly CloudProjectSummary[];
  busy: boolean;
  onOpen(id: string): void;
  onRename(id: string, name: string): Promise<void>;
  onDelete(id: string): Promise<void>;
  reload(): Promise<void>;
}) {
  const shelf = useShelfFolders(open && !!user);
  const key = "shelf-view:" + user;
  const [view, setView] = useState(() => readView(key));
  const scroll = useRef(view.scroll);
  const tree = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{
    project: CloudProjectSummary;
    x: number;
    y: number;
  } | null>(null);
  const previewTimer = useRef<number | undefined>(undefined);
  const cancelPreview = () => {
    window.clearTimeout(previewTimer.current);
    setPreview(null);
  };
  useEffect(() => () => window.clearTimeout(previewTimer.current), [open]);
  const [preview, setPreview] = useState<{
    src: string;
    top: number;
    left: number;
  } | null>(null);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<"Favorites" | "Recent" | null>(null);
  useEffect(() => {
    if (open && user) void reload();
  }, [open, user, reload]);
  const browsingTree = !shelf.search && !filter;
  useLayoutEffect(() => {
    if (tree.current && open)
      tree.current.scrollTop = browsingTree ? scroll.current : 0;
  }, [open, shelf.folders, projects, browsingTree]);
  function remember(next: View) {
    if (view.expanded !== next.expanded) setView(next);
    scroll.current = next.scroll;
    try {
      sessionStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* In-memory state still works. */
    }
  }
  async function run(action: () => Promise<void>) {
    try {
      setError("");
      await action();
      setEditing(null);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Could not update this project.",
      );
    }
  }
  function row(p: CloudProjectSummary, depth = 0) {
    const show = (x: number, y: number) => {
      cancelPreview();
      setMenu({ project: p, x, y });
    };
    const rename = () => setEditing({ id: p.id, name: p.name });
    if (editing?.id === p.id)
      return (
        <form
          key={p.id}
          className="shelf-edit"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => onRename(p.id, editing.name.trim()));
          }}
        >
          <input
            className="hierarchy-filter"
            aria-label="Shelf project name"
            value={editing.name}
            maxLength={MAX_PROJECT_NAME_LENGTH}
            autoFocus
            onChange={(e) =>
              setEditing({ id: p.id, name: e.currentTarget.value })
            }
            onKeyDown={(e) => {
              if (e.key === "Escape") setEditing(null);
            }}
          />
          <button disabled={busy || !editing.name.trim()}>Save</button>
          <button type="button" onClick={() => setEditing(null)}>
            Cancel
          </button>
        </form>
      );
    return (
      <div
        className="hierarchy-node shelf-project"
        key={p.id}
        data-active={p.id === active || undefined}
        style={{ paddingLeft: Math.min(5, depth) * 12 + 16 }}
        {...shelf.draggable(projectItem(p))}
        onContextMenu={(e) => {
          e.preventDefault();
          show(e.clientX, e.clientY);
        }}
      >
        <button
          className="hierarchy-node-label"
          aria-label={p.name}
          aria-current={p.id === active}
          disabled={busy}
          onClick={() => {
            cancelPreview();
            onOpen(p.id);
          }}
          onMouseEnter={(e) => {
            const bounds = e.currentTarget.getBoundingClientRect();
            if (!menu)
              previewTimer.current = window.setTimeout(
                () =>
                  setPreview({
                    left:
                      (tree.current?.getBoundingClientRect().right ??
                        bounds.right) + 10,
                    top: Math.max(
                      4,
                      Math.min(bounds.top, window.innerHeight - 148),
                    ),
                    src: cloudProjectPreviewUrl(p.id, p.revision),
                  }),
                420,
              );
          }}
          onMouseLeave={cancelPreview}
        >
          <span aria-hidden="true">{p.favorite ? "★" : "◇"}</span>
          <span>
            {p.name}
            {shelf.search ? (
              <small>{shelf.pathLabel(shelf.location(p.id))}</small>
            ) : null}
          </span>
        </button>
        <span className="hierarchy-row-actions">
          <button
            title="Rename"
            aria-label={"Rename " + p.name}
            disabled={busy}
            onClick={rename}
          >
            ✎
          </button>
          <InlineConfirm
            aria-label={"Delete " + p.name}
            title="Delete"
            disabled={busy}
            onConfirm={() => onDelete(p.id)}
          >
            ×
          </InlineConfirm>
          <button
            aria-label={"Options for " + p.name}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              show(rect.left, rect.bottom);
            }}
          >
            ⋯
          </button>
        </span>
      </div>
    );
  }
  const children = Map.groupBy(shelf.folders, (f) => f.parent);
  const atFolder = Map.groupBy(projects, (p) => shelf.location(p.id));
  function branch(parent: string | null, depth = 0): ReactNode {
    return (
      <>
        {(children.get(parent) ?? []).map((f) => {
          const expanded = view.expanded.includes(f.id);
          return (
            <div key={f.id}>
              <div style={{ paddingLeft: Math.min(depth, 5) * 12 }}>
                {shelf.folderRow(
                  f,
                  () =>
                    remember({
                      ...view,
                      scroll: scroll.current,
                      expanded: expanded
                        ? view.expanded.filter((id) => id !== f.id)
                        : [...view.expanded, f.id],
                    }),
                  expanded,
                )}
              </div>
              {expanded ? branch(f.id, depth + 1) : null}
            </div>
          );
        })}
        {(atFolder.get(parent) ?? []).map((p) => row(p, depth))}
      </>
    );
  }
  const results = shelf.search
    ? projects.filter((p) => shelf.matches(p.name))
    : filter === "Favorites"
      ? projects.filter((p) => p.favorite)
      : filter === "Recent"
        ? [...projects]
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, 10)
        : null;
  return (
    <aside
      id="shelf-panel"
      data-testid="shelf-panel"
      className={
        "shapes-panel hierarchy-panel shelf-panel" + (open ? "" : " collapsed")
      }
      hidden={!open}
      aria-label="My shelf"
      data-plain-keys="local"
    >
      <div className="hierarchy-header" {...shelf.target(null)}>
        <strong>My shelf</strong>
        {user ? (
          <button
            type="button"
            className="hierarchy-icon-button"
            title="New folder"
            aria-label="New folder"
            onClick={() => {
              setFilter(null);
              shelf.create(null);
            }}
          >
            ＋
          </button>
        ) : null}
      </div>
      {!user ? (
        <p>Sign in to see saved circuits.</p>
      ) : (
        <>
          <div className="hierarchy-header">{shelf.searchBox}</div>
          {shelf.controls}
          {error ? <p role="alert">{error}</p> : null}
          <div
            className="shelf-scroll"
            ref={tree}
            onScroll={(e) => {
              cancelPreview();
              if (browsingTree)
                remember({ ...view, scroll: e.currentTarget.scrollTop });
            }}
          >
            {!shelf.search ? (
              <div className="shelf-filters">
                {(["Favorites", "Recent"] as const).map((label) => (
                  <button
                    key={label}
                    aria-pressed={filter === label}
                    onClick={() => setFilter(filter === label ? null : label)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : null}
            {results ? (
              results.length ? (
                results.map((p) => row(p))
              ) : (
                <p>No matching circuits</p>
              )
            ) : (
              branch(null)
            )}
            {!projects.length && !results ? (
              <p>Save a circuit to see it here.</p>
            ) : null}
          </div>
          <a
            className="shelf-full"
            href="/?view=shelf"
            target="_blank"
            rel="noreferrer"
          >
            Open My shelf ↗
          </a>
          {menu ? (
            <ContextMenu
              position={menu}
              takeFocus
              label="Project"
              testId="shelf-menu"
              onClose={() => setMenu(null)}
            >
              <button
                className="context-menu-item"
                role="menuitem"
                disabled={busy}
                onClick={() => {
                  setEditing({ ...menu.project });
                  setMenu(null);
                }}
              >
                Rename
              </button>
              <button
                className="context-menu-item"
                role="menuitem"
                onClick={() => {
                  shelf.chooseMove(projectItem(menu.project));
                  setMenu(null);
                }}
              >
                Move to…
              </button>
              <button
                className="context-menu-item"
                role="menuitem"
                disabled={busy}
                onClick={() => {
                  setMenu(null);
                  void run(async () => {
                    await setShelfFavorite(
                      menu.project.id,
                      !menu.project.favorite,
                    );
                    await reload();
                  });
                }}
              >
                {menu.project.favorite ? "Remove favorite" : "Favorite"}
              </button>
            </ContextMenu>
          ) : null}
          {preview && open
            ? createPortal(
                <img
                  className="shelf-hover-preview"
                  style={{ top: preview.top, left: preview.left }}
                  alt=""
                  src={preview.src}
                  onError={() => setPreview(null)}
                />,
                document.body,
              )
            : null}
        </>
      )}
    </aside>
  );
}
