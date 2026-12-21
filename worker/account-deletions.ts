import type { AgentRegionalEnv } from "./agent-regional-routing";
import {
  arenaAccount,
  unlinkArenaVoter,
  type ArenaService,
} from "./arena-account";
import type { SessionUser } from "./auth-do";
import { purgeTrustedDevices } from "./agent-device-directory";
import type { AgentSessionNamespaceLike } from "./agent-session-runtime";
import { GALLERY_SOURCES, galleryStoreName } from "./gallery-sources";
import type { GalleryNamespaceLike, SqlStorage } from "./gallery-store";
import { answer, digest } from "./regional-auth-contract";
import { deliveryBudget, type DeliveryBudget } from "./regional-action-budget";

export const ACCOUNT_DELETE_PATH = "/api/auth/account/delete";
export const ACCOUNT_DELETION_TICK = "/internal/account-deletion-tick";
/** The accounts one tick clears before it erases any account's Project journal. */
export const ACCOUNT_DELETIONS_PER_TICK = 20;

export type AccountResourceBindings = AgentRegionalEnv & {
  GALLERY?: GalleryNamespaceLike;
  COMPONENT_LIBRARY?: GalleryNamespaceLike;
  PROJECTS?: GalleryNamespaceLike;
  PROJECTS_STORE_NAME?: "projects" | "gallery";
  PROJECT_REGION_USERS?: string;
  PROJECT_SYNC_EXPANSION?: string;
  /** Agent sessions, which hold each site's trusted-device directories. */
  AGENT_SESSION?: AgentSessionNamespaceLike;
};

type Job = {
  sequence: number;
  user_id: string;
  arena_account: string | null;
  overseas_done: number;
  cn_done: number;
};

export function deletionRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      value,
    )
  );
}

/** Durable authority record. Only the digest of the browser's receipt is stored. */
export class AccountDeletions {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS account_deletions (
      sequence INTEGER PRIMARY KEY, user_id TEXT UNIQUE NOT NULL,
      receipt_hash TEXT UNIQUE NOT NULL, arena_account TEXT,
      overseas_done INTEGER NOT NULL DEFAULT 0, cn_done INTEGER NOT NULL DEFAULT 0
    )`);
  }

  has(userId: string): boolean {
    return (
      this.sql
        .exec("SELECT 1 FROM account_deletions WHERE user_id=?", userId)
        .toArray().length > 0
    );
  }

  private job(receiptHash: string): Job | undefined {
    return this.sql
      .exec<Job>(
        "SELECT * FROM account_deletions WHERE receipt_hash=?",
        receiptHash,
      )
      .toArray()[0];
  }

  async status(requestId: unknown): Promise<Response | null> {
    if (!deletionRequestId(requestId)) return null;
    return this.statusForHash(requestId, await digest(requestId));
  }

  statusForHash(requestId: string, hash: string): Response | null {
    const row = this.job(hash);
    return row ? this.progress(row, requestId) : null;
  }

  start(
    user: SessionUser,
    requestId: string,
    receiptHash: string,
    retainArenaAccount: boolean,
  ) {
    this.sql.exec(
      "INSERT INTO account_deletions (user_id, receipt_hash, arena_account) VALUES (?,?,?)",
      user.id,
      receiptHash,
      retainArenaAccount ? arenaAccount(user) : null,
    );
    return this.progress(this.job(receiptHash)!, requestId);
  }

  private progress(job: Job, requestId: string): Response {
    const deletion = {
      requestId,
      overseas: job.overseas_done ? "complete" : "pending",
      cn: job.cn_done ? "complete" : "pending",
    };
    return answer({ deletion }, job.overseas_done && job.cn_done ? 200 : 202);
  }

  /** The private region can replay the feed from any earlier stored cursor. */
  feed(body: Record<string, unknown>): Response {
    if (body.acknowledge !== undefined) {
      if (
        !Number.isSafeInteger(body.acknowledge) ||
        Number(body.acknowledge) < 1
      )
        return answer({ error: "invalid-deletion-cursor" }, 400);
      const changed = this.sql
        .exec(
          "UPDATE account_deletions SET cn_done=1 WHERE sequence=? RETURNING sequence",
          body.acknowledge,
        )
        .toArray();
      return changed.length
        ? answer({ acknowledged: body.acknowledge })
        : answer({ error: "unknown-deletion" }, 409);
    }
    if (!Number.isSafeInteger(body.after) || Number(body.after) < 0)
      return answer({ error: "invalid-deletion-cursor" }, 400);
    const latest = this.sql
      .exec<{ sequence: number }>(
        "SELECT COALESCE(MAX(sequence),0) AS sequence FROM account_deletions",
      )
      .one().sequence;
    if (Number(body.after) > latest)
      return answer({ error: "deletion-recovery-required" }, 409);
    const job =
      this.sql
        .exec<{ sequence: number; userId: string }>(
          "SELECT sequence, user_id AS userId FROM account_deletions WHERE sequence>? ORDER BY sequence LIMIT 1",
          body.after,
        )
        .toArray()[0] ?? null;
    return answer({ version: 1, job });
  }

  /**
   * Every waiting account first loses what one pass can remove, so a long
   * Project journal delays only its own account's completion.
   */
  async tick(
    env: AccountResourceBindings & { ARENA?: ArenaService },
    origin: string,
  ): Promise<Response> {
    const jobs = this.sql
      .exec<Job>(
        "SELECT * FROM account_deletions WHERE overseas_done=0 ORDER BY sequence LIMIT ?",
        ACCOUNT_DELETIONS_PER_TICK,
      )
      .toArray();
    if (!jobs.length) return answer({ status: "caught-up" });
    const erasing: Job[] = [];
    let pending = false;
    const finish = async (job: Job) => {
      if (!(await this.finish(env, job, origin))) pending = true;
    };
    for (const job of jobs)
      if (await purgeAccountResources(env, job.user_id, { site: origin }))
        await finish(job);
      else erasing.push(job);
    const budget = deliveryBudget();
    for (const job of erasing)
      if (
        await purgeAccountResources(env, job.user_id, { site: origin, budget })
      )
        await finish(job);
      else pending = true;
    return pending
      ? answer({ status: "retry" }, 503)
      : answer({ status: "sent" });
  }

  private async finish(
    env: { ARENA?: ArenaService },
    job: Job,
    origin: string,
  ): Promise<boolean> {
    if (
      job.arena_account &&
      !(await unlinkArenaVoter(env.ARENA, job.arena_account, origin))
    )
      return false;
    this.sql.exec(
      "UPDATE account_deletions SET overseas_done=1, arena_account=NULL WHERE sequence=?",
      job.sequence,
    );
    return true;
  }
}

/**
 * These targets are bindings, so the browser cannot supply a store or owner.
 * A site's own deletion also forgets the devices the account trusted there.
 * One pass clears everything but a long Project journal, which its store
 * erases a batch at a time; a `budget` repeats that store until it is done.
 */
export async function purgeAccountResources(
  env: AccountResourceBindings,
  userId: string,
  {
    replay = false,
    site,
    budget,
  }: { replay?: boolean; site?: string; budget?: DeliveryBudget } = {},
): Promise<boolean> {
  const gallery = ["gallery", ...GALLERY_SOURCES.map(galleryStoreName)].map(
    (name) => env.GALLERY?.getByName(name),
  );
  const targets = [
    ...gallery,
    env.COMPONENT_LIBRARY?.getByName("components"),
    ...(env.PROJECTS && env.PROJECTS_STORE_NAME !== "gallery"
      ? [env.PROJECTS.getByName(env.PROJECTS_STORE_NAME ?? "projects")]
      : []),
  ];
  // There are more stores than the runtime's simultaneous connection limit.
  const clean = async (target: (typeof targets)[number]) => {
    if (!target) return true;
    try {
      for (;;) {
        const result = await target.fetch("https://resources/retire-account", {
          method: "POST",
          body: JSON.stringify({ userId, ...(replay ? { replay } : {}) }),
        });
        if (result.ok) return true;
        const { complete } = (await result.json()) as { complete?: boolean };
        if (
          complete !== false ||
          !budget ||
          budget.remaining-- <= 0 ||
          Date.now() >= budget.until
        )
          return false;
      }
    } catch {
      return false;
    }
  };
  const first = await Promise.all(targets.slice(0, 4).map(clean));
  const rest = await Promise.all(targets.slice(4).map(clean));
  const devices =
    site === undefined ||
    (await purgeTrustedDevices(env.AGENT_SESSION, site, userId, env));
  return first.every(Boolean) && rest.every(Boolean) && devices;
}
