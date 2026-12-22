import { installShelf, shelfLayout } from "./shelf-layout";
import type { DurableObjectStateLike, SqlStorage } from "./gallery-store";
import {
  ProjectSyncJournal,
  ProjectSyncCapacityError,
  ProjectSyncFenceError,
} from "./project-sync-journal";
import { decodeProjectSyncEvent } from "./project-sync-protocol";
import {
  retireAccount,
  retiredAccount,
  validAccountId,
} from "./retired-accounts";
import { ProjectQuota } from "./project-quota";
import {
  ProjectCreateOperations,
  createPending,
} from "./project-create-operations";
import createFormat from "./project-create-operation-format.json";
import {
  ProjectCreateReceipts,
  validCreateTicket,
  projectCreateBinding,
  projectCreateIntent,
} from "./project-create-receipt";
import { installProjectBaseline } from "./project-baseline";
import {
  projectExpansion,
  projectRegionUsers,
  protectedProjectIds,
} from "./project-region-scope";
import { submit, replaceEntry } from "./gallery-store-entries";
import {
  cloudProjectCreate,
  cloudProjectDelete,
  cloudProjectFavorite,
  cloudProjectList,
  cloudProjectOpen,
  cloudProjectSavedSummary,
  cloudProjectPreview,
  cloudProjectPreviewStore,
  cloudProjectUpdate,
  cloudProjectVersions,
} from "./gallery-store-cloud-projects";

export interface ProjectRegionConfig {
  PROJECT_REGION: "cn" | "overseas";
  PROJECT_REGION_USERS?: string;
  PROJECT_SYNC_EXPANSION?: string;
  PROJECT_WRITES_ENABLED?: string;
  PROJECT_PROTECTED_IDS?: string;
  PROJECT_SYNC_MAX_BYTES?: number | string;
  PROJECT_SYNC_COMPRESS_JOURNAL?: string;
}

class ProjectWriteRefused extends Error {
  constructor(readonly response: Response) {
    super("Project write was refused");
  }
}

class ProjectBaselineConflict extends Error {}

/** The source alerts when the private region has not pulled for this long. */
export const WATCHDOG_STALE_MS = 10 * 60_000;
const WATCHDOG_REPEAT_MS = 60 * 60_000;
/** A journal this full is mailed about, once a day until it has room. */
const JOURNAL_ALERT_SHARE = 0.8;
const JOURNAL_REPEAT_MS = 24 * 60 * 60_000;

/** Separate formal storage; shares existing save/history semantics, not trial state. */
export class RegionalProjectDO {
  private readonly sql: SqlStorage;
  private readonly journal: ProjectSyncJournal;
  private readonly quota: ProjectQuota;
  private readonly createReceipts?: ProjectCreateReceipts;
  private readonly createOperations?: ProjectCreateOperations;
  private baselineInstalled = false;
  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly env: ProjectRegionConfig,
  ) {
    this.sql = state.storage.sql;
    if (env.PROJECT_REGION === "cn") {
      this.createReceipts = new ProjectCreateReceipts(this.sql);
      this.createOperations = new ProjectCreateOperations(this.sql);
    }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_projects (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, revision INTEGER NOT NULL,
      schema_version INTEGER NOT NULL, project_text TEXT NOT NULL,
      preview_svg TEXT NOT NULL DEFAULT '', gallery_entry_id TEXT, favorite INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID`);
    this.sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_cloud_projects_user ON cloud_projects(user_id, updated_at)`,
    );
    this.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_project_versions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, revision INTEGER NOT NULL,
      name TEXT NOT NULL, saved_at TEXT NOT NULL, schema_version INTEGER NOT NULL,
      project_text TEXT NOT NULL, preview_svg TEXT NOT NULL DEFAULT ''
    ) WITHOUT ROWID`);
    this.sql.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_project_versions ON cloud_project_versions(project_id, revision)`,
    );
    this.sql.exec(`CREATE TABLE IF NOT EXISTS regional_project_heads (
      id TEXT PRIMARY KEY, head TEXT NOT NULL
    ) WITHOUT ROWID`);
    // The source's view of the private region's pulls, for its own alerting.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS project_sync_watchdog (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      last_pull_at INTEGER NOT NULL, stale INTEGER NOT NULL DEFAULT 0,
      alerted_at INTEGER NOT NULL DEFAULT 0
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS project_sync_journal_alert (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), alerted_at INTEGER NOT NULL
    )`);
    installShelf(this.sql);
    this.journal = new ProjectSyncJournal(
      this.sql,
      env.PROJECT_REGION,
      env.PROJECT_SYNC_MAX_BYTES === undefined
        ? undefined
        : Number(env.PROJECT_SYNC_MAX_BYTES),
      env.PROJECT_SYNC_COMPRESS_JOURNAL === "true",
    );
    this.quota = new ProjectQuota(this.sql);
  }

  private head(id: string): string | undefined {
    return this.sql
      .exec<{ head: string }>(
        "SELECT head FROM regional_project_heads WHERE id = ?",
        id,
      )
      .toArray()[0]?.head;
  }

  private captureExisting(id: string, userId?: string): void {
    if (this.head(id)) return;
    const row = this.sql
      .exec<{ user_id: string }>(
        "SELECT user_id FROM cloud_projects WHERE id=?",
        id,
      )
      .toArray()[0];
    if (!row || (userId !== undefined && row.user_id !== userId)) return;
    this.recordSnapshot(id, row.user_id, this.journal.snapshot(id));
  }

  private recordSnapshot(id: string, ownerId: string, snapshot: string): void {
    const head = this.journal.record(id, ownerId, snapshot);
    this.sql.exec(
      "INSERT OR REPLACE INTO regional_project_heads VALUES (?,?)",
      id,
      head,
    );
  }

  private capturePending(id: string, ownerId?: string): void {
    if (!this.baselineInstalled) return;
    const dirty = this.sql
      .exec<{ owner_id: string }>(
        "SELECT owner_id FROM project_baseline_dirty WHERE id=?",
        id,
      )
      .toArray()[0];
    if (!dirty || (ownerId !== undefined && ownerId !== dirty.owner_id)) return;
    if (!retiredAccount(this.sql, dirty.owner_id)) {
      if (!this.journal.knownHead(id, dirty.owner_id, this.head(id)))
        throw new ProjectBaselineConflict("Copied Project changed ownership");
      const snapshot = this.journal.snapshot(id);
      this.recordSnapshot(id, dirty.owner_id, snapshot);
      if (this.journal.deleted(id)) this.quota.release(id);
    }
    this.sql.exec("DELETE FROM project_baseline_dirty WHERE id=?", id);
  }

  private seed(users: string[] | null): Response {
    return this.state.storage.transactionSync(() => {
      const untracked =
        "SELECT id FROM cloud_projects WHERE id NOT IN (SELECT id FROM regional_project_heads)" +
        (users === null
          ? ""
          : ` AND user_id IN (${users.map(() => "?").join(",")})`);
      const first = (query: string, bindings: string[] = []) =>
        this.sql
          .exec<{ id: string }>(query + " ORDER BY id LIMIT 1", ...bindings)
          .toArray()[0]?.id;
      const dirty = "SELECT id FROM project_baseline_dirty";
      const id = first(untracked, users ?? []);
      const pending = !id && this.baselineInstalled ? first(dirty) : undefined;
      if (id) this.captureExisting(id);
      if (pending) this.capturePending(pending);
      const count = (query: string, bindings: string[] = []) =>
        this.sql
          .exec<{ count: number }>(
            `SELECT COUNT(*) AS count FROM (${query})`,
            ...bindings,
          )
          .one().count;
      return Response.json({
        seeded: id || pending ? 1 : 0,
        remaining:
          count(untracked, users ?? []) +
          (this.baselineInstalled ? count(dirty) : 0),
      });
    });
  }

  /**
   * Decide one watchdog step at the source: alert once the private region has
   * not pulled for WATCHDOG_STALE_MS, repeat hourly, and report recovery once.
   * A region that never pulled is not monitored. An unsent alert is retried.
   */
  watchdog(
    now: number,
    unsent?: "alert" | "recover",
  ): { action: "alert" | "recover" | null; lastPullAt: number | null } {
    const row = this.sql
      .exec<{ last_pull_at: number; stale: number; alerted_at: number }>(
        "SELECT last_pull_at, stale, alerted_at FROM project_sync_watchdog",
      )
      .toArray()[0];
    if (!row) return { action: null, lastPullAt: null };
    // An unsent mail is decided again on the next tick.
    if (unsent) {
      this.sql.exec(
        unsent === "alert"
          ? "UPDATE project_sync_watchdog SET alerted_at = 0"
          : "UPDATE project_sync_watchdog SET stale = 1",
      );
      return { action: null, lastPullAt: row.last_pull_at };
    }
    const stale = now - row.last_pull_at > WATCHDOG_STALE_MS;
    let action: "alert" | "recover" | null = null;
    if (stale && now - row.alerted_at >= WATCHDOG_REPEAT_MS) action = "alert";
    else if (!stale && row.stale) action = "recover";
    this.sql.exec(
      "UPDATE project_sync_watchdog SET stale = ?, alerted_at = ?",
      stale ? 1 : 0,
      action === "alert" ? now : stale ? row.alerted_at : 0,
    );
    return { action, lastPullAt: row.last_pull_at };
  }

  /**
   * The journal's use when it is time to mail about it. A full journal refuses
   * every Project save, so the Owner hears of it while there is still room.
   */
  journalAlert(
    now: number,
    unsent: boolean,
  ): { bytes: number; limit: number } | null {
    // An unsent mail is decided again on the next tick.
    if (unsent) {
      this.sql.exec("DELETE FROM project_sync_journal_alert");
      return null;
    }
    const { journalBytes: bytes, journalLimitBytes: limit } =
      this.journal.status();
    if (bytes < limit * JOURNAL_ALERT_SHARE) {
      this.sql.exec("DELETE FROM project_sync_journal_alert");
      return null;
    }
    const due = this.sql
      .exec(
        `INSERT INTO project_sync_journal_alert VALUES (1, ?)
        ON CONFLICT(singleton) DO UPDATE SET alerted_at=excluded.alerted_at
        WHERE excluded.alerted_at - alerted_at >= ? RETURNING singleton`,
        now,
        JOURNAL_REPEAT_MS,
      )
      .toArray();
    return due.length ? { bytes, limit } : null;
  }

  async fetch(request: Request): Promise<Response> {
    return this.handle(
      new URL(request.url).pathname.slice(1),
      (await request.json()) as Record<string, unknown>,
    );
  }

  /** The colocated Gallery store delegates already-decoded operations here. */
  async handle(
    operation: string,
    body: Record<string, unknown>,
  ): Promise<Response> {
    try {
      return await this.dispatch(operation, body);
    } catch (error) {
      if (error instanceof ProjectWriteRefused) return error.response;
      if (error instanceof ProjectSyncCapacityError)
        return Response.json(
          {
            error: "replication-capacity",
            ...(body.createLease
              ? { mayFitAfterCompaction: error.mayFitAfterCompaction }
              : {}),
          },
          { status: 507 },
        );
      if (error instanceof ProjectSyncFenceError)
        return Response.json({ error: "restore-fenced" }, { status: 503 });
      if (error instanceof ProjectBaselineConflict)
        return Response.json(
          { error: "baseline-owner-conflict" },
          { status: 409 },
        );
      throw error;
    }
  }

  private async dispatch(
    operation: string,
    body: Record<string, unknown>,
  ): Promise<Response> {
    if (
      this.env.PROJECT_REGION !== "cn" &&
      this.env.PROJECT_REGION !== "overseas"
    )
      return Response.json({ error: "region-not-configured" }, { status: 503 });
    let users: string[] | null;
    let protectedIds: string[];
    let expansion: ReturnType<typeof projectExpansion>;
    try {
      expansion = projectExpansion(this.env.PROJECT_SYNC_EXPANSION);
      users = projectRegionUsers(this.env.PROJECT_REGION_USERS, expansion);
      protectedIds = protectedProjectIds(this.env.PROJECT_PROTECTED_IDS);
    } catch {
      return Response.json({ error: "region-not-configured" }, { status: 503 });
    }
    if (
      expansion !== "off" &&
      this.env.PROJECT_REGION === "overseas" &&
      !this.baselineInstalled
    ) {
      this.state.storage.transactionSync(() =>
        installProjectBaseline(this.sql, expansion === "copy" ? users : null),
      );
      this.baselineInstalled = true;
    }
    if (operation === "retire-account") {
      if (!validAccountId(body.userId))
        return Response.json({ error: "invalid-user" }, { status: 400 });
      const userId = body.userId;
      const complete = this.state.storage.transactionSync(() => {
        this.createOperations?.retire(userId);
        const done = this.journal.retireOwner(userId);
        if (done && this.baselineInstalled)
          this.sql.exec(
            "DELETE FROM project_baseline_dirty WHERE owner_id=?",
            userId,
          );
        return done;
      });
      return Response.json({ complete }, { status: complete ? 200 : 503 });
    }
    if (retiredAccount(this.sql, body.userId ?? body.ownerUserId))
      return Response.json({ error: "account-deleted" }, { status: 403 });
    if (operation === "submit" || operation === "replace-entry")
      return this.publish(operation, body, users, protectedIds);
    if (operation === "cloud-project-region")
      return Response.json({ region: this.env.PROJECT_REGION });
    if (operation === "sync-create-pull-lock" && this.createOperations)
      return this.createOperations.pullLock(
        body.token,
        body.release === true,
        body.foreground === true,
      );
    if (
      operation === "cloud-project-create-receipt" &&
      this.createOperations &&
      this.createReceipts
    )
      return this.state.storage.transactionSync(() => {
        if (body.action === "capabilities")
          return this.createOperations!.capabilities();
        if (body.action === "diagnostics")
          return this.createOperations!.diagnostics();
        if (body.action === "handoff")
          return this.journal.restoreFenced
            ? Response.json({ error: "restore-fenced" }, { status: 409 })
            : this.createOperations!.handoff(body.ticket);
        return this.createReceipts!.control(body.action, body.ticket);
      });
    if (
      operation.startsWith("cloud-project-operation-") &&
      this.createOperations &&
      this.createReceipts
    ) {
      const store = this.createOperations,
        receipts = this.createReceipts;
      return this.state.storage.transactionSync(() => {
        if (this.journal.restoreFenced)
          return Response.json({ error: "restore-fenced" }, { status: 503 });
        if (operation === "cloud-project-operation-next") store.expire();
        if (operation === "cloud-project-operation-prepare") {
          if (createFormat.write !== 1)
            return Response.json(
              { error: "create-format-read-only" },
              { status: 503 },
            );
          const ticket = body.ticket,
            fields: Record<string, unknown> = {
              userId: body.userId,
              id: body.id,
              name: body.name,
              projectText: body.projectText,
              schemaVersion: body.schemaVersion,
              updatedAt: body.updatedAt,
            };
          if (body.galleryEntryId !== undefined) {
            fields.galleryEntryId = body.galleryEntryId;
            fields.mayEditGallery = body.mayEditGallery;
          }
          const id = String(fields.id),
            userId = String(fields.userId);
          let refused: Response | null = null;
          if (this.journal.deleted(id))
            refused = Response.json({ error: "not-found" }, { status: 404 });
          else if (protectedIds.includes(id))
            refused = Response.json(
              { error: "protected-project" },
              { status: 403 },
            );
          else if (users && !users.includes(userId))
            refused = Response.json(
              { error: "owner-not-admitted" },
              { status: 403 },
            );
          if (fields.galleryEntryId !== undefined && !refused) {
            const gallery = this.sql
              .exec<{ owner_user_id: string | null }>(
                "SELECT owner_user_id FROM gallery_entries WHERE id=?",
                fields.galleryEntryId,
              )
              .toArray()[0];
            if (
              !gallery ||
              (gallery.owner_user_id !== userId &&
                fields.mayEditGallery !== true)
            )
              refused = Response.json(
                { error: "gallery-link-forbidden" },
                { status: 403 },
              );
            else {
              fields.galleryOwnerAtAcceptance = gallery.owner_user_id;
              fields.requiresGalleryReview = gallery.owner_user_id !== userId;
            }
          }
          delete fields.mayEditGallery;
          if (!refused && this.journal.heads(id).length) {
            const existing = this.execute(
              "cloud-project-create",
              fields,
              userId,
              id,
            );
            if (!existing.ok) refused = existing;
            else if (validCreateTicket(ticket)) {
              const binding = projectCreateBinding(
                fields,
                projectCreateIntent(fields),
              );
              if (!receipts.claim(ticket, binding))
                return Response.json(
                  { error: "create-receipt-unavailable" },
                  { status: 409 },
                );
              receipts.finish(ticket, binding, "committed");
              return Response.json({
                project: {
                  ...cloudProjectSavedSummary(this.sql, userId, id),
                  saveToken: this.head(id),
                },
              });
            }
          }
          return store.prepare(ticket, fields, receipts, refused);
        }
        if (operation === "cloud-project-operation-next") return store.next();
        if (!store.owns(body.lease))
          return Response.json(
            { error: "create-executor-fenced" },
            { status: 409 },
          );
        if (operation === "cloud-project-operation-contact")
          return store.contactQuota(body.lease);
        if (operation === "cloud-project-operation-owner-retired") {
          store.retire(String(body.userId));
          return Response.json({ retired: true });
        }
        if (operation === "cloud-project-operation-grant")
          return store.rememberGrant(
            body.lease,
            body.grant as Parameters<typeof store.rememberGrant>[1],
          )
            ? Response.json({ recorded: true })
            : Response.json({ error: "quota-grant-mismatch" }, { status: 409 });
        if (operation === "cloud-project-operation-refused")
          return store.refuseQuota(body.lease);
        if (operation === "cloud-project-operation-defer") {
          store.defer(body.lease, String(body.reason), body.blocked === true);
          return body.blocked === true
            ? Response.json({ error: body.reason }, { status: 503 })
            : createPending();
        }
        return Response.json({ error: "not-found" }, { status: 404 });
      });
    }
    if (
      (operation === "cloud-project-claim-create" ||
        operation === "cloud-project-refuse-create") &&
      this.createReceipts
    ) {
      const { ticket, id, userId, intent } = body;
      if (
        !validCreateTicket(ticket) ||
        typeof intent !== "string" ||
        !/^[a-f0-9]{64}$/u.test(intent) ||
        typeof id !== "string" ||
        typeof userId !== "string"
      )
        return Response.json({ error: "invalid-receipt" }, { status: 400 });
      const binding = projectCreateBinding(body, intent),
        receipts = this.createReceipts;
      return this.state.storage.transactionSync(() => {
        const applied =
          operation === "cloud-project-claim-create"
            ? receipts.claim(ticket, binding)
            : receipts.finish(ticket, binding, "denied");
        if (!applied)
          return Response.json(
            { error: "create-receipt-unavailable" },
            { status: 409 },
          );
        if (
          operation === "cloud-project-claim-create" &&
          !protectedIds.includes(id)
        ) {
          const original = this.journal.creationIntent(id);
          if (original && original !== intent && !this.journal.deleted(id)) {
            const heads = this.journal.heads(id);
            if (
              heads.length === 1 &&
              heads[0]!.project &&
              heads[0]!.ownerUserId === userId
            ) {
              // The original local create proves the key collision before any quota RPC.
              receipts.finish(ticket, binding, "denied");
              return Response.json(
                { error: "create-key-reused" },
                { status: 409 },
              );
            }
          }
        }
        return Response.json({ applied });
      });
    }
    if (operation === "sync-seed")
      return this.seed(this.baselineInstalled ? null : users);
    if (operation === "sync-quota") {
      if (this.env.PROJECT_REGION !== "overseas")
        return Response.json({ error: "not-quota-authority" }, { status: 409 });
      const id = String(body.id),
        owner = String(body.ownerUserId);
      if (users !== null && !users.includes(owner))
        return Response.json({ error: "owner-not-admitted" }, { status: 403 });
      if (this.journal.deleted(id))
        return Response.json({ error: "resource-deleted" }, { status: 409 });
      const reserved = this.state.storage.transactionSync(() => {
        const response = this.quota.reserve(id, owner);
        if (!response.ok) return response;
        const token = this.quota.token(id);
        return { token, sequence: this.journal.reserve(id, owner, token) };
      });
      if (reserved instanceof Response) return reserved;
      const exported = (await (
        await this.journal.events(reserved.sequence - 1)
      ).json()) as { events: unknown[] };
      return Response.json({
        id,
        ownerUserId: owner,
        reservation: reserved.token,
        event: exported.events[0],
      });
    }
    if (operation === "sync-events")
      return this.journal.events(Number(body.after));
    if (operation === "sync-compact")
      return this.state.storage.transactionSync(() =>
        this.journal.compact(
          body.checkpoint,
          body.dryRun !== false,
          body.recovery,
        ),
      );
    if (operation === "sync-pull") {
      this.sql.exec(
        "INSERT INTO project_sync_watchdog (singleton, last_pull_at) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET last_pull_at = excluded.last_pull_at",
        Date.now(),
      );
      const peer =
        body.status as import("./project-sync-journal").ProjectSyncStatus;
      const reconciled = await this.journal.reconcile(peer);
      if (!reconciled.ok) return reconciled;
      const after = peer.received?.sequence ?? 0;
      const acknowledged = this.journal.acknowledge(
        this.journal.status().epoch,
        after,
      );
      if (!acknowledged.ok) return acknowledged;
      const exported = await this.journal.events(after);
      if (!exported.ok) return exported;
      const { events } = (await exported.json()) as { events: unknown[] };
      return Response.json({ peer: this.journal.status(), events });
    }
    if (operation === "sync-status")
      return Response.json({
        ...this.journal.status(),
        ...(expansion === "off" ? {} : { expansion }),
      });
    if (operation === "sync-watchdog")
      return Response.json(
        this.watchdog(
          Number(body.now),
          body.unsent === "alert" || body.unsent === "recover"
            ? body.unsent
            : undefined,
        ),
      );
    if (operation === "sync-journal-alert")
      return Response.json(
        this.journalAlert(Number(body.now), body.unsent === true),
      );
    if (operation === "sync-delivery")
      return this.journal.delivery(body.status);
    if (operation === "sync-reconcile")
      return this.journal.reconcile(
        body.peer as import("./project-sync-journal").ProjectSyncStatus,
      );
    if (operation === "sync-ack")
      return this.journal.acknowledge(body.epoch, body.sequence);
    if (operation === "sync-receive") {
      const decoded = await decodeProjectSyncEvent(body.event);
      if (!decoded)
        return Response.json({ error: "invalid-event" }, { status: 400 });
      return this.state.storage.transactionSync(() => {
        if (body.createLease && !this.createOperations?.owns(body.createLease))
          return Response.json(
            { error: "create-executor-fenced" },
            { status: 409 },
          );
        const { event, change, ownerUserId } = decoded;
        const retired =
          body.retired === true || retiredAccount(this.sql, ownerUserId);
        const copyingFromSource =
          expansion === "copy" &&
          this.env.PROJECT_REGION === "cn" &&
          event.origin === "overseas";
        if (
          !retired &&
          !copyingFromSource &&
          users !== null &&
          !users.includes(ownerUserId)
        )
          return Response.json(
            { error: "owner-not-admitted" },
            { status: 403 },
          );
        if (
          !retired &&
          change &&
          this.env.PROJECT_REGION === "overseas" &&
          protectedIds.includes(change.id)
        )
          return Response.json({ error: "protected-project" }, { status: 403 });
        if (
          !retired &&
          change &&
          this.baselineInstalled &&
          expansion === "all"
        ) {
          this.captureExisting(change.id);
          this.capturePending(change.id);
        }
        const result = this.journal.receive(event, change, retired);
        // A refused delivery cannot commit baseline writes made in preparation.
        if (!result.ok) throw new ProjectWriteRefused(result);
        if (result.ok && retired) retireAccount(this.sql, ownerUserId);
        if (
          result.ok &&
          !retired &&
          change?.kind === "quota" &&
          typeof change.reservation === "string" &&
          this.quota.matches(change.id, ownerUserId, change.reservation)
        )
          this.createOperations?.observeGrant(
            ownerUserId,
            change.id,
            change.reservation,
            event,
          );
        if (result.ok && retired) this.createOperations?.retire(ownerUserId);
        if (
          result.ok &&
          !retired &&
          change &&
          this.journal.deleted(change.id)
        ) {
          this.createOperations?.retire(ownerUserId, change.id);
          this.quota.release(change.id);
        }
        return result;
      });
    }
    const id = String(body.id ?? "");
    const userId = String(body.userId ?? "");
    if (
      this.env.PROJECT_REGION === "cn" &&
      protectedIds.includes(id) &&
      [
        "cloud-project-create",
        "cloud-project-update",
        "cloud-project-check-update",
        "cloud-project-delete",
        "cloud-project-favorite",
        "cloud-project-preview-store",
      ].includes(operation)
    ) {
      const owned =
        this.sql
          .exec(
            "SELECT id FROM cloud_projects WHERE id=? AND user_id=?",
            id,
            userId,
          )
          .toArray().length > 0;
      return owned
        ? Response.json(
            {
              error: "protected-project",
              message:
                "This historical Project is read-only during regional acceptance. Save a new copy to edit it.",
            },
            { status: 403 },
          )
        : Response.json({ error: "not-found" }, { status: 404 });
    }
    const captured = this.state.storage.transactionSync(() => {
      const ownedOperation = this.createOperations?.owns(body.createLease)
        ? body.createLease.operation
        : null;
      if (body.createLease) {
        if (
          ownedOperation !==
          projectCreateBinding(body, projectCreateIntent(body))
        )
          throw new ProjectWriteRefused(
            Response.json({ error: "create-executor-fenced" }, { status: 409 }),
          );
        if (!this.quota.matches(id, userId, body.reservation))
          throw new ProjectWriteRefused(
            Response.json(
              { error: "quota-receipt-unverified" },
              { status: 409 },
            ),
          );
      }
      if (body.createLease && body.galleryEntryId !== undefined) {
        const gallery = this.sql
          .exec<{ owner_user_id: string | null }>(
            "SELECT owner_user_id FROM gallery_entries WHERE id=?",
            body.galleryEntryId,
          )
          .toArray()[0];
        if (!gallery || gallery.owner_user_id !== body.galleryOwnerAtAcceptance)
          throw new ProjectWriteRefused(
            Response.json(
              { error: "gallery-link-owner-changed" },
              { status: 403 },
            ),
          );
      }
      this.captureExisting(id, userId);
      this.capturePending(id, userId);
      if (operation === "cloud-project-list") {
        for (const row of this.sql
          .exec<{ id: string }>(
            "SELECT id FROM cloud_projects WHERE user_id=?",
            userId,
          )
          .toArray()) {
          this.captureExisting(row.id, userId);
          this.capturePending(row.id, userId);
        }
      }
      const before = this.journal.snapshot(id);
      const result = this.execute(operation, body, userId, id);
      if (result.ok && operation === "cloud-project-create" && ownedOperation)
        this.createOperations!.finish(ownedOperation, "committed");
      if (result.ok && operation === "cloud-project-delete")
        this.createOperations?.retire(userId, id);
      if (
        operation === "cloud-project-create" &&
        body.ticket !== undefined &&
        result.ok &&
        !(
          validCreateTicket(body.ticket) &&
          this.createReceipts?.finish(
            body.ticket,
            projectCreateBinding(body, projectCreateIntent(body)),
            "committed",
          )
        )
      )
        throw new ProjectWriteRefused(
          Response.json({ error: "create-receipt-mismatch" }, { status: 409 }),
        );
      if (
        result.ok &&
        [
          "cloud-project-create",
          "cloud-project-update",
          "cloud-project-favorite",
          "cloud-project-delete",
        ].includes(operation)
      ) {
        const after = this.journal.snapshot(id);
        if (after !== before || this.journal.heads(id).length > 1) {
          this.recordSnapshot(id, userId, after);
        }
      }
      const metadata = new Map<
        string,
        { saveToken?: string; conflicted?: boolean }
      >();
      for (const row of this.sql
        .exec<{ id: string }>(
          "SELECT id FROM cloud_projects WHERE user_id=?",
          userId,
        )
        .toArray()) {
        const head = this.head(row.id);
        metadata.set(row.id, {
          ...(head ? { saveToken: head } : {}),
          ...(this.journal.conflicted(row.id) ? { conflicted: true } : {}),
        });
      }
      return { response: result, currentHead: this.head(id), metadata };
    });
    const { response, currentHead, metadata } = captured;
    const payload = (await response.json()) as {
      saveToken?: string;
      project?: { id: string; saveToken?: string; conflicted?: boolean };
      projects?: { id: string; saveToken?: string; conflicted?: boolean }[];
    };
    if (response.ok && operation === "cloud-project-versions" && currentHead)
      payload.saveToken = currentHead;
    for (const project of [payload.project, ...(payload.projects ?? [])]) {
      if (!project) continue;
      Object.assign(project, metadata.get(project.id));
    }
    return Response.json(payload, { status: response.status });
  }

  /** Synchronous publication entry for the colocated command receipt transaction. */
  publication(
    operation: "submit" | "replace-entry",
    body: Record<string, unknown>,
  ): Response {
    try {
      const expansion = projectExpansion(this.env.PROJECT_SYNC_EXPANSION);
      const users = projectRegionUsers(
        this.env.PROJECT_REGION_USERS,
        expansion,
      );
      if (
        expansion !== "off" &&
        this.env.PROJECT_REGION === "overseas" &&
        !this.baselineInstalled
      ) {
        // Installation participates in the caller's transaction. Do not flip the
        // in-memory flag before that outer transaction has actually committed.
        installProjectBaseline(this.sql, expansion === "copy" ? users : null);
      }
      return this.publish(
        operation,
        body,
        users,
        protectedProjectIds(this.env.PROJECT_PROTECTED_IDS),
      );
    } catch (error) {
      if (error instanceof ProjectWriteRefused) return error.response;
      if (error instanceof ProjectSyncCapacityError)
        return Response.json(
          { error: "replication-capacity" },
          { status: 507 },
        );
      if (error instanceof ProjectSyncFenceError)
        return Response.json({ error: "restore-fenced" }, { status: 503 });
      if (error instanceof ProjectBaselineConflict)
        return Response.json(
          { error: "baseline-owner-conflict" },
          { status: 409 },
        );
      throw error;
    }
  }

  /** Gallery and its affected private bindings commit with their journal entries. */
  private publish(
    operation: "submit" | "replace-entry",
    body: Record<string, unknown>,
    users: string[] | null,
    protectedIds: string[],
  ): Response {
    return this.state.storage.transactionSync(() => {
      const affected = this.sql
        .exec<{ id: string; user_id: string }>(
          `SELECT id, user_id FROM cloud_projects WHERE
            (id = ? AND user_id = ?) OR
            (gallery_entry_id = ? AND
              ((? IS NOT NULL AND user_id = ?) OR
               (? IS NOT NULL AND user_id <> ?)))`,
          typeof body.cloudProjectId === "string" ? body.cloudProjectId : null,
          String(body.userId),
          operation === "replace-entry" ? String(body.id) : null,
          typeof body.cloudProjectId === "string" ? body.cloudProjectId : null,
          String(body.userId),
          typeof body.ownerUserId === "string" ? body.ownerUserId : null,
          typeof body.ownerUserId === "string" ? body.ownerUserId : null,
        )
        .toArray();
      if (this.env.PROJECT_REGION === "cn" && affected.length) {
        if (
          users !== null &&
          affected.some((row) => !users.includes(row.user_id))
        )
          return Response.json(
            { error: "owner-not-admitted" },
            { status: 403 },
          );
        if (this.env.PROJECT_WRITES_ENABLED?.trim() === "false")
          return Response.json(
            { error: "regional-writes-disabled" },
            { status: 503 },
          );
      }
      const participating = affected.filter(
        (row) => users === null || users.includes(row.user_id),
      );
      if (
        this.env.PROJECT_REGION === "cn" &&
        participating.some((row) => protectedIds.includes(row.id))
      )
        return Response.json({ error: "protected-project" }, { status: 403 });
      if (participating.some((row) => this.journal.conflicted(row.id)))
        return Response.json({ error: "revision-conflict" }, { status: 409 });
      const before = new Map<string, string>();
      for (const row of participating) {
        this.captureExisting(row.id, row.user_id);
        this.capturePending(row.id);
        before.set(row.id, this.journal.snapshot(row.id));
      }
      const result =
        operation === "submit"
          ? submit(this.state, body)
          : replaceEntry(this.state, body);
      if (result.ok) {
        for (const row of participating) {
          const after = this.journal.snapshot(row.id);
          if (after === before.get(row.id)) continue;
          this.recordSnapshot(row.id, row.user_id, after);
        }
      }
      return result;
    });
  }

  private execute(
    operation: string,
    body: Record<string, unknown>,
    userId: string,
    id: string,
  ): Response {
    const heads = this.journal.heads(id);
    if (heads.length && heads[0]!.ownerUserId !== userId)
      return Response.json({ error: "not-found" }, { status: 404 });
    if (this.journal.deleted(id))
      return Response.json({ error: "not-found" }, { status: 404 });
    const resolving =
      Array.isArray(body.resolveHeads) &&
      body.resolveHeads.length === heads.length &&
      JSON.stringify([...body.resolveHeads].sort()) ===
        JSON.stringify(heads.map((node) => node.head).sort());
    const updating =
      operation === "cloud-project-update" ||
      operation === "cloud-project-check-update";
    if (
      heads.length > 1 &&
      operation !== "cloud-project-delete" &&
      !(updating && resolving)
    )
      return Response.json(
        {
          error: "revision-conflict",
          conflicts: heads.map((node) => ({
            head: node.head,
            origin: node.origin,
            updatedAt: node.project!.updated_at,
            name: node.project!.name,
            projectText: node.project!.project_text,
          })),
        },
        { status: 409 },
      );
    if (
      operation === "cloud-project-update" ||
      operation === "cloud-project-check-update"
    ) {
      if (
        heads.length === 1 &&
        heads[0]!.project?.name === body.name &&
        heads[0]!.project?.project_text === body.projectText &&
        this.journal.knownHead(id, userId, body.saveToken)
      )
        return Response.json({
          project: cloudProjectSavedSummary(this.sql, userId, id),
        });
      const legacy =
        this.env.PROJECT_REGION === "overseas" &&
        this.env.PROJECT_SYNC_EXPANSION?.trim() === "all" &&
        heads.length === 1 &&
        Number.isSafeInteger(body.expectedRevision) &&
        this.journal.localLineage(id);
      if (!legacy && !heads.some((node) => node.head === body.saveToken))
        return Response.json(
          {
            error: "revision-conflict",
            message:
              "This Project changed elsewhere. Reopen it from My shelf before saving.",
          },
          { status: 409 },
        );
      if (!legacy)
        body.expectedRevision = this.sql
          .exec<{ revision: number }>(
            "SELECT revision FROM cloud_projects WHERE id=?",
            id,
          )
          .one().revision;
      if (
        resolving &&
        heads.length > 1 &&
        operation === "cloud-project-check-update"
      )
        return Response.json({ status: "update-needed" }, { status: 202 });
    }
    switch (operation) {
      case "cloud-project-create": {
        const intent = projectCreateIntent(body);
        if (heads.length) {
          const existing = heads[0]!.project!;
          const originalIntent = this.journal.creationIntent(id);
          const identical =
            originalIntent === undefined
              ? existing.name === body.name &&
                existing.project_text === body.projectText &&
                existing.gallery_entry_id === (body.galleryEntryId ?? null)
              : originalIntent === intent;
          if (identical)
            return Response.json({
              project: cloudProjectSavedSummary(this.sql, userId, id),
            });
          // Both attempts may have claimed before either committed. This
          // owner's live Project accounts for the exact returned reservation.
          if (
            validCreateTicket(body.ticket) &&
            originalIntent !== undefined &&
            this.quota.matches(id, userId, body.reservation)
          )
            this.createReceipts?.finish(
              body.ticket,
              projectCreateBinding(body, intent),
              "denied",
            );
          return Response.json({ error: "create-key-reused" }, { status: 409 });
        }
        if (this.env.PROJECT_REGION === "overseas") {
          const reserved = this.quota.reserve(id, userId);
          if (!reserved.ok) return reserved;
        } else if (!this.quota.matches(id, userId, body.reservation))
          return Response.json(
            { error: "quota-reservation-required" },
            { status: 503 },
          );
        {
          const created = cloudProjectCreate(this.sql, body);
          if (!created.ok) throw new ProjectWriteRefused(created);
          this.journal.rememberCreation(id, intent);
          return created;
        }
      }
      case "cloud-project-update":
        return cloudProjectUpdate(this.state, body);
      case "cloud-project-check-update":
        return cloudProjectUpdate(this.state, body, true);
      case "cloud-project-shelf":
        return shelfLayout(this.sql, body);
      case "cloud-project-favorite":
        return cloudProjectFavorite(this.sql, body);
      case "cloud-project-delete": {
        const deleted = cloudProjectDelete(this.state, userId, id);
        if (deleted.ok) this.quota.release(id);
        return deleted;
      }
      case "cloud-project-list":
        return cloudProjectList(this.sql, userId);
      case "cloud-project-open":
        return cloudProjectOpen(this.sql, userId, id);
      case "cloud-project-versions":
        return cloudProjectVersions(this.sql, userId, id, body.versionId);
      case "cloud-project-preview":
        return cloudProjectPreview(this.sql, userId, id);
      case "cloud-project-preview-store":
        return cloudProjectPreviewStore(
          this.sql,
          userId,
          id,
          Number(body.revision),
          String(body.previewSvg),
        );
      default:
        return Response.json({ error: "not-found" }, { status: 404 });
    }
  }
}
