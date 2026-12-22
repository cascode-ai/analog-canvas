// Selection boards (docs/specs/selection-boards.md): an ordered list of Gallery
// entries, kept in the Gallery's own store so one query reads each entry's name,
// author and preview revision beside the board's own facts. A board may also hold
// circuits of a reference dataset, which live in that dataset's store: the board
// keeps their ids, and worker/boards.ts reads their facts from their own store. Every change is kept
// as an event: who, when, what. There is one board (mainBoardId); who may read
// or change it is decided by worker/boards.ts, never here.

import { parseProject } from "@icm/project-protocol";
import { getRazaviCatalogEntry } from "@icm/symbols";
import {
  GALLERY_CONCEPTS,
  GALLERY_GROUPS,
} from "../apps/editor/src/gallery-concepts";
import { gallerySourceOfEntryId } from "./gallery-sources";
import { classificationOf, type SqlStorage } from "./gallery-store";
import { CLASSIFICATION_COLUMNS } from "./gallery-store-classification";
import { previewAccess } from "./gallery-store-entries";

/**
 * The circuit types a board sorts its entries by: the Gallery taxonomy's groups
 * of circuit function. Design Attributes describe how a circuit is drawn, not
 * what it is, so they name no type.
 */
const BOARD_TYPES: readonly string[] = GALLERY_GROUPS.filter((group) =>
  GALLERY_CONCEPTS.some(
    (concept) => concept.group === group && concept.kind === "function",
  ),
);
/** A part that is a block of other parts rather than a device: an op-amp, a gate, a signal-flow block. */
const BLOCK_CATEGORIES = new Set(["analog-block", "logic", "signal-flow"]);

const BOARD_TITLE_MAX = 120;
const BOARD_NOTE_MAX = 500;
const BOARD_SLOTS_MAX = 500;
/** How many of a board's latest events a read returns. */
const BOARD_EVENTS_READ = 300;

/** The one board's id when no board is kept yet; its first change makes it. */
export const MAIN_BOARD_ID = "SelectionBoard0000000000";
const MAIN_BOARD_TITLE = "Selection board";
const MAIN_BOARD_SLOTS = 50;

/** The region that writes a board it makes, as a regional create chooses it. */
export function boardCreationRegion(id: string): "cn" | "overseas" {
  return id.charCodeAt(0) % 2 === 0 ? "cn" : "overseas";
}

/** The one board: the oldest board kept, so an earlier board stays the board, else MAIN_BOARD_ID. */
export function mainBoardId(sql: SqlStorage): string {
  return (
    sql
      .exec<{ id: string }>(
        "SELECT id FROM boards ORDER BY created_at, id LIMIT 1",
      )
      .toArray()[0]?.id ?? MAIN_BOARD_ID
  );
}

function boardExists(sql: SqlStorage, id: string): boolean {
  return sql.exec("SELECT 1 FROM boards WHERE id = ?", id).toArray().length > 0;
}

export function installBoards(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS boards (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      slots INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      locked_at TEXT,
      revision INTEGER NOT NULL DEFAULT 0
    )`);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS board_items (
      id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      entry_id TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      added_by TEXT NOT NULL,
      added_by_name TEXT NOT NULL,
      added_at TEXT NOT NULL,
      UNIQUE (board_id, entry_id)
    )`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_board_items_board ON board_items(board_id, position)",
  );
  sql.exec(`
    CREATE TABLE IF NOT EXISTS board_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      board_id TEXT NOT NULL,
      at TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      action TEXT NOT NULL,
      item_id TEXT,
      entry_id TEXT,
      previous_entry_id TEXT,
      detail TEXT NOT NULL DEFAULT ''
    )`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_board_events_board ON board_events(board_id, seq)",
  );
  if (
    !sql
      .exec<{ name: string }>("PRAGMA table_info(board_events)")
      .toArray()
      .some((c) => c.name === "source_seq")
  )
    sql.exec("ALTER TABLE board_events ADD COLUMN source_seq INTEGER");
  sql.exec(`
    CREATE INDEX IF NOT EXISTS idx_board_events_review
    ON board_events(board_id, item_id, COALESCE(source_seq, seq))
    WHERE action IN ('review', 'replace')`);
  const itemColumns = sql
    .exec<{ name: string }>("PRAGMA table_info(board_items)")
    .toArray()
    .map((column) => column.name);
  if (!itemColumns.includes("type"))
    sql.exec("ALTER TABLE board_items ADD COLUMN type TEXT");
  // What a board shows of each drawing, kept per preview revision so an edit recounts it.
  sql.exec(`
    CREATE TABLE IF NOT EXISTS board_entry_facts (
      entry_id TEXT PRIMARY KEY,
      revision TEXT NOT NULL,
      transistors INTEGER,
      cells INTEGER,
      blocks INTEGER
    )`);
}

interface EntryFacts {
  transistors: number | null;
  /** Single-level: one Cell drawn down to devices; multi-level: more Cells, or blocks of parts. */
  levels: "single" | "multi" | null;
}

/** An entry's transistor count and levels, from its drawing, counted once per revision. */
function entryFacts(
  sql: SqlStorage,
  entryId: string,
  revision: string,
): EntryFacts {
  let row = sql
    .exec<{
      revision: string;
      transistors: number | null;
      cells: number | null;
      blocks: number | null;
    }>(
      "SELECT revision, transistors, cells, blocks FROM board_entry_facts WHERE entry_id = ?",
      entryId,
    )
    .toArray()[0];
  if (!row || row.revision !== revision) {
    let counted: {
      transistors: number | null;
      cells: number | null;
      blocks: number | null;
    } = {
      transistors: null,
      cells: null,
      blocks: null,
    };
    try {
      const text = sql
        .exec<{ project_text: string }>(
          "SELECT project_text FROM gallery_entries WHERE id = ?",
          entryId,
        )
        .one().project_text;
      const project = parseProject(text);
      const top =
        project.documents.find(
          (document) => document.id === project.topDocumentId,
        ) ?? project.documents[0];
      const parts = (top?.instances ?? []).filter(
        (instance) => instance.placement !== null,
      );
      // A part outside the catalog is a User Component: a block of other parts.
      const categories = parts.map(
        (instance) =>
          getRazaviCatalogEntry(instance.symbolId)?.category ?? "analog-block",
      );
      counted = {
        transistors: categories.filter((category) => category === "transistor")
          .length,
        cells: project.documents.length,
        blocks: categories.filter((category) => BLOCK_CATEGORIES.has(category))
          .length,
      };
    } catch {
      // A drawing this build cannot read counts nothing; its card says so.
    }
    sql.exec(
      `INSERT INTO board_entry_facts (entry_id, revision, transistors, cells, blocks) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(entry_id) DO UPDATE SET revision = excluded.revision, transistors = excluded.transistors,
         cells = excluded.cells, blocks = excluded.blocks`,
      entryId,
      revision,
      counted.transistors,
      counted.cells,
      counted.blocks,
    );
    row = { revision, ...counted };
  }
  return {
    transistors: row.transistors,
    levels:
      row.cells === null || row.blocks === null
        ? null
        : row.cells > 1 || row.blocks > 0
          ? "multi"
          : "single",
  };
}

export interface BoardActor {
  id: string;
  name: string;
  admin: boolean;
}

export type BoardChange =
  | { kind: "add"; entryId: string; note?: string }
  | { kind: "replace"; itemId: string; entryId: string; note?: string }
  | { kind: "remove"; itemId: string }
  | { kind: "note"; itemId: string; note: string }
  | { kind: "review"; itemId: string; reviewed: boolean }
  | { kind: "type"; itemId: string; type: string | null }
  | { kind: "move"; itemId: string; to: number }
  | { kind: "rename"; title: string }
  | { kind: "slots"; slots: number }
  | { kind: "lock" }
  | { kind: "unlock" };

interface BoardRow {
  id: string;
  title: string;
  slots: number;
  created_by: string;
  created_by_name: string;
  created_at: string;
  locked_at: string | null;
  revision: number;
}

interface ItemRow {
  id: string;
  type: string | null;
  tags: string | null;
  position: number;
  entry_id: string;
  note: string;
  reviewed: number;
  added_by_name: string;
  added_at: string;
  name: string | null;
  author: string | null;
  status: string | null;
  component_count: number | null;
  preview_revision: string | null;
  ai_generated: number | null;
  classification: string | null;
  classification_json: string | null;
}

interface EventRow {
  seq: number;
  at: string;
  actor_name: string;
  action: string;
  item_id: string | null;
  entry_id: string | null;
  previous_entry_id: string | null;
  detail: string;
}

class BoardError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    /** The entry the change named, when it is the entry that failed. */
    readonly entryId?: string,
  ) {
    super(code);
  }
}

const now = () => new Date().toISOString();
const itemId = () => `item-${crypto.randomUUID()}`;

function boardRow(sql: SqlStorage, id: string): BoardRow {
  const row = sql
    .exec<BoardRow>("SELECT * FROM boards WHERE id = ?", id)
    .toArray()[0];
  if (!row) throw new BoardError("board-not-found", 404);
  return row;
}

/**
 * An entry a board may hold: one on the public wall, or a reference dataset's
 * circuit that worker/boards.ts found public in that dataset's store.
 */
function publicEntry(
  sql: SqlStorage,
  entryId: string,
  datasetPublic: ReadonlySet<string>,
): void {
  if (gallerySourceOfEntryId(entryId)) {
    if (!datasetPublic.has(entryId))
      throw new BoardError("entry-not-public", 404, entryId);
    return;
  }
  const row = sql
    .exec<{
      status: string;
    }>("SELECT status FROM gallery_entries WHERE id = ?", entryId)
    .toArray()[0];
  if (!row || row.status !== "public")
    throw new BoardError("entry-not-public", 404, entryId);
}

function itemRow(sql: SqlStorage, boardId: string, id: string) {
  const row = sql
    .exec<{
      id: string;
      entry_id: string;
      note: string;
      position: number;
    }>(
      "SELECT id, entry_id, note, position FROM board_items WHERE board_id = ? AND id = ?",
      boardId,
      id,
    )
    .toArray()[0];
  if (!row) throw new BoardError("item-not-found", 404);
  return row;
}

function onBoard(sql: SqlStorage, boardId: string, entryId: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM board_items WHERE board_id = ? AND entry_id = ?",
        boardId,
        entryId,
      )
      .toArray().length > 0
  );
}

function itemCount(sql: SqlStorage, boardId: string): number {
  return sql
    .exec<{
      count: number;
    }>("SELECT COUNT(*) AS count FROM board_items WHERE board_id = ?", boardId)
    .one().count;
}

/** Positions 0..n-1 in the current order, after an insert, a removal or a move. */
function renumber(sql: SqlStorage, boardId: string, order: string[]): void {
  order.forEach((id, position) =>
    sql.exec(
      "UPDATE board_items SET position = ? WHERE board_id = ? AND id = ?",
      position,
      boardId,
      id,
    ),
  );
}

function orderOf(sql: SqlStorage, boardId: string): string[] {
  return sql
    .exec<{
      id: string;
    }>(
      "SELECT id FROM board_items WHERE board_id = ? ORDER BY position, added_at, id",
      boardId,
    )
    .toArray()
    .map((row) => row.id);
}

function record(
  sql: SqlStorage,
  boardId: string,
  actor: BoardActor,
  action: string,
  fields: {
    itemId?: string | null;
    entryId?: string | null;
    previousEntryId?: string | null;
    detail?: string;
  } = {},
): void {
  sql.exec(
    `INSERT INTO board_events
       (board_id, at, actor_id, actor_name, action, item_id, entry_id,
        previous_entry_id, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    boardId,
    now(),
    actor.id,
    actor.name,
    action,
    fields.itemId ?? null,
    fields.entryId ?? null,
    fields.previousEntryId ?? null,
    fields.detail ?? "",
  );
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function addItem(
  sql: SqlStorage,
  board: BoardRow,
  actor: BoardActor,
  entryId: string,
  note: string,
  datasetPublic: ReadonlySet<string>,
): string {
  publicEntry(sql, entryId, datasetPublic);
  if (onBoard(sql, board.id, entryId))
    throw new BoardError("entry-already-on-board", 409, entryId);
  if (itemCount(sql, board.id) >= board.slots)
    throw new BoardError("board-full", 409);
  const id = itemId();
  sql.exec(
    `INSERT INTO board_items
       (id, board_id, position, entry_id, note, added_by, added_by_name, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    board.id,
    itemCount(sql, board.id),
    entryId,
    note,
    actor.id,
    actor.name,
    now(),
  );
  record(sql, board.id, actor, "add", { itemId: id, entryId, detail: note });
  return id;
}

function apply(
  sql: SqlStorage,
  board: BoardRow,
  actor: BoardActor,
  change: BoardChange,
  datasetPublic: ReadonlySet<string>,
): void {
  if (board.locked_at && change.kind !== "unlock")
    throw new BoardError("board-locked", 409);
  switch (change.kind) {
    case "add":
      addItem(
        sql,
        board,
        actor,
        text(change.entryId, 200),
        text(change.note, BOARD_NOTE_MAX),
        datasetPublic,
      );
      return;
    case "replace": {
      const item = itemRow(sql, board.id, change.itemId);
      const entryId = text(change.entryId, 200);
      if (entryId === item.entry_id) return;
      publicEntry(sql, entryId, datasetPublic);
      if (onBoard(sql, board.id, entryId))
        throw new BoardError("entry-already-on-board", 409, entryId);
      const note =
        change.note === undefined
          ? item.note
          : text(change.note, BOARD_NOTE_MAX);
      sql.exec(
        `UPDATE board_items
           SET entry_id = ?, note = ?, added_by = ?, added_by_name = ?, added_at = ?
         WHERE id = ?`,
        entryId,
        note,
        actor.id,
        actor.name,
        now(),
        item.id,
      );
      record(sql, board.id, actor, "replace", {
        itemId: item.id,
        entryId,
        previousEntryId: item.entry_id,
        detail: note,
      });
      return;
    }
    case "remove": {
      const item = itemRow(sql, board.id, change.itemId);
      sql.exec("DELETE FROM board_items WHERE id = ?", item.id);
      renumber(sql, board.id, orderOf(sql, board.id));
      record(sql, board.id, actor, "remove", {
        itemId: item.id,
        previousEntryId: item.entry_id,
      });
      return;
    }
    case "type": {
      const item = itemRow(sql, board.id, change.itemId);
      const type =
        change.type === null || change.type === "" ? null : String(change.type);
      if (type !== null && !BOARD_TYPES.includes(type))
        throw new BoardError("bad-type", 400);
      sql.exec("UPDATE board_items SET type = ? WHERE id = ?", type, item.id);
      record(sql, board.id, actor, "type", {
        itemId: item.id,
        entryId: item.entry_id,
        detail: type ?? "",
      });
      return;
    }
    case "review": {
      if (
        typeof change.itemId !== "string" ||
        typeof change.reviewed !== "boolean"
      )
        throw new BoardError("bad-changes", 400);
      const item = itemRow(sql, board.id, change.itemId);
      record(sql, board.id, actor, "review", {
        itemId: item.id,
        entryId: item.entry_id,
        detail: String(change.reviewed),
      });
      return;
    }
    case "note": {
      const item = itemRow(sql, board.id, change.itemId);
      const note = text(change.note, BOARD_NOTE_MAX);
      if (note === item.note) return;
      sql.exec("UPDATE board_items SET note = ? WHERE id = ?", note, item.id);
      record(sql, board.id, actor, "note", {
        itemId: item.id,
        entryId: item.entry_id,
        detail: note,
      });
      return;
    }
    case "move": {
      const item = itemRow(sql, board.id, change.itemId);
      if (!Number.isFinite(change.to))
        throw new BoardError("bad-position", 400);
      const order = orderOf(sql, board.id).filter((id) => id !== item.id);
      const to = Math.max(0, Math.min(order.length, Math.trunc(change.to)));
      order.splice(to, 0, item.id);
      renumber(sql, board.id, order);
      record(sql, board.id, actor, "move", {
        itemId: item.id,
        entryId: item.entry_id,
        detail: `${item.position + 1}→${to + 1}`,
      });
      return;
    }
    case "rename": {
      const title = text(change.title, BOARD_TITLE_MAX);
      if (!title) throw new BoardError("missing-title", 400);
      sql.exec("UPDATE boards SET title = ? WHERE id = ?", title, board.id);
      record(sql, board.id, actor, "rename", { detail: title });
      return;
    }
    case "slots": {
      const slots = Math.trunc(change.slots);
      if (!(slots >= 1 && slots <= BOARD_SLOTS_MAX))
        throw new BoardError("bad-slots", 400);
      if (slots < itemCount(sql, board.id))
        throw new BoardError("slots-below-items", 409);
      sql.exec("UPDATE boards SET slots = ? WHERE id = ?", slots, board.id);
      record(sql, board.id, actor, "slots", { detail: String(slots) });
      return;
    }
    case "lock":
      sql.exec("UPDATE boards SET locked_at = ? WHERE id = ?", now(), board.id);
      record(sql, board.id, actor, "lock");
      return;
    case "unlock":
      if (!board.locked_at) return;
      sql.exec("UPDATE boards SET locked_at = NULL WHERE id = ?", board.id);
      record(sql, board.id, actor, "unlock");
      return;
    default:
      throw new BoardError("bad-change", 400);
  }
}

function failure(error: unknown): Response {
  if (error instanceof BoardError)
    return Response.json(
      {
        error: error.code,
        ...(error.entryId ? { entryId: error.entryId } : {}),
      },
      { status: error.status },
    );
  throw error;
}

/** What a board shows of one public entry of this store. */
function entrySummary(
  sql: SqlStorage,
  entryId: string,
  row: Pick<
    ItemRow,
    | "name"
    | "author"
    | "component_count"
    | "preview_revision"
    | "ai_generated"
    | "tags"
    | "classification"
    | "classification_json"
  >,
) {
  const revision = row.preview_revision || "legacy";
  return {
    name: row.name,
    author: row.author,
    components: row.component_count,
    previewRevision: revision,
    ai: row.ai_generated === 1,
    // The default type: the effective classification's group (#2756).
    tagType: classificationOf(row).group,
    ...entryFacts(sql, entryId, revision),
  };
}

/**
 * What a board shows of each named entry that is public in this store, by id: a
 * reference dataset's store answers this for the circuits a board holds of it.
 */
export function boardEntries(sql: SqlStorage, ids: unknown): Response {
  const wanted = Array.isArray(ids)
    ? [...new Set(ids.map((id) => text(id, 200)).filter(Boolean))].slice(
        0,
        BOARD_SLOTS_MAX + BOARD_EVENTS_READ * 2,
      )
    : [];
  const entries: Record<string, ReturnType<typeof entrySummary>> = {};
  for (const id of wanted) {
    const row = sql
      .exec<ItemRow>(
        `SELECT e.name, e.author, e.status, e.component_count, e.preview_revision,
           e.ai_generated, e.tags, ${CLASSIFICATION_COLUMNS}
         FROM gallery_entries e WHERE e.id = ?`,
        id,
      )
      .toArray()[0];
    if (row?.status === "public") entries[id] = entrySummary(sql, id, row);
  }
  return Response.json({ entries });
}

/** A board as its page shows it: its facts, its items in order, its latest events. */
export function boardRead(sql: SqlStorage, id: string): Response {
  if (id === MAIN_BOARD_ID && !boardExists(sql, id))
    return Response.json({
      board: {
        id,
        title: MAIN_BOARD_TITLE,
        slots: MAIN_BOARD_SLOTS,
        createdBy: null,
        createdById: null,
        createdAt: null,
        lockedAt: null,
        revision: 0,
      },
      items: [],
      events: [],
      entryNames: {},
      types: BOARD_TYPES,
    });
  try {
    const board = boardRow(sql, id);
    // Review and replacement events use the same order on the writer and replicas.
    const items = sql
      .exec<ItemRow>(
        `SELECT i.id, i.position, i.entry_id, i.note, i.added_by_name, i.added_at, i.type,
                e.name, e.author, e.status, e.component_count,
                e.preview_revision, e.ai_generated, e.tags, ${CLASSIFICATION_COLUMNS},
                COALESCE((
                  SELECT ev.action = 'review' AND ev.detail = 'true'
                  FROM board_events ev
                  WHERE ev.board_id = i.board_id AND ev.item_id = i.id
                    AND ev.action IN ('review', 'replace')
                  ORDER BY COALESCE(ev.source_seq, ev.seq) DESC LIMIT 1
                ), 0) AS reviewed
         FROM board_items i LEFT JOIN gallery_entries e ON e.id = i.entry_id
         WHERE i.board_id = ? ORDER BY i.position, i.added_at, i.id`,
        id,
      )
      .toArray()
      .map((row) => {
        const visible = row.status === "public";
        return {
          id: row.id,
          type: row.type,
          position: row.position,
          entryId: row.entry_id,
          note: row.note,
          reviewed: row.reviewed === 1,
          addedBy: row.added_by_name,
          addedAt: row.added_at,
          entry: visible ? entrySummary(sql, row.entry_id, row) : null,
        };
      });
    const events = sql
      .exec<EventRow>(
        `SELECT COALESCE(source_seq,seq) AS seq, at, actor_name, action, item_id, entry_id, previous_entry_id, detail
         FROM board_events WHERE board_id = ? ORDER BY COALESCE(source_seq,seq) DESC LIMIT ?`,
        id,
        BOARD_EVENTS_READ,
      )
      .toArray()
      .map((row) => ({
        seq: row.seq,
        at: row.at,
        actor: row.actor_name,
        action: row.action,
        itemId: row.item_id,
        entryId: row.entry_id,
        previousEntryId: row.previous_entry_id,
        detail: row.detail,
      }));
    const names = new Map<string, string>();
    for (const { entry_id: entryId, name } of sql
      .exec<{ entry_id: string; name: string }>(
        `SELECT DISTINCT ev.entry_id, e.name FROM (
           SELECT entry_id FROM board_events WHERE board_id = ?
           UNION SELECT previous_entry_id FROM board_events WHERE board_id = ?
         ) ev JOIN gallery_entries e ON e.id = ev.entry_id WHERE e.status = 'public'`,
        id,
        id,
      )
      .toArray())
      names.set(entryId, name);
    return Response.json({
      board: {
        id: board.id,
        title: board.title,
        slots: board.slots,
        createdBy: board.created_by_name,
        createdById: board.created_by,
        createdAt: board.created_at,
        lockedAt: board.locked_at,
        revision: board.revision,
      },
      items,
      events,
      entryNames: Object.fromEntries(names),
      types: BOARD_TYPES,
    });
  } catch (error) {
    return failure(error);
  }
}

/** The reference datasets' circuits worker/boards.ts found public, for the changes it sends. */
function datasetPublicOf(body: Record<string, unknown>): ReadonlySet<string> {
  return new Set(
    Array.isArray(body.datasetPublic)
      ? body.datasetPublic.filter((id): id is string => typeof id === "string")
      : [],
  );
}

/** Make a board, with any entries it starts with, in one transaction. */
export function boardCreate(
  state: { storage: { sql: SqlStorage; transactionSync<T>(fn: () => T): T } },
  body: Record<string, unknown>,
): Response {
  const sql = state.storage.sql;
  const actor = body.actor as BoardActor;
  const id = text(body.id, 64);
  const title = text(body.title, BOARD_TITLE_MAX);
  const slots = Math.trunc(Number(body.slots));
  if (!id || !title)
    return Response.json({ error: "missing-title" }, { status: 400 });
  if (!(slots >= 1 && slots <= BOARD_SLOTS_MAX))
    return Response.json({ error: "bad-slots" }, { status: 400 });
  const entries = Array.isArray(body.entries)
    ? body.entries.map((entry) => text(entry, 200)).filter(Boolean)
    : [];
  const datasetPublic = datasetPublicOf(body);
  try {
    state.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO boards (id, title, slots, created_by, created_by_name, created_at, revision)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
        id,
        title,
        slots,
        actor.id,
        actor.name,
        now(),
      );
      record(sql, id, actor, "create", { detail: title });
      const board = boardRow(sql, id);
      for (const entryId of entries)
        addItem(sql, board, actor, entryId, "", datasetPublic);
    });
  } catch (error) {
    return failure(error);
  }
  return boardRead(sql, id);
}

/** Apply a list of changes in order, all or none, as one revision. */
export function boardChange(
  state: { storage: { sql: SqlStorage; transactionSync<T>(fn: () => T): T } },
  body: Record<string, unknown>,
): Response {
  const sql = state.storage.sql;
  const id = text(body.id, 64);
  const actor = body.actor as BoardActor;
  const changes = Array.isArray(body.changes)
    ? (body.changes as BoardChange[])
    : [];
  if (!changes.length)
    return Response.json({ error: "no-changes" }, { status: 400 });
  const datasetPublic = datasetPublicOf(body);
  try {
    state.storage.transactionSync(() => {
      // The one board's first change makes it.
      if (id === MAIN_BOARD_ID && !boardExists(sql, id)) {
        sql.exec(
          `INSERT INTO boards (id, title, slots, created_by, created_by_name, created_at, revision)
           VALUES (?, ?, ?, ?, ?, ?, 0)`,
          id,
          MAIN_BOARD_TITLE,
          MAIN_BOARD_SLOTS,
          actor.id,
          actor.name,
          now(),
        );
        record(sql, id, actor, "create", { detail: MAIN_BOARD_TITLE });
      }
      for (const change of changes)
        apply(sql, boardRow(sql, id), actor, change, datasetPublic);
      sql.exec("UPDATE boards SET revision = revision + 1 WHERE id = ?", id);
    });
  } catch (error) {
    return failure(error);
  }
  return boardRead(sql, id);
}

/** An entry's preview, only while it is on the board and public. */
export function boardPreview(
  sql: SqlStorage,
  boardId: string,
  entryId: string,
  access = false,
): Response {
  if (!onBoard(sql, boardId, entryId))
    return Response.json({ error: "not-found" }, { status: 404 });
  // A reference dataset's circuit is drawn from its own store (worker/boards.ts).
  if (gallerySourceOfEntryId(entryId)) return Response.json({ dataset: true });
  return entryPreview(sql, entryId, access);
}

/**
 * An entry's drawing and stored preview, for a board that holds it; with
 * `access` only what decides whether a kept image still answers.
 */
export function entryPreview(
  sql: SqlStorage,
  entryId: string,
  access = false,
): Response {
  if (access) return previewAccess(sql, entryId);
  const row = sql
    .exec<{
      status: string;
      preview_revision: string | null;
      svg_text: string;
      project_text: string;
    }>(
      "SELECT status, preview_revision, svg_text, project_text FROM gallery_entries WHERE id = ?",
      entryId,
    )
    .toArray()[0];
  if (!row) return Response.json({ error: "not-found" }, { status: 404 });
  // The board draws each entry plain (worker/boards.ts), so it takes the drawing, not the stored preview.
  return Response.json({
    status: row.status,
    previewRevision: row.preview_revision || "legacy",
    svgText: row.svg_text,
    projectText: row.project_text,
  });
}

/** A deleted account's name leaves every board it touched. */
export function forgetBoardAccount(sql: SqlStorage, userId: string): void {
  const gone = "(deleted account)";
  sql.exec(
    "UPDATE board_items SET added_by = '', added_by_name = ? WHERE added_by = ?",
    gone,
    userId,
  );
  sql.exec(
    "UPDATE board_events SET actor_id = '', actor_name = ? WHERE actor_id = ?",
    gone,
    userId,
  );
  sql.exec(
    "UPDATE boards SET created_by = '', created_by_name = ? WHERE created_by = ?",
    gone,
    userId,
  );
}
