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
  const columns = sql
    .exec<{ name: string }>("PRAGMA table_info(portfolios)")
    .toArray();
  for (const [name, value] of [
    ["visible", 1],
    ["traffic", 1],
    ["shared", 0],
    ["version", 0],
  ] as const)
    if (!columns.some((c) => c.name === name))
      sql.exec(
        `ALTER TABLE portfolios ADD COLUMN ${name} INTEGER NOT NULL DEFAULT ${value}`,
      );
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
      (k) =>
        !["username", "visible", "traffic", "version", "account"].includes(k) &&
        !Object.hasOwn(limits, k),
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
  visible: boolean;
  traffic: boolean;
  human: boolean;
  firstShare: boolean;
  version: number;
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

function displayName(row: { display_name: string; email: string | null }) {
  return row.display_name.includes("@") ||
    row.email
      ?.split("@")[0]
      ?.trim()
      .slice(0, AUTH_DISPLAY_NAME_MAX)
      .toLowerCase() === row.display_name.toLowerCase()
    ? "Contributor"
    : row.display_name;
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
      visible: number | null;
      traffic: number | null;
      shared: number | null;
      version: number | null;
      pins: string | null;
    }>(
      `SELECT display_name,email,provider,username,details,pins,visible,traffic,shared,version FROM users LEFT JOIN portfolios ON actor=id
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
    displayName: displayName(row),
    details: JSON.parse(row.details ?? "{}"),
    visible: row.visible !== 0,
    human: row.provider !== "ai",
    traffic:
      row.provider !== "ai" && (row.username === null || row.traffic === 1),
    firstShare: !row.shared,
    version: row.version ?? 0,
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
  const respond = () =>
    answer({
      username: profile.username,
      ...profile.details,
      visible: profile.visible,
      traffic: profile.traffic,
      firstShare: profile.firstShare,
      version: profile.version,
    });
  if (
    input &&
    ("share" in input ||
      "account" in input ||
      "visible" in input ||
      "traffic" in input) &&
    input.account !== actor
  )
    return answer({ error: "account-changed" }, 403);
  if (input && "share" in input) {
    if (input.share === "complete") {
      sql.exec("UPDATE portfolios SET shared=1 WHERE actor=?", actor);
      profile.firstShare = false;
      return respond();
    }
    if (input.share !== "prepare" || typeof input.visible !== "boolean")
      return answer({ error: "invalid-profile" }, 400);
    if (!profile.firstShare || input.version !== profile.version)
      return answer({ error: "preference-changed" }, 409);
    sql.exec(
      "UPDATE portfolios SET visible=?,version=version+1 WHERE actor=?",
      Number(input.visible),
      actor,
    );
    profile.visible = input.visible;
    profile.version++;
    return respond();
  }
  if (input !== undefined) {
    if (
      input &&
      ("version" in input || "account" in input) &&
      input.version !== profile.version
    )
      return answer({ error: "preference-changed" }, 409);
    if (input && "traffic" in input) {
      if (typeof input.traffic !== "boolean")
        return answer({ error: "invalid-profile" }, 400);
      profile.traffic = input.traffic;
    }
    if (input && "visible" in input) {
      if (typeof input.visible !== "boolean")
        return answer({ error: "invalid-profile" }, 400);
      profile.visible = input.visible;
    }
    profile.version++;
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
      "UPDATE portfolios SET username=?,details=?,visible=?,traffic=?,version=? WHERE actor=?",
      name,
      JSON.stringify(details),
      Number(profile.visible),
      Number(profile.traffic),
      profile.version,
      actor,
    );
    profile.username = name;
    profile.details = details;
  }
  return respond();
}
export function canReadTraffic(profile: Identity, viewer: unknown) {
  return (
    profile.human === true &&
    (viewer === profile.actor || (profile.visible && profile.traffic === true))
  );
}

export const portfolioBatchSize = 100;

export function lookupPortfolio(
  sql: SqlStorage,
  input: Record<string, unknown> | null,
) {
  if (typeof input?.username === "string") {
    const actor = holder(sql, input.username);
    const profile = actor && identity(sql, actor);
    if (!profile || (!profile.visible && input.viewer !== actor))
      return answer({ profile: null });
    return answer({ profile });
  }
  if (!Array.isArray(input?.actors) || input.actors.length > portfolioBatchSize)
    return answer({ error: "invalid-request" }, 400);
  if (input.directory) {
    const people = sql
      .exec<{
        id: string;
        display_name: string;
        email: string | null;
        username: string | null;
        provider: string;
      }>(
        `
      SELECT id,display_name,email,username,provider FROM users LEFT JOIN portfolios ON actor=id
      WHERE id IN (SELECT value FROM json_each(?)) AND COALESCE(visible,1)=1
      AND NOT EXISTS(SELECT 1 FROM account_deletions WHERE user_id=users.id)`,
        JSON.stringify(input.actors),
      )
      .toArray();
    return answer({
      people: people.flatMap((row) => {
        const username = row.username ?? identity(sql, row.id)?.username;
        return username
          ? [
              {
                actor: row.id,
                username,
                displayName: displayName(row),
                ai: row.provider === "ai",
              },
            ]
          : [];
      }),
    });
  }
  const names: Record<string, string> = Object.create(null);
  const traffic: string[] = [];
  for (const actor of input.actors) {
    if (typeof actor !== "string") continue;
    const row = identity(sql, actor);
    if (row?.visible) names[actor] = row.username;
    if (row && input.cards && canReadTraffic(row, input.viewer))
      traffic.push(actor);
  }
  return answer({ names, ...(input.cards ? { traffic } : {}) });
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
