import type { SessionUser, SqlStorage } from "./auth-do";

export class SiteOwners {
  constructor(
    private readonly sql: SqlStorage,
    private readonly founders: readonly string[],
  ) {
    sql.exec(`CREATE TABLE IF NOT EXISTS site_owner_changes (
      sequence INTEGER PRIMARY KEY, reference TEXT NOT NULL UNIQUE,
      actor TEXT NOT NULL, subject TEXT NOT NULL, action TEXT NOT NULL,
      decided_at TEXT NOT NULL, outcome TEXT NOT NULL
    )`);
    sql.exec(
      "CREATE INDEX IF NOT EXISTS site_owner_history ON site_owner_changes(subject, sequence)",
    );
  }

  includes(id: string): boolean {
    const latest = this.sql
      .exec<{ action: string }>(
        "SELECT action FROM site_owner_changes WHERE subject=? AND outcome='applied' ORDER BY sequence DESC LIMIT 1",
        id,
      )
      .toArray()[0];
    return latest
      ? latest.action === "grant" || latest.action === "recover"
      : this.founders.includes(id);
  }

  receipt(reference: unknown) {
    if (typeof reference !== "string") return null;
    return (
      this.sql
        .exec(
          "SELECT reference,actor,subject,action,decided_at AS decidedAt,outcome FROM site_owner_changes WHERE reference=?",
          reference,
        )
        .toArray()[0] ?? null
    );
  }

  // Called inside the authority's synchronous transaction after browser authentication.
  decide(
    user: SessionUser,
    body: Record<string, unknown> | null,
    approval: string | undefined,
    now: Date,
  ) {
    const decision = approvedChange(approval, body, user, now.getTime());
    if (!decision) return 403;
    const { actor, subject, action, reference } = decision;
    if (this.receipt(reference)) return 409;
    const human =
      this.sql
        .exec(
          `SELECT 1 FROM users WHERE id=? AND provider IN ('email','google','github')
       AND NOT EXISTS (SELECT 1 FROM account_deletions WHERE user_id=users.id)`,
          subject,
        )
        .toArray().length > 0;
    const allowed =
      human &&
      actor !== subject &&
      (action === "recover" || this.includes(actor)) &&
      this.includes(subject) === (action === "revoke");
    this.sql.exec(
      "INSERT INTO site_owner_changes(reference,actor,subject,action,decided_at,outcome) VALUES(?,?,?,?,?,?)",
      reference,
      actor,
      subject,
      action,
      now.toISOString(),
      allowed ? "applied" : "rejected",
    );
    return allowed ? 200 : 409;
  }
}

function approvedChange(
  secret: string | undefined,
  body: Record<string, unknown> | null,
  user: SessionUser,
  now: number,
) {
  if (
    !secret ||
    !body ||
    user.seat ||
    user.switchedFrom ||
    Object.keys(body).length !== 4
  )
    return null;
  const { actor, subject, action, reference } = body;
  if (
    actor !== user.id ||
    typeof subject !== "string" ||
    subject.length > 128 ||
    !subject ||
    typeof reference !== "string" ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(reference) ||
    (action !== "grant" && action !== "revoke" && action !== "recover")
  )
    return null;
  try {
    const config = JSON.parse(secret);
    if (
      Object.keys(config).length !== 5 ||
      config.actor !== actor ||
      config.subject !== subject ||
      config.reference !== reference ||
      config.action !== action ||
      !Number.isSafeInteger(config.expiresAt) ||
      config.expiresAt <= now ||
      config.expiresAt > now + 900000
    )
      return null;
    return { actor, subject, action, reference };
  } catch {
    return null;
  }
}
