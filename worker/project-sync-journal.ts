import { Buffer } from "node:buffer";
import { sha256Hex } from "@icm/derived";
import {
  installRetiredAccounts,
  retireAccount,
  retiredAccount,
} from "./retired-accounts";
import { gzipSync, gunzipSync } from "node:zlib";
import type { SqlStorage } from "./gallery-store";
import { isRecord } from "./gallery-store";
import { MAX_SYNC_BYTES, type ProjectChange } from "./project-sync-protocol";

export interface ProjectEvent {
  version: 1;
  origin: "cn" | "overseas";
  epoch: string;
  sequence: number;
  eventId: string;
  payload: string;
  payloadHash: string;
  erasedOwner?: string;
}
export interface ProjectSyncStatus {
  origin: "cn" | "overseas";
  epoch: string;
  sequence: number;
  acknowledged: number;
  compactedThrough: number;
  journalBytes: number;
  journalLimitBytes: number;
  journalReader: number;
  fenced: boolean;
  pending: number;
  oldestPendingAt: string | null;
  delivery: { status: string; at: string; retries: number } | null;
  received: {
    origin: string;
    epoch: string;
    sequence: number;
    hash: string;
  } | null;
}
export class ProjectSyncCapacityError extends Error {
  constructor(
    message: string,
    readonly mayFitAfterCompaction = false,
  ) {
    super(message);
  }
}
export class ProjectSyncFenceError extends Error {}

const CHUNK_CHARS = 128 * 1024;
const CHUNK_BYTES = CHUNK_CHARS * 3;
const COMPACTION_BATCH = 8;

type CheckpointPosition = {
  epoch: string;
  sequence: number;
  hash: string | null;
};

function checkpointPosition(value: unknown): value is CheckpointPosition {
  return (
    isRecord(value) &&
    typeof value.epoch === "string" &&
    typeof value.sequence === "number" &&
    Number.isSafeInteger(value.sequence) &&
    value.sequence >= 0 &&
    (value.sequence === 0
      ? value.hash === null
      : typeof value.hash === "string" && /^[0-9a-f]{64}$/.test(value.hash))
  );
}

// The operator verifies archive readability and independent snapshot coverage.
// Positions and both acknowledgement bounds are checked again in storage.
function currentRestore(value: unknown): boolean {
  const now = Date.now();
  return (
    isRecord(value) &&
    value.journalReader === 1 &&
    typeof value.archiveSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(value.archiveSha256) &&
    [value.restoreReader, value.rollbackReader].every(
      (commit) => typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit),
    ) &&
    typeof value.capturedAt === "number" &&
    Number.isSafeInteger(value.capturedAt) &&
    typeof value.restoredAt === "number" &&
    Number.isSafeInteger(value.restoredAt) &&
    now - value.capturedAt <= 26 * 3600000 &&
    value.capturedAt <= value.restoredAt &&
    value.restoredAt <= now
  );
}

export async function projectPayloadHash(payload: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(payload),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Both regions' room for events until a checkpoint lets them be compacted. */
const MAX_JOURNAL_BYTES = 1024 * 1024 * 1024;

export class ProjectSyncJournal {
  private fenced: boolean;
  get restoreFenced(): boolean {
    return this.fenced;
  }
  private reconciledAt = 0;
  private reconciliationAttempt = 0;
  private peerAcknowledgements = { outbound: 0, inbound: 0 };
  constructor(
    private readonly sql: SqlStorage,
    private readonly origin: "cn" | "overseas",
    private readonly maxBytes = MAX_JOURNAL_BYTES,
    private readonly compress = false,
  ) {
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 ||
      maxBytes > MAX_JOURNAL_BYTES
    )
      throw new Error("Invalid replication journal capacity");
    installRetiredAccounts(sql);
    sql.exec(`CREATE TABLE IF NOT EXISTS project_sync_erased (
      head TEXT PRIMARY KEY, owner_id TEXT NOT NULL, hash TEXT NOT NULL
    ) WITHOUT ROWID`);
    sql.exec(`CREATE TABLE IF NOT EXISTS project_sync_retired_ids (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL
    ) WITHOUT ROWID`);
    sql.exec(`CREATE TABLE IF NOT EXISTS project_sync_meta (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), epoch TEXT NOT NULL,
      origin TEXT NOT NULL, sequence INTEGER NOT NULL, acknowledged INTEGER NOT NULL
    )`);
    this.fenced =
      sql.exec("SELECT epoch FROM project_sync_meta").toArray().length > 0;
    sql.exec(
      "INSERT OR IGNORE INTO project_sync_meta VALUES (1, ?, ?, 0, 0)",
      crypto.randomUUID(),
      origin,
    );
    if (
      sql.exec<{ origin: string }>("SELECT origin FROM project_sync_meta").one()
        .origin !== origin
    )
      throw new Error("A state directory cannot change region");
    sql.exec(`CREATE TABLE IF NOT EXISTS project_sync_outbox (
      sequence INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
    )`);
    sql.exec(
      "CREATE TABLE IF NOT EXISTS project_sync_payloads (head TEXT NOT NULL, chunk INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(head,chunk)) WITHOUT ROWID",
    );
    sql.exec(`CREATE TABLE IF NOT EXISTS project_sync_size (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), bytes INTEGER NOT NULL
    )`);
    sql.exec(`INSERT OR IGNORE INTO project_sync_size
      SELECT 1, (SELECT COALESCE(SUM(length(CAST(payload AS BLOB))),0) FROM project_sync_payloads)
      WHERE NOT EXISTS (SELECT 1 FROM project_sync_size)`);
    for (const [event, delta] of [
      ["INSERT", "length(CAST(NEW.payload AS BLOB))"],
      [
        "UPDATE",
        "length(CAST(NEW.payload AS BLOB)) - length(CAST(OLD.payload AS BLOB))",
      ],
      ["DELETE", "-length(CAST(OLD.payload AS BLOB))"],
    ] as const)
      sql.exec(`CREATE TRIGGER IF NOT EXISTS project_sync_size_${event.toLowerCase()}
        AFTER ${event} ON project_sync_payloads BEGIN
          UPDATE project_sync_size SET bytes = bytes + (${delta}) WHERE singleton=1;
        END`);
    sql.exec(
      `CREATE TABLE IF NOT EXISTS project_sync_peer (singleton INTEGER PRIMARY KEY CHECK(singleton=1), origin TEXT NOT NULL, epoch TEXT NOT NULL, sequence INTEGER NOT NULL)`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS project_sync_receipts (sequence INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, hash TEXT NOT NULL)`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS project_sync_nodes (head TEXT PRIMARY KEY, project_id TEXT NOT NULL, owner_id TEXT NOT NULL, deleted INTEGER NOT NULL, active INTEGER NOT NULL)`,
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS project_sync_nodes_project ON project_sync_nodes(project_id,active)",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS project_sync_nodes_owner ON project_sync_nodes(owner_id)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS project_creation_intents (id TEXT PRIMARY KEY, intent TEXT NOT NULL) WITHOUT ROWID",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS project_quota_events (id TEXT PRIMARY KEY, sequence INTEGER NOT NULL) WITHOUT ROWID",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS project_sync_delivery (singleton INTEGER PRIMARY KEY CHECK(singleton=1), status TEXT NOT NULL, at TEXT NOT NULL, retries INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS project_sync_recovery_floor (singleton INTEGER PRIMARY KEY CHECK(singleton=1), sequence INTEGER NOT NULL, hash TEXT NOT NULL)",
    );
    sql.exec(`CREATE TABLE IF NOT EXISTS project_sync_compacted (
      sequence INTEGER PRIMARY KEY, head TEXT NOT NULL UNIQUE, hash TEXT NOT NULL
    )`);
  }

  private bytes(): number {
    return this.sql
      .exec<{ bytes: number }>("SELECT bytes FROM project_sync_size")
      .one().bytes;
  }
  private payload(head: string): string {
    const rows = this.sql
      .exec<{ payload: string | ArrayBuffer | Uint8Array }>(
        "SELECT payload FROM project_sync_payloads WHERE head=? ORDER BY chunk",
        head,
      )
      .toArray();
    const chunks: string[] = [];
    let decodedBytes = 0;
    for (const { payload } of rows) {
      const chunk =
        typeof payload === "string"
          ? payload
          : gunzipSync(payload, { maxOutputLength: CHUNK_BYTES }).toString(
              "utf8",
            );
      decodedBytes += Buffer.byteLength(chunk);
      if (decodedBytes > MAX_SYNC_BYTES)
        throw new ProjectSyncCapacityError("Replication event size exceeded");
      chunks.push(chunk);
    }
    return chunks.join("");
  }

  private storePayload(head: string, payload: string): void {
    if (Buffer.byteLength(payload) > MAX_SYNC_BYTES)
      throw new ProjectSyncCapacityError("Replication event size exceeded");
    const chunks: (string | Uint8Array)[] = [];
    let storedBytes = 0;
    for (let start = 0; start < payload.length;) {
      let end = Math.min(start + CHUNK_CHARS, payload.length);
      // Never split a UTF-16 surrogate pair before SQLite encodes each chunk.
      const last = payload.charCodeAt(end - 1);
      if (end < payload.length && last >= 0xd800 && last <= 0xdbff) end--;
      const chunk = payload.slice(start, end);
      const rawBytes = Buffer.byteLength(chunk);
      const gzip = this.compress ? gzipSync(chunk, { level: 1 }) : null;
      const stored = gzip && gzip.length < rawBytes ? gzip : chunk;
      chunks.push(stored);
      storedBytes += typeof stored === "string" ? rawBytes : stored.length;
      start = end;
    }
    if (this.bytes() + storedBytes > this.maxBytes)
      throw new ProjectSyncCapacityError(
        "Replication journal capacity exceeded",
        storedBytes <= this.maxBytes,
      );
    for (const [chunk, value] of chunks.entries())
      this.sql.exec(
        "INSERT INTO project_sync_payloads VALUES (?,?,?)",
        head,
        chunk,
        value,
      );
  }

  knownHead(id: string, owner: string, head: unknown): boolean {
    return (
      typeof head === "string" &&
      this.sql
        .exec(
          "SELECT head FROM project_sync_nodes WHERE head=? AND project_id=? AND owner_id=?",
          head,
          id,
          owner,
        )
        .toArray().length === 1
    );
  }

  localLineage(id: string): boolean {
    return !this.sql
      .exec(
        `SELECT 1 FROM project_sync_nodes n
       WHERE n.project_id=? AND NOT EXISTS (
         SELECT 1 FROM project_sync_outbox o WHERE o.event_id=n.head
       ) LIMIT 1`,
        id,
      )
      .toArray().length;
  }

  snapshot(id: string): string {
    const project =
      this.sql
        .exec<Record<string, unknown>>(
          "SELECT * FROM cloud_projects WHERE id = ?",
          id,
        )
        .toArray()[0] ?? null;
    const versions = this.sql
      .exec<Record<string, unknown>>(
        "SELECT * FROM cloud_project_versions WHERE project_id = ? ORDER BY revision DESC",
        id,
      )
      .toArray();
    // Thumbnails are a derived cache, regenerated by the receiving region.
    return JSON.stringify({
      creationIntent: this.creationIntent(id),
      project: project ? { ...project, preview_svg: "" } : null,
      versions: versions.map((version) => ({ ...version, preview_svg: "" })),
    });
  }

  creationIntent(id: string): string | undefined {
    return this.sql
      .exec<{ intent: string }>(
        "SELECT intent FROM project_creation_intents WHERE id=?",
        id,
      )
      .toArray()[0]?.intent;
  }

  rememberCreation(id: string, intent: string): void {
    this.sql.exec(
      "INSERT OR IGNORE INTO project_creation_intents VALUES (?,?)",
      id,
      intent,
    );
  }

  heads(id: string): ProjectChange[] {
    return this.sql
      .exec<{ head: string }>(
        "SELECT head FROM project_sync_nodes WHERE project_id=? AND active=1 ORDER BY head",
        id,
      )
      .toArray()
      .map((row) => JSON.parse(this.payload(row.head)) as ProjectChange);
  }

  conflicted(id: string): boolean {
    return (
      this.sql
        .exec(
          "SELECT head FROM project_sync_nodes WHERE project_id=? AND active=1 LIMIT 2",
          id,
        )
        .toArray().length > 1
    );
  }

  private retiredId(id: string): boolean {
    return (
      this.sql
        .exec("SELECT 1 FROM project_sync_retired_ids WHERE id=?", id)
        .toArray().length > 0
    );
  }

  deleted(id: string): boolean {
    return (
      this.retiredId(id) ||
      this.sql
        .exec(
          "SELECT head FROM project_sync_nodes WHERE project_id=? AND deleted=1 LIMIT 1",
          id,
        )
        .toArray().length > 0
    );
  }

  record(id: string, ownerUserId: string, snapshot: string): string {
    if (this.fenced)
      throw new ProjectSyncFenceError(
        "Peer reconciliation required after restart",
      );
    const head = `head-${crypto.randomUUID()}`;
    const state = JSON.parse(snapshot) as {
      project: unknown;
      versions: unknown[];
    };
    const payload = JSON.stringify({
      origin: this.origin,
      id,
      ownerUserId,
      head,
      parents: this.heads(id).map((node) => node.head),
      ...state,
    });
    this.storePayload(head, payload);
    this.sql.exec(
      "UPDATE project_sync_meta SET sequence = sequence + 1 WHERE singleton = 1",
    );
    const { sequence } = this.sql
      .exec<{ sequence: number }>("SELECT sequence FROM project_sync_meta")
      .one();
    this.sql.exec(
      "INSERT INTO project_sync_outbox VALUES (?, ?, ?)",
      sequence,
      head,
      new Date().toISOString(),
    );
    this.addNode(JSON.parse(payload) as ProjectChange);
    return head;
  }

  reserve(id: string, ownerUserId: string, reservation: string): number {
    if (this.fenced)
      throw new ProjectSyncFenceError("Quota authority needs reconciliation");
    const existing = this.sql
      .exec<{ sequence: number }>(
        "SELECT sequence FROM project_quota_events WHERE id=?",
        id,
      )
      .toArray()[0];
    if (existing) return existing.sequence;
    const head = `quota-${crypto.randomUUID()}`;
    const payload = JSON.stringify({
      origin: this.origin,
      kind: "quota",
      id,
      ownerUserId,
      reservation,
      head,
      parents: [],
      project: null,
      versions: [],
    });
    this.storePayload(head, payload);
    this.sql.exec(
      "UPDATE project_sync_meta SET sequence=sequence+1 WHERE singleton=1",
    );
    const { sequence } = this.sql
      .exec<{ sequence: number }>("SELECT sequence FROM project_sync_meta")
      .one();
    this.sql.exec(
      "INSERT INTO project_sync_outbox VALUES (?,?,?)",
      sequence,
      head,
      new Date().toISOString(),
    );
    this.sql.exec(
      "INSERT INTO project_quota_events VALUES (?,?)",
      id,
      sequence,
    );
    return sequence;
  }

  private addNode(change: ProjectChange): void {
    for (const parent of change.parents)
      this.sql.exec(
        "UPDATE project_sync_nodes SET active=0 WHERE head=?",
        parent,
      );
    this.sql.exec(
      "INSERT INTO project_sync_nodes VALUES (?, ?, ?, ?, 1)",
      change.head,
      change.id,
      change.ownerUserId,
      change.project === null ? 1 : 0,
    );
  }

  /** Remove live rows immediately and erase a bounded batch of outbound payloads. */
  retireOwner(owner: string): boolean {
    retireAccount(this.sql, owner);
    this.sql.exec(
      `INSERT OR IGNORE INTO project_sync_retired_ids
        SELECT id, ? FROM cloud_projects WHERE user_id=?
        UNION SELECT project_id, ? FROM project_sync_nodes WHERE owner_id=?
        UNION SELECT id, ? FROM project_quota_reservations WHERE owner_id=?`,
      owner,
      owner,
      owner,
      owner,
      owner,
      owner,
    );
    this.sql.exec(
      `DELETE FROM cloud_project_versions WHERE project_id IN
      (SELECT id FROM cloud_projects WHERE user_id=?)`,
      owner,
    );
    this.sql.exec("DELETE FROM shelf_layouts WHERE user_id=?", owner);
    this.sql.exec("DELETE FROM cloud_projects WHERE user_id=?", owner);
    for (const table of [
      "regional_project_heads",
      "project_creation_intents",
      "project_quota_reservations",
    ]) {
      this.sql.exec(
        `DELETE FROM ${table} WHERE id IN
        (SELECT id FROM project_sync_retired_ids WHERE owner_id=?)`,
        owner,
      );
    }
    // Received snapshots already have immutable receipts.
    this.sql.exec(
      `DELETE FROM project_sync_payloads WHERE head IN
      (SELECT head FROM project_sync_nodes WHERE owner_id=?)
      AND head NOT IN (SELECT event_id FROM project_sync_outbox)`,
      owner,
    );
    this.sql.exec(
      `DELETE FROM project_sync_nodes WHERE owner_id=?
      AND head NOT IN (SELECT event_id FROM project_sync_outbox)`,
      owner,
    );
    const batch = 8;
    const rows = this.sql
      .exec<{ head: string }>(
        `
      SELECT head FROM (
        SELECT n.head AS head FROM project_sync_nodes n
          JOIN project_sync_outbox o ON o.event_id=n.head WHERE n.owner_id=?
        UNION ALL
        SELECT o.event_id FROM project_sync_retired_ids r
          JOIN project_quota_events q ON q.id=r.id
          JOIN project_sync_outbox o ON o.sequence=q.sequence WHERE r.owner_id=?
      ) WHERE head NOT IN (SELECT head FROM project_sync_erased) LIMIT ?`,
        owner,
        owner,
        batch,
      )
      .toArray();
    for (const { head } of rows) {
      const hash = this.retainedHash(head) ?? sha256Hex(this.payload(head));
      this.sql.exec(
        "INSERT INTO project_sync_erased VALUES (?,?,?)",
        head,
        owner,
        hash,
      );
      this.sql.exec("DELETE FROM project_sync_payloads WHERE head=?", head);
      this.sql.exec("DELETE FROM project_sync_nodes WHERE head=?", head);
    }
    return rows.length < batch;
  }

  private accept(event: ProjectEvent): Response {
    this.sql.exec(
      "INSERT INTO project_sync_receipts VALUES (?,?,?)",
      event.sequence,
      event.eventId,
      event.payloadHash,
    );
    this.sql.exec(
      "INSERT OR REPLACE INTO project_sync_peer VALUES (1,?,?,?)",
      event.origin,
      event.epoch,
      event.sequence,
    );
    return Response.json({ acknowledged: event.sequence, epoch: event.epoch });
  }

  receive(
    event: ProjectEvent,
    change: ProjectChange | null,
    retired: boolean,
  ): Response {
    if (event.origin === this.origin)
      return Response.json({ error: "wrong-origin" }, { status: 409 });
    const peer = this.sql
      .exec<{ epoch: string; origin: string; sequence: number }>(
        "SELECT * FROM project_sync_peer",
      )
      .toArray()[0];
    if (peer && (peer.epoch !== event.epoch || peer.origin !== event.origin))
      return Response.json({ error: "epoch-mismatch" }, { status: 409 });
    const receipt = this.sql
      .exec<{ event_id: string; hash: string }>(
        "SELECT * FROM project_sync_receipts WHERE sequence=?",
        event.sequence,
      )
      .toArray()[0];
    if (receipt)
      return receipt.event_id === event.eventId &&
        receipt.hash === event.payloadHash
        ? Response.json({ acknowledged: peer!.sequence, epoch: peer!.epoch })
        : Response.json({ error: "sequence-collision" }, { status: 409 });
    if (event.sequence !== (peer?.sequence ?? 0) + 1)
      return Response.json(
        { error: "sequence-gap", acknowledged: peer?.sequence ?? 0 },
        { status: 409 },
      );
    if (retired) return this.accept(event);
    if (!change)
      return Response.json({ error: "unverified-erasure" }, { status: 409 });
    if (this.retiredId(change.id))
      return Response.json({ error: "resource-deleted" }, { status: 409 });
    if (change.kind === "quota") {
      if (this.origin !== "cn")
        return Response.json({ error: "wrong-quota-target" }, { status: 409 });
      const existing = this.sql
        .exec<{ owner_id: string; token: string }>(
          "SELECT owner_id,token FROM project_quota_reservations WHERE id=?",
          change.id,
        )
        .toArray()[0];
      if (
        existing &&
        (existing.owner_id !== change.ownerUserId ||
          existing.token !== change.reservation)
      )
        return Response.json({ error: "quota-collision" }, { status: 409 });
      this.sql.exec(
        "INSERT OR IGNORE INTO project_quota_reservations VALUES (?,?,?)",
        change.id,
        change.ownerUserId,
        change.reservation,
      );
      return this.accept(event);
    }
    if (
      this.origin === "overseas" &&
      !change.parents.length &&
      !this.sql
        .exec(
          "SELECT id FROM project_quota_reservations WHERE id=? AND owner_id=?",
          change.id,
          change.ownerUserId,
        )
        .toArray().length
    )
      return Response.json(
        { error: "missing-quota-reservation" },
        { status: 409 },
      );
    const creationIntent = this.creationIntent(change.id);
    if (
      creationIntent &&
      change.creationIntent &&
      creationIntent !== change.creationIntent
    )
      return Response.json(
        { error: "creation-intent-collision" },
        { status: 409 },
      );
    const nodes = this.sql
      .exec<{ head: string; owner_id: string }>(
        "SELECT head,owner_id FROM project_sync_nodes WHERE project_id=?",
        change.id,
      )
      .toArray();
    if (
      nodes.some((node) => node.owner_id !== change.ownerUserId) ||
      (!change.parents.length && nodes.length)
    )
      return Response.json({ error: "resource-collision" }, { status: 409 });
    if (
      change.parents.some(
        (parent) => !nodes.some((node) => node.head === parent),
      )
    )
      return Response.json({ error: "missing-parent" }, { status: 409 });
    if (
      this.sql
        .exec("SELECT head FROM project_sync_nodes WHERE head=?", change.head)
        .toArray().length
    )
      return Response.json({ error: "head-collision" }, { status: 409 });
    this.storePayload(change.head, event.payload);
    this.addNode(change);
    this.materialize(change);
    return this.accept(event);
  }

  private materialize(change: ProjectChange): void {
    if (change.creationIntent)
      this.rememberCreation(change.id, change.creationIntent);
    const deleted = this.deleted(change.id);
    if (!deleted && this.heads(change.id).length > 1) return;
    this.sql.exec(
      "DELETE FROM cloud_project_versions WHERE project_id=?",
      change.id,
    );
    this.sql.exec("DELETE FROM cloud_projects WHERE id=?", change.id);
    const p = deleted ? null : change.project;
    if (p) {
      this.sql.exec(
        `INSERT INTO cloud_projects (id,user_id,name,created_at,updated_at,revision,schema_version,project_text,preview_svg,gallery_entry_id,favorite) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        p.id,
        p.user_id,
        p.name,
        p.created_at,
        p.updated_at,
        p.revision,
        p.schema_version,
        p.project_text,
        "",
        p.gallery_entry_id,
        p.favorite,
      );
      for (const v of change.versions)
        this.sql.exec(
          "INSERT INTO cloud_project_versions VALUES (?,?,?,?,?,?,?,?)",
          v.id,
          v.project_id,
          v.revision,
          v.name,
          v.saved_at,
          v.schema_version,
          v.project_text,
          "",
        );
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO regional_project_heads VALUES (?, ?)",
      change.id,
      change.head,
    );
  }

  status(): ProjectSyncStatus {
    const meta = this.sql
      .exec<{ epoch: string; sequence: number; acknowledged: number }>(
        "SELECT * FROM project_sync_meta",
      )
      .one();
    const received =
      this.sql
        .exec<{
          origin: string;
          epoch: string;
          sequence: number;
          hash: string;
        }>(
          "SELECT p.origin,p.epoch,p.sequence,r.hash FROM project_sync_peer p JOIN project_sync_receipts r ON p.sequence=r.sequence",
        )
        .toArray()[0] ?? null;
    return {
      origin: this.origin,
      epoch: meta.epoch,
      sequence: meta.sequence,
      acknowledged: meta.acknowledged,
      compactedThrough: this.compactedThrough(),
      journalBytes: this.bytes(),
      journalLimitBytes: this.maxBytes,
      journalReader: 1,
      fenced: this.fenced,
      pending: meta.sequence - meta.acknowledged,
      oldestPendingAt:
        this.sql
          .exec<{ created_at: string }>(
            "SELECT created_at FROM project_sync_outbox WHERE sequence>? ORDER BY sequence LIMIT 1",
            meta.acknowledged,
          )
          .toArray()[0]?.created_at ?? null,
      delivery:
        this.sql
          .exec<{ status: string; at: string; retries: number }>(
            "SELECT status,at,retries FROM project_sync_delivery",
          )
          .toArray()[0] ?? null,
      received,
    };
  }

  delivery(status: unknown): Response {
    if (
      typeof status !== "string" ||
      !["disabled", "caught-up", "sent", "retry", "blocked"].includes(status)
    )
      return Response.json({ error: "invalid-status" }, { status: 400 });
    this.sql.exec(
      "INSERT INTO project_sync_delivery VALUES (1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET status=excluded.status,at=excluded.at,retries=CASE WHEN excluded.retries=1 THEN project_sync_delivery.retries+1 ELSE 0 END",
      status,
      new Date().toISOString(),
      status === "retry" || status === "blocked" ? 1 : 0,
    );
    return Response.json({ status });
  }

  private erased(head: string): { owner_id: string; hash: string } | undefined {
    return this.sql
      .exec<{ owner_id: string; hash: string }>(
        "SELECT owner_id,hash FROM project_sync_erased WHERE head=?",
        head,
      )
      .toArray()[0];
  }

  private retainedHash(head: string): string | undefined {
    return (
      this.erased(head)?.hash ??
      this.sql
        .exec<{ hash: string }>(
          "SELECT hash FROM project_sync_compacted WHERE head=?",
          head,
        )
        .toArray()[0]?.hash
    );
  }

  private outboxHead(sequence: number): string | undefined {
    return this.sql
      .exec<{ event_id: string }>(
        "SELECT event_id FROM project_sync_outbox WHERE sequence=?",
        sequence,
      )
      .toArray()[0]?.event_id;
  }

  private compactedThrough(): number {
    return this.sql
      .exec<{ sequence: number }>(
        "SELECT COALESCE(MAX(sequence),0) AS sequence FROM project_sync_compacted",
      )
      .one().sequence;
  }

  private checkpointMatches(
    own: CheckpointPosition,
    peer: CheckpointPosition | null,
  ): boolean {
    const local = this.status();
    if (own.epoch !== local.epoch || own.sequence > local.sequence)
      return false;
    if (own.sequence > 0) {
      const head = this.outboxHead(own.sequence);
      if (
        !head ||
        (this.retainedHash(head) ?? sha256Hex(this.payload(head))) !== own.hash
      )
        return false;
    }
    return (
      !peer ||
      (peer.epoch === local.received?.epoch &&
        peer.sequence <= local.received.sequence &&
        this.sql
          .exec<{ hash: string }>(
            "SELECT hash FROM project_sync_receipts WHERE sequence=?",
            peer.sequence,
          )
          .toArray()[0]?.hash === peer.hash)
    );
  }

  /** Reclaim payloads only. Nodes, receipts and outbox positions remain durable. */
  compact(checkpoint: unknown, dryRun: boolean, recovery: unknown): Response {
    const peerRegion = this.origin === "cn" ? "overseas" : "cn";
    const own = isRecord(checkpoint) ? checkpoint[this.origin] : undefined;
    const peer = isRecord(checkpoint) ? checkpoint[peerRegion] : undefined;
    if (
      !checkpointPosition(own) ||
      (peer !== null && !checkpointPosition(peer))
    )
      return Response.json({ error: "invalid-checkpoint" }, { status: 400 });
    if (this.fenced || !this.checkpointMatches(own, peer))
      return Response.json({ error: "unverified-checkpoint" }, { status: 409 });

    const local = this.status();
    const outbound = Math.min(
      own.sequence,
      local.acknowledged,
      this.peerAcknowledgements.outbound,
    );
    const inbound = Math.min(
      peer?.sequence ?? 0,
      this.peerAcknowledgements.inbound,
    );
    const eligible = `
      SELECT n.head, o.sequence, 1 AS outbound FROM project_sync_outbox o
      JOIN project_sync_nodes n ON n.head=o.event_id
      WHERE o.sequence<=? AND n.active=0 AND n.deleted=0
        AND NOT EXISTS (SELECT 1 FROM project_sync_compacted c WHERE c.sequence=o.sequence)
      UNION ALL
      SELECT n.head, r.sequence, 0 AS outbound FROM project_sync_receipts r
      JOIN project_sync_nodes n ON n.head=r.event_id
      WHERE r.sequence<=? AND n.active=0 AND n.deleted=0
        AND EXISTS (SELECT 1 FROM project_sync_payloads p WHERE p.head=n.head)`;
    if (
      own.sequence < local.compactedThrough ||
      (!dryRun &&
        (!peer ||
          !currentRestore(recovery) ||
          outbound !== own.sequence ||
          inbound !== peer.sequence ||
          Date.now() - this.reconciledAt > 120000))
    ) {
      return Response.json({ error: "unverified-checkpoint" }, { status: 409 });
    }
    const range = { outboundThrough: outbound, inboundThrough: inbound };
    if (dryRun)
      return Response.json({
        ...range,
        ...this.sql
          .exec<{ events: number; bytes: number }>(
            `
        SELECT COUNT(DISTINCT e.head) AS events,
          COALESCE(SUM(length(CAST(p.payload AS BLOB))),0) AS bytes
        FROM (${eligible}) e JOIN project_sync_payloads p ON p.head=e.head`,
            outbound,
            inbound,
          )
          .one(),
      });
    const candidates = this.sql
      .exec<{ head: string; sequence: number; outbound: number }>(
        `${eligible} ORDER BY sequence, outbound LIMIT ?`,
        outbound,
        inbound,
        COMPACTION_BATCH,
      )
      .toArray();
    for (const candidate of candidates) {
      if (candidate.outbound)
        this.sql.exec(
          "INSERT INTO project_sync_compacted VALUES (?,?,?)",
          candidate.sequence,
          candidate.head,
          sha256Hex(this.payload(candidate.head)),
        );
      this.sql.exec(
        "DELETE FROM project_sync_payloads WHERE head=?",
        candidate.head,
      );
    }
    return Response.json({
      ...range,
      events: candidates.length,
      bytes: local.journalBytes - this.bytes(),
    });
  }

  private async matchesReceipt(
    sequence: number,
    hash: string,
  ): Promise<boolean> {
    const head = this.outboxHead(sequence);
    return (
      !!head &&
      (this.retainedHash(head) ??
        (await projectPayloadHash(this.payload(head)))) === hash
    );
  }

  async reconcile(peer: ProjectSyncStatus): Promise<Response> {
    const attempt = ++this.reconciliationAttempt;
    if (
      !isRecord(peer) ||
      typeof peer.epoch !== "string" ||
      !peer.epoch ||
      !Number.isSafeInteger(peer.sequence) ||
      peer.sequence < 0 ||
      !(
        peer.received === null ||
        (isRecord(peer.received) && typeof peer.received.hash === "string")
      )
    ) {
      this.fenced = true;
      return Response.json({ error: "invalid-peer-status" }, { status: 409 });
    }
    const local = this.status(),
      received = peer.received;
    if (
      received &&
      received.origin === local.origin &&
      received.epoch === local.epoch &&
      Number.isSafeInteger(received.sequence) &&
      received.sequence > 0
    ) {
      this.sql.exec(
        "INSERT INTO project_sync_recovery_floor VALUES (1,?,?) ON CONFLICT(singleton) DO UPDATE SET sequence=excluded.sequence,hash=excluded.hash WHERE excluded.sequence>project_sync_recovery_floor.sequence",
        received.sequence,
        received.hash,
      );
    }
    const floor = this.sql
      .exec<{ sequence: number; hash: string }>(
        "SELECT sequence,hash FROM project_sync_recovery_floor",
      )
      .toArray()[0];
    let valid =
      ["cn", "overseas"].includes(peer.origin) &&
      peer.origin !== local.origin &&
      (peer.compactedThrough === undefined ||
        (Number.isSafeInteger(peer.compactedThrough) &&
          peer.compactedThrough >= 0 &&
          peer.compactedThrough <= peer.sequence)) &&
      (!local.received ||
        (local.received.epoch === peer.epoch &&
          local.received.sequence <= peer.sequence)) &&
      (!received ||
        (received.origin === local.origin &&
          received.epoch === local.epoch &&
          Number.isSafeInteger(received.sequence) &&
          received.sequence >= 0 &&
          received.sequence <= local.sequence));
    if (valid && floor) {
      valid = await this.matchesReceipt(floor.sequence, floor.hash);
    }
    if (valid && received && received.sequence > 0) {
      valid = await this.matchesReceipt(received.sequence, received.hash);
    }
    // A newer check may have recorded a higher recovery floor while we
    // hashed the receipt. Only the latest check can publish its verdict.
    if (attempt !== this.reconciliationAttempt)
      return Response.json(
        { error: "superseded-reconciliation" },
        { status: 409 },
      );
    const compactedThrough = this.compactedThrough();
    const inbound = local.received?.sequence ?? 0;
    if (
      valid &&
      ((received?.sequence ?? 0) < compactedThrough ||
        inbound < peer.compactedThrough)
    ) {
      // A stale cursor cannot change the current write fence in either direction.
      this.peerAcknowledgements = { outbound: 0, inbound: 0 };
      return Response.json(
        {
          error: "compacted-cursor",
          floor:
            inbound < peer.compactedThrough
              ? peer.compactedThrough
              : compactedThrough,
        },
        { status: 409 },
      );
    }
    this.fenced = !valid;
    if (valid) this.reconciledAt = Date.now();
    if (valid)
      this.peerAcknowledgements = {
        outbound: received?.sequence ?? 0,
        inbound:
          Number.isSafeInteger(peer.acknowledged) && peer.acknowledged >= 0
            ? Math.min(
                peer.acknowledged,
                peer.sequence,
                local.received?.sequence ?? 0,
              )
            : 0,
      };
    return Response.json(
      valid ? { ready: true } : { error: "restore-fenced" },
      { status: valid ? 200 : 409 },
    );
  }

  acknowledge(epoch: unknown, sequence: unknown): Response {
    const meta = this.status();
    if (
      epoch !== meta.epoch ||
      !Number.isSafeInteger(sequence) ||
      Number(sequence) < 0 ||
      Number(sequence) > meta.sequence
    )
      return Response.json({ error: "restore-fenced" }, { status: 409 });
    this.sql.exec(
      "UPDATE project_sync_meta SET acknowledged=MAX(acknowledged, ?) WHERE singleton=1",
      sequence,
    );
    return Response.json({ acknowledged: sequence });
  }

  async events(after: number): Promise<Response> {
    if (!Number.isSafeInteger(after) || after < 0)
      return Response.json({ error: "invalid-cursor" }, { status: 400 });
    const meta = this.sql
      .exec<{ epoch: string; sequence: number; acknowledged: number }>(
        "SELECT * FROM project_sync_meta",
      )
      .one();
    if (after > meta.sequence)
      return Response.json(
        { error: "restore-fenced", highWater: meta.sequence },
        { status: 409 },
      );
    const rows = this.sql
      .exec<{
        sequence: number;
        event_id: string;
        owner_id: string | null;
        compacted: string | null;
      }>(
        `SELECT o.sequence,o.event_id,n.owner_id,c.hash AS compacted FROM project_sync_outbox o
         LEFT JOIN project_sync_nodes n ON n.head=o.event_id
         LEFT JOIN project_sync_compacted c ON c.sequence=o.sequence
         WHERE o.sequence>? ORDER BY o.sequence LIMIT 1`,
        after,
      )
      .toArray();
    if (rows[0]?.compacted)
      return Response.json(
        { error: "compacted-cursor", floor: this.compactedThrough() },
        { status: 409 },
      );
    const events: ProjectEvent[] = await Promise.all(
      rows.map(async (row) => {
        const erased = this.erased(row.event_id);
        const payload = erased ? "" : this.payload(row.event_id);
        const hash = erased?.hash ?? (await projectPayloadHash(payload));
        const owner =
          erased?.owner_id ??
          row.owner_id ??
          (JSON.parse(payload) as ProjectChange).ownerUserId;
        const retired = retiredAccount(this.sql, owner);
        return {
          version: 1,
          origin: this.origin,
          epoch: meta.epoch,
          sequence: row.sequence,
          eventId: row.event_id,
          payload: retired ? "" : payload,
          payloadHash: hash,
          ...(retired ? { erasedOwner: owner } : {}),
        };
      }),
    );
    return Response.json({
      events,
      epoch: meta.epoch,
      highWater: meta.sequence,
      acknowledged: meta.acknowledged,
    });
  }
}
