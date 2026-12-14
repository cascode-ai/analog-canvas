import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
} from "react";
import { ContextMenu } from "./context-menu";
import { ToolIcon } from "../features/editor-shell/tool-icon";

type Parent = string | null;
type Folder = { id: string; parent: Parent; name: string };
type Layout = { folders: Folder[]; locations: Record<string, string> };
type Item = { id: string; name: string; kind: "project" | "move" };
type Action =
  | { kind: "create"; parent: Parent; name: string }
  | { kind: "rename"; id: string; name: string }
  | { kind: "delete"; id: string }
  | { kind: Item["kind"]; id: string; parent: Parent };
export function projectItem({ id, name }: Pick<Item, "id" | "name">): Item {
  return { kind: "project", id, name };
}
const dragType = "application/x-canvas-shelf";
async function requestLayout(action?: Action): Promise<Layout> {
  const response = await fetch("/api/projects/shelf/layout", {
    credentials: "same-origin",
    ...(action
      ? {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(action),
        }
      : {}),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(data?.folders) || !data.locations)
    throw new Error(data?.error ?? "Folders unavailable. Try again.");
  return data;
}

export function useShelfFolders(enabled: boolean) {
  const [layout, setLayout] = useState<Layout>({ folders: [], locations: {} });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [menu, setMenu] = useState<{
    folder: Folder;
    x: number;
    y: number;
  } | null>(null);
  const [edit, setEdit] = useState<Extract<
    Action,
    { kind: "create" | "rename" }
  > | null>(null);
  const [moving, setMoving] = useState<Item | null>(null);
  const [query, setQuery] = useState("");
  const [current, setCurrent] = useState<Parent>(null);
  const drag = useRef<Item | null>(null);
  const pending = useRef(false);
  const generation = useRef(0);
  const updateLayout = useCallback(async (action?: Action) => {
    if (pending.current) return;
    const token = ++generation.current;
    if (action) {
      pending.current = true;
      setBusy(true);
    }
    try {
      const next = await requestLayout(action);
      if (token !== generation.current) return;
      setLayout(next);
      setError("");
      if (action) {
        setEdit(null);
        setMoving(null);
      }
    } catch (e) {
      if (token === generation.current)
        setError(e instanceof Error ? e.message : "Could not load folders.");
    } finally {
      if (action) {
        pending.current = false;
        setBusy(false);
      }
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => void updateLayout();
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, updateLayout]);

  const folders = layout.folders;
  const byId = new Map(folders.map((f) => [f.id, f]));
  const path = (id: Parent) => {
    const result: Folder[] = [];
    while (id && result.length < folders.length) {
      const folder = byId.get(id);
      if (!folder) break;
      result.unshift(folder);
      id = folder.parent;
    }
    return result;
  };
  const pathLabel = (id: Parent) =>
    path(id)
      .map((f) => f.name)
      .join(" / ") || "My shelf";
  const location = (id: string) =>
    byId.get(layout.locations[id] ?? "")?.id ?? null;
  const active = current && byId.has(current) ? current : null;
  const search = query.trim().toLowerCase();
  const matches = (name: string) => name.toLowerCase().includes(search);
  const move = (item: Item, parent: Parent) =>
    void updateLayout({ kind: item.kind, id: item.id, parent });
  const draggable = (item: Item) => ({
    draggable: !busy,
    onDragStart: (event: DragEvent) => {
      drag.current = item;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(dragType, item.id);
    },
    onDragEnd: () => {
      drag.current = null;
    },
  });
  const target = (parent: Parent) => ({
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!drag.current) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      event.currentTarget.dataset.drop = "true";
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      delete event.currentTarget.dataset.drop;
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      delete event.currentTarget.dataset.drop;
      if (!drag.current) return;
      event.preventDefault();
      event.stopPropagation();
      move(drag.current, parent);
      drag.current = null;
    },
  });
  const create = (parent: Parent) => {
    setMoving(null);
    setQuery("");
    setEdit({ kind: "create", parent, name: "" });
  };
  const chooseMove = (item: Item) => {
    setEdit(null);
    setMoving(item);
  };
  const folderRow = (folder: Folder, click: () => void, expanded?: boolean) => {
    const { id, name } = folder;
    const show = (x: number, y: number) => setMenu({ folder, x, y });
    return (
      <div
        className="shelf-folder hierarchy-node"
        {...target(id)}
        {...draggable({ kind: "move", id, name })}
        onContextMenu={(event) => {
          event.preventDefault();
          show(event.clientX, event.clientY);
        }}
      >
        <button
          type="button"
          className="hierarchy-node-label"
          onClick={click}
          aria-expanded={expanded}
        >
          {expanded !== undefined ? (
            <span aria-hidden="true" className="hierarchy-expand">
              {expanded ? "▾" : "▸"}
            </span>
          ) : null}
          <ToolIcon name="shelf" />
          <span>{search && expanded === undefined ? pathLabel(id) : name}</span>
        </button>
        <button
          type="button"
          aria-label={"Options for " + name}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            show(rect.left, rect.bottom);
          }}
        >
          ⋯
        </button>
      </div>
    );
  };
  const searchBox = (
    <input
      className="hierarchy-filter"
      type="search"
      aria-label="Search circuits"
      placeholder="Search circuits"
      value={query}
      onChange={(e) => setQuery(e.target.value)}
    />
  );
  const controls = (
    <>
      {edit ? (
        <form
          className="shelf-edit"
          onSubmit={(e) => {
            e.preventDefault();
            void updateLayout(edit);
          }}
        >
          <input
            className="hierarchy-filter"
            placeholder="Folder name"
            aria-label="Folder name"
            maxLength={120}
            autoFocus
            value={edit.name}
            onChange={(e) => setEdit({ ...edit, name: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Escape") setEdit(null);
            }}
          />
          <button disabled={!edit.name.trim() || busy}>Save</button>
          <button type="button" onClick={() => setEdit(null)}>
            Cancel
          </button>
        </form>
      ) : null}
      {moving ? (
        <div className="shelf-edit">
          <select
            autoFocus
            aria-label={"Move " + moving.name + " to"}
            value="choose"
            disabled={busy}
            onChange={(e) => move(moving, e.target.value || null)}
          >
            <option disabled value="choose">
              Move {moving.name} to…
            </option>
            <option value="">My shelf</option>
            {folders
              .filter(
                (f) =>
                  moving.kind === "project" ||
                  !path(f.id).some((a) => a.id === moving.id),
              )
              .map((f) => (
                <option key={f.id} value={f.id}>
                  {pathLabel(f.id)}
                </option>
              ))}
          </select>
          <button onClick={() => setMoving(null)}>Cancel</button>
        </div>
      ) : null}
      {menu ? (
        <ContextMenu
          position={menu}
          className="shelf-context-menu"
          label="Folder"
          testId="shelf-folder-menu"
          takeFocus
          onClose={() => setMenu(null)}
        >
          <button
            className="context-menu-item"
            role="menuitem"
            onClick={() => {
              create(menu.folder.id);
              setMenu(null);
            }}
          >
            New folder
          </button>
          <button
            className="context-menu-item"
            role="menuitem"
            onClick={() => {
              setMoving(null);
              setEdit({
                kind: "rename",
                id: menu.folder.id,
                name: menu.folder.name,
              });
              setMenu(null);
            }}
          >
            Rename
          </button>
          <button
            className="context-menu-item"
            role="menuitem"
            onClick={() => {
              chooseMove({ ...menu.folder, kind: "move" });
              setMenu(null);
            }}
          >
            Move to…
          </button>
          <button
            className="context-menu-item"
            role="menuitem"
            onClick={() => {
              void updateLayout({ kind: "delete", id: menu.folder.id });
              setMenu(null);
            }}
          >
            Delete empty folder
          </button>
        </ContextMenu>
      ) : null}
      {error ? (
        <div role="alert" className="shelf-edit">
          {error}
          <button onClick={() => void updateLayout()}>Retry</button>
        </div>
      ) : null}
    </>
  );
  const gallery = () => (
    <div className="shelf-navigation">
      <div className="shelf-breadcrumbs">
        <button
          {...target(null)}
          onClick={() => {
            setCurrent(null);
            setQuery("");
          }}
        >
          My shelf
        </button>
        {path(active).map((f) => (
          <button
            key={f.id}
            {...target(f.id)}
            onClick={() => {
              setCurrent(f.id);
              setQuery("");
            }}
          >
            / {f.name}
          </button>
        ))}
        {searchBox}
        <button onClick={() => create(active)}>＋ New folder</button>
      </div>
      {controls}
      <div className="shelf-folders">
        {folders
          .filter((f) => (search ? matches(f.name) : f.parent === active))
          .map((f) => (
            <div key={f.id}>
              {folderRow(f, () => {
                setCurrent(f.id);
                setQuery("");
              })}
            </div>
          ))}
      </div>
    </div>
  );
  return {
    folders,
    pathLabel,
    location,
    search,
    matches,
    draggable,
    target,
    folderRow,
    searchBox,
    controls,
    create,
    chooseMove,
    gallery,
    active,
  };
}
