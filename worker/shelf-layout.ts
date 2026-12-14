import { isRecord, shortId, type SqlStorage } from "./gallery-store";

interface Folder {
  id: string;
  name: string;
  parent: string | null;
}
interface Layout {
  folders: Folder[];
  locations: Record<string, string>;
}

export function installShelf(sql: SqlStorage) {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS shelf_layouts (user_id TEXT PRIMARY KEY, layout TEXT NOT NULL) WITHOUT ROWID",
  );
}

function error(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}

/** Apply one action to the current owner's layout synchronously. No Project writes. */
export function shelfLayout(sql: SqlStorage, body: Record<string, unknown>) {
  const user = String(body.userId);
  const row = sql
    .exec<{ layout: string }>(
      "SELECT layout FROM shelf_layouts WHERE user_id=?",
      user,
    )
    .toArray()[0];
  const layout: Layout = row
    ? JSON.parse(row.layout)
    : { folders: [], locations: {} };
  const { folders, locations } = layout;
  const projects = new Set(
    sql
      .exec<{ id: string }>(
        "SELECT id FROM cloud_projects WHERE user_id=?",
        user,
      )
      .toArray()
      .map((p) => p.id),
  );
  for (const id of Object.keys(locations))
    if (!projects.has(id)) delete locations[id];
  if (body.read) return Response.json(layout);
  const action = body.action;
  if (!isRecord(action)) return error("Invalid Shelf action");
  const { kind, id } = action;
  const folder = folders.find((f) => f.id === id);
  const missing = () => error("Item no longer available", 404);
  if (kind === "delete") {
    if (!folder) return missing();
    if (
      folders.some((f) => f.parent === id) ||
      Object.values(locations).includes(folder.id)
    )
      return error("Move folder contents first", 409);
    folders.splice(folders.indexOf(folder), 1);
  } else {
    const parent = kind === "rename" ? folder?.parent : action.parent;
    if (
      parent !== null &&
      (typeof parent !== "string" || !folders.some((f) => f.id === parent))
    )
      return missing();
    if (kind === "project") {
      if (typeof id !== "string" || !projects.has(id)) return missing();
      if (parent === null) delete locations[id];
      else locations[id] = parent;
    } else {
      if (kind !== "create" && kind !== "rename" && kind !== "move")
        return error("Invalid Shelf action");
      if (kind !== "create" && !folder) return missing();
      const name =
        kind === "move"
          ? folder?.name
          : typeof action.name === "string"
            ? action.name.trim()
            : "";
      if (!name || name.length > 120 || /[\r\n/]/u.test(name))
        return error("Use 1–120 characters without slashes or line breaks");
      if (
        folders.some(
          (f) =>
            f.parent === parent &&
            f.name === name &&
            (kind === "create" || f !== folder),
        )
      )
        return error("Folder name already in use", 409);
      if (kind === "create") {
        if (folders.length >= 1000) return error("Shelf is full", 409);
        folders.push({ id: shortId(), parent, name });
      } else if (folder) {
        const parents = new Map(folders.map((f) => [f.id, f.parent]));
        for (
          let cursor = parent;
          cursor !== null;
          cursor = parents.get(cursor) ?? null
        ) {
          if (cursor === id)
            return error("Cannot move a folder into itself", 409);
        }
        Object.assign(folder, { parent, name });
      }
    }
  }
  sql.exec(
    "INSERT INTO shelf_layouts VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET layout=excluded.layout",
    user,
    JSON.stringify(layout),
  );
  return Response.json(layout);
}
