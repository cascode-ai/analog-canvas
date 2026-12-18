import { AUTH_DISPLAY_NAME_MAX, type SqlStorage } from "./auth-do";
import { validPortfolioHandle } from "../apps/editor/src/page-routes";
import { answer } from "./regional-auth-contract";

export function installPortfolios(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS portfolio_names (
 username TEXT PRIMARY KEY COLLATE NOCASE, actor TEXT
 ) WITHOUT ROWID`);
  sql.exec(`CREATE TABLE IF NOT EXISTS portfolios (
 actor TEXT PRIMARY KEY, username TEXT NOT NULL, details TEXT NOT NULL DEFAULT '{}',
 pins TEXT NOT NULL DEFAULT '[]'
 ) WITHOUT ROWID`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS forget_portfolio AFTER DELETE ON users BEGIN
 DELETE FROM portfolios WHERE actor=OLD.id;
 UPDATE portfolio_names SET actor=NULL WHERE actor=OLD.id;
 END`);
}

const reserved =
  /^(admin|administrator|official|analogcanvas|canvas|cascodeai|support|moderator|root|system|staff|owner|team|gallery|api|auth|deleted|anonymous|contributor|aidesigner\d+|gpt6astra|gpt61sol|claudeopus55)$/u;
function valid(name: string) {
  return (
    validPortfolioHandle(name) &&
    !reserved.test(name.toLowerCase().replace(/[-_]/gu, ""))
  );
}

function validLink(value: string, github: boolean) {
  if (!value) return true;
  if (!/^https:\/\//iu.test(value) || /[\s\\]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      (!github ||
        (url.host === "github.com" &&
          /^\/[a-z0-9-]{1,39}\/?$/iu.test(url.pathname) &&
          !url.search &&
          !url.hash))
    );
  } catch {
    return false;
  }
}

function detailsOf(input: Record<string, unknown>) {
  const limits = { bio: 240, affiliation: 80, website: 250, github: 100 };
  const details: Record<string, string> = {};
  if (
    Object.keys(input).some(
      (k) => k !== "username" && !Object.hasOwn(limits, k),
    )
  )
    return null;
  for (const [key, max] of Object.entries(limits)) {
    const value = input[key] ?? "";
    if (
      typeof value !== "string" ||
      value.length > max ||
      /[\p{Cc}\p{Bidi_Control}<>]/u.test(value)
    )
      return null;
    if (value.trim()) details[key] = value.trim();
  }
  if (
    !validLink(details.website ?? "", false) ||
    !validLink(details.github ?? "", true)
  )
    return null;
  return details;
}

export type Identity = {
  actor: string;
  username: string;
  displayName: string;
  pins: string[];
  details: Record<string, string>;
};
function holder(sql: SqlStorage, name: string) {
  return sql
    .exec<{ actor: string | null }>(
      "SELECT actor FROM portfolio_names WHERE username=?",
      name,
    )
    .toArray()[0]?.actor;
}

// Called synchronously on the account authority, inside one storage transaction.
function identity(sql: SqlStorage, actor: string): Identity | null {
  const row = sql
    .exec<{
      display_name: string;
      email: string | null;
      provider: string;
      username: string | null;
      details: string | null;
      pins: string | null;
    }>(
      `SELECT display_name,email,provider,username,details,pins FROM users LEFT JOIN portfolios ON actor=id
 WHERE id=? AND NOT EXISTS(SELECT 1 FROM account_deletions WHERE user_id=users.id)`,
      actor,
    )
    .toArray()[0];
  if (!row) return null;
  let username = row.username;
  if (!username) {
    // Email and Google sign-in can assign a mailbox prefix as display name.
    const preferred =
      row.provider === "github" ? row.display_name.toLowerCase() : "";
    username = preferred;
    while (!valid(username) || holder(sql, username) !== undefined)
      username = "maker-" + crypto.randomUUID().slice(0, 8);
    sql.exec("INSERT INTO portfolio_names VALUES(?,?)", username, actor);
    sql.exec(
      "INSERT INTO portfolios(actor,username) VALUES(?,?)",
      actor,
      username,
    );
  }
  return {
    actor,
    username,
    displayName:
      row.display_name.includes("@") ||
      row.email
        ?.split("@")[0]
        ?.trim()
        .slice(0, AUTH_DISPLAY_NAME_MAX)
        .toLowerCase() === row.display_name.toLowerCase()
        ? "Contributor"
        : row.display_name,
    details: JSON.parse(row.details ?? "{}"),
    pins: JSON.parse(row.pins ?? "[]"),
  };
}

export function accountPortfolio(
  sql: SqlStorage,
  actor: string,
  input?: Record<string, unknown> | null,
) {
  const profile = identity(sql, actor);
  if (!profile) return answer({ error: "unauthorized" }, 401);
  if (input !== undefined) {
    const details = input && detailsOf(input);
    if (
      !details ||
      typeof input?.username !== "string" ||
      !valid(input.username)
    )
      return answer({ error: "invalid-profile" }, 400);
    const name = input.username.toLowerCase();
    const owner = holder(sql, name);
    if (owner !== undefined && owner !== actor)
      return answer({ error: "username-taken" }, 409);
    sql.exec("INSERT OR IGNORE INTO portfolio_names VALUES(?,?)", name, actor);
    sql.exec(
      "UPDATE portfolios SET username=?,details=? WHERE actor=?",
      name,
      JSON.stringify(details),
      actor,
    );
    profile.username = name;
    profile.details = details;
  }
  return answer({ username: profile.username, ...profile.details });
}
export function lookupPortfolio(
  sql: SqlStorage,
  input: Record<string, unknown> | null,
) {
  if (typeof input?.username === "string") {
    const actor = holder(sql, input.username);
    const profile = actor && identity(sql, actor);
    return answer({ profile: profile || null });
  }
  if (!Array.isArray(input?.actors) || input.actors.length > 100)
    return answer({ error: "invalid-request" }, 400);
  const names: Record<string, string> = Object.create(null);
  for (const actor of input.actors) {
    if (typeof actor !== "string") continue;
    const row = identity(sql, actor);
    if (row) names[actor] = row.username;
  }
  return answer({ names });
}
export function pinPortfolio(
  sql: SqlStorage,
  actor: string,
  id: string,
  pinned: boolean,
  owned: string[],
) {
  const profile = identity(sql, actor);
  if (!profile) return answer({ error: "unauthorized" }, 401);
  if (!owned.includes(id)) return answer({ error: "forbidden" }, 403);
  const pins = profile.pins.filter(
    (key) => owned.includes(key) && (key !== id || pinned),
  );
  if (pinned && !pins.includes(id)) pins.push(id);
  if (pins.length > 6) return answer({ error: "pin-limit" }, 409);
  sql.exec(
    "UPDATE portfolios SET pins=? WHERE actor=?",
    JSON.stringify(pins),
    actor,
  );
  return answer({ pins });
}
