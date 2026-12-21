import { addressNetwork } from "./agent-session-limits";
import { sameOrigin } from "./same-origin";
import { SiteOwners } from "./site-owner";
import type { AgentRegionalEnv } from "./agent-regional-routing";
import {
  deliverRejection,
  type RejectionProviderBody,
} from "./rejection-delivery";
// Gallery accounts and sign-in (roadmap phase G2), dark-shipped.
//
// One AuthDO singleton owns users and sessions behind `/api/auth/*`:
// GitHub OAuth, Google OAuth, and emailed sign-in codes — any one credential
// signs a user in, no passwords ever exist. AI accounts ("seats", listed in
// AI_SEATS) are the super-admin's, for Agents to publish under: they have
// no email or identity of their own, and only a signed-in super-admin
// switches a browser to one. Each provider stays invisible
// until its secrets are configured. The browser holds a random session
// token in an HttpOnly cookie; the database stores only SHA-256 hashes of
// session tokens and sign-in codes, so a copied database cannot impersonate
// anyone. Super-admin is computed per request from the union of the
// `ADMIN_EMAILS` and additive `ADMIN_EMAILS_EXTRA` secrets
// (comma-separated, case-insensitive) — rotating either needs no re-login.
// Provider HTTP calls go through an injectable fetch seam so
// tests never touch the network.

import {
  arenaAccount,
  unlinkArenaVoter,
  type ArenaService,
} from "./arena-account";
import {
  ACCOUNT_DELETION_TICK,
  AccountDeletions,
  deletionRequestId,
  purgeAccountResources,
} from "./account-deletions";
import {
  MAX_DEVICE_ACCOUNTS,
  purgeTrustedDevices,
} from "./agent-device-directory";
import { whoamiAnswer, type CredentialFacts } from "./whoami";
import type { AgentSessionNamespaceLike } from "./agent-session-runtime";
import {
  coordinatesProjectDeletion,
  includesProjectOwner,
} from "./project-region-scope";
import { isBoardPagePath } from "./board-paths";
import { SITE_USAGE_CONTACT } from "../apps/editor/src/usage-policy-note";
import {
  accountPortfolio,
  installPortfolios,
  lookupPortfolio,
  pinPortfolio,
} from "./portfolio-identity";
import { readBody as readPortfolioBody } from "./regional-auth-contract";
import { RegionalAuthority } from "./regional-auth-authority";
import {
  regionalArenaUser,
  REGIONAL_ARENA_CAPABILITY,
} from "./regional-arena-auth";
import {
  ProfileBylines,
  applyProfileByline,
  PROFILE_BYLINE_TICK,
} from "./profile-bylines";
import {
  digest,
  isRegionalAuthorityBrowserRoute,
  readBody,
  regionalConfig,
  REGIONAL_PREFIX,
  REGIONAL_SESSION_COOKIE,
  setCookie,
  type RegionalConfig,
} from "./regional-auth-contract";
import {
  rejectionNotice,
  type RejectionAuthor,
} from "./gallery-rejection-notice";
import {
  ARENA_ORIGIN,
  CANVAS_HOST,
  SCHEMATIC_ARENA_PATH,
  isArenaPagePath,
} from "./arena-paths";

/** Only configured transport aliases may be interpreted as the browser origin. */
function canonicalAuthorityRequest(
  request: Request,
  config: RegionalConfig,
): Request | null {
  const url = new URL(request.url);
  if (url.origin !== config.transportOrigin || url.origin === config.origin)
    return request;
  const rpc =
    request.method === "POST" &&
    [
      "exchange",
      "renew",
      "revoke",
      "identities",
      "account",
      "owner-token",
      "device-token",
      "security",
      "providers",
      "deletions",
      "bylines",
      "owner-action-authorize",
      "action-authorize",
      "action-verify",
    ].some((action) => url.pathname === REGIONAL_PREFIX + action);
  if (!rpc && !isRegionalAuthorityBrowserRoute(request.method, url.pathname))
    return null;
  return new Request(
    new URL(url.pathname + url.search, config.origin),
    request,
  );
}

export const AUTH_SESSION_COOKIE = "icm_session";
export const AUTH_STATE_COOKIE = "icm_oauth_state";
/** AnalogArena's host's half of a sign-in handoff: the browser it began in. */
export const AUTH_HANDOFF_COOKIE = "icm_handoff";
export const AUTH_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
/** How long an emailed sign-in code works. */
const AUTH_LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
/** How long a sign-in handoff's one-time code lasts: one redirect, and then some. */
export const AUTH_HANDOFF_TTL_MS = 60 * 1000;
/** Wrong guesses one code takes before it stops working. */
export const AUTH_LOGIN_CODE_ATTEMPTS = 5;
export const AUTH_EMAIL_DAILY_LIMIT = 5;
/**
 * Codes one client network may ask for in a UTC day. The China region's
 * visitors all count as its host's, and an office or campus shares one too;
 * each email address keeps its own, smaller limit.
 */
export const AUTH_EMAIL_IP_DAILY_LIMIT = 200;
export const AUTH_DISPLAY_NAME_MAX = 40;
/** The provider of AI accounts, which nothing signs in to directly. */
export const AI_ACCOUNT_PROVIDER = "ai";
/**
 * The AI accounts. Each is made the first time AuthDO starts with it here,
 * or, for an account an Agent already published under, converted in place:
 * its id, sessions and Gallery entries stay, and the email and provider
 * identity it held are released to their owner. Its display name is the
 * model's official name, kept here: AuthDO and GalleryDO restore it, byline
 * included, whenever they start. A new seat is a new line; seats are never
 * renumbered or reused.
 */
export const AI_SEATS: readonly {
  seat: string;
  userId: string;
  displayName: string;
  /** The name an Agent's account published under before it became one. */
  formerName?: string;
}[] = [
  // Published through a person's Google identity until now.
  {
    seat: "ai-designer-1",
    userId: "b183aa15-078d-4476-be33-93c34f4bd95c",
    displayName: "Claude Opus 5.5",
    formerName: "Opus 5.5",
  },
  // Published through a person's email identity until now.
  {
    seat: "ai-designer-2",
    userId: "f7f7789a-47df-4cd3-a384-232381f36c64",
    displayName: "GPT-6 Astra",
    formerName: "GPT-6-Astra",
  },
  // New on 2026-10-08; it had been publishing through GPT-6 Astra's account.
  {
    seat: "ai-designer-3",
    userId: "6ac307cd-655d-4f06-bf8d-bc5975ebf6a6",
    displayName: "GPT-6.1 Sol",
  },
];
/**
 * Original access before the first applied change for each account.
 * Site Owners open the account page's Data tab and the numbers behind it;
 * other administrators do not, nor does an AI account a browser was
 * switched to. Listed by account ID, never by address.
 */
export const OWNER_ACCOUNT_IDS: readonly string[] = [
  "01933810-6668-4d6b-86cd-62f91a5b1686", // Google
  "60334273-e419-4469-a756-7a557af16029", // GitHub
];
/** The super-admin's own session, kept while the browser is an AI account. */
export const AUTH_OWNER_COOKIE = "icm_owner_session";
/** How an Owner token (#1769) begins, so a leaked one is recognisable. */
export const OWNER_TOKEN_PREFIX = "acot_";
const OWNER_TOKEN_LABEL_MAX = 80;
/** The terms an API token is minted with (#2831), in days; `never` has none. */
export const API_TOKEN_TERMS = {
  "30d": 30,
  "90d": 90,
  "1y": 365,
  never: null,
} as const satisfies Record<string, number | null>;
export type ApiTokenTerm = keyof typeof API_TOKEN_TERMS;
const API_TOKEN_DEFAULT_TERM: ApiTokenTerm = "90d";
/** A token's last use is written at most this often (#2689). */
const API_TOKEN_USE_INTERVAL_MS = 60 * 60 * 1000;
/** A remembered device's token lasts an hour (#2832). */
const DEVICE_TOKEN_TERM_MS = 60 * 60 * 1000;
/** Expired device tokens are dropped a day after their term. */
const DEVICE_TOKEN_KEEP_MS = 24 * 60 * 60 * 1000;
const DEVICE_ID = /^[a-f0-9]{64}$/u;

/** An API token's account and facts, or that its term has ended. */
export type ApiTokenLookup =
  { user: SessionUser; credential: CredentialFacts } | { expired: true } | null;

const TOKENZHANG_DISPLAY_NAME_MIGRATION =
  "2026-08-26-tokenzhang-to-zhishuai-zhang";
const TOKENZHANG_DISPLAY_NAME = "Zhishuai Zhang";
const MAGIC_LI_DISPLAY_NAME_MIGRATION = "2026-09-19-gallery-owner-to-magic-li";
const MAGIC_LI_USER_ID = "2cf8ed78-a15d-4a24-8020-74dca560a897";
const MAGIC_LI_DISPLAY_NAME = "Magic Li";

type SqlResult<T> = {
  toArray(): T[];
  one(): T;
};

export type SqlStorage = {
  exec<T>(query: string, ...bindings: unknown[]): SqlResult<T>;
};

type DurableObjectStateLike = {
  storage: {
    sql: SqlStorage;
    transactionSync<T>(callback: () => T): T;
  };
};

export type AuthNamespaceLike = {
  getByName(name: string): {
    fetch(input: Request | string, init?: RequestInit): Promise<Response>;
  };
};

export type GalleryBylineNamespaceLike = {
  getByName(name: string): {
    fetch(input: Request | string, init?: RequestInit): Promise<Response>;
  };
};

export type AuthEnv = AgentRegionalEnv & {
  AUTH: AuthNamespaceLike;
  /** Present in the deployed Worker; omitted only by isolated Auth tests. */
  GALLERY?: GalleryBylineNamespaceLike;
  /** The shared component library, which account deletion also clears. */
  COMPONENT_LIBRARY?: GalleryBylineNamespaceLike;
  /**
   * The service binding to AnalogArena (`analog-arena`), which Production
   * alone holds: the Worker forwards Arena's paths to it, and account
   * deletion asks it to unlink the account from its Voter.
   */
  ARENA?: ArenaService;
  /** Agent sessions, whose trusted-device directories account deletion clears. */
  AGENT_SESSION?: AgentSessionNamespaceLike;
  GH_OAUTH_CLIENT_ID?: string;
  GH_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  RESEND_API_KEY?: string;
  AUTH_EMAIL_FROM?: string;
  ADMIN_EMAILS?: string;
  ADMIN_EMAILS_EXTRA?: string;
  SITE_OWNER_APPROVAL?: string;
  /** Opt-in authority/client origins and a scoped exchange secret. */
  AUTH_REGIONAL_AUTHORITY?: string;
  PROJECT_REGION_USERS?: string;
  PROJECT_SYNC_EXPANSION?: string;
};

export interface SessionUser {
  id: string;
  displayName: string;
  email: string | null;
  provider: string;
  /** "user" or "moderator" (appointed by the super-admin). */
  role: string;
  isAdmin: boolean;
  /** An AI account's seat, such as ai-designer-1. */
  seat?: string;
  /** Current site Owner, independent of Admin. */
  isOwner?: true;
  /**
   * The super-admin who switched this browser to the AI account it is
   * signed in as, and can switch it back. Regional projections retain its ID.
   */
  switchedFrom?: { id?: string; displayName: string };
}

interface UserRow {
  id: string;
  provider: string;
  provider_id: string;
  email: string | null;
  display_name: string;
  role: string;
  created_at: string;
}

function enabledProviders(env: AuthEnv): {
  github: boolean;
  google: boolean;
  email: boolean;
} {
  return {
    github: Boolean(env.GH_OAUTH_CLIENT_ID && env.GH_OAUTH_CLIENT_SECRET),
    google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    email: Boolean(env.RESEND_API_KEY),
  };
}

function adminEmails(env: AuthEnv): string[] {
  return [env.ADMIN_EMAILS, env.ADMIN_EMAILS_EXTRA]
    .filter((value): value is string => typeof value === "string")
    .join(",")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email.length > 0);
}

function parseCookies(header: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return cookies;
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** An Owner token or read key: its prefix and 32 random bytes, base64url. */
function randomPrefixedToken(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const base64 = btoa(String.fromCharCode(...bytes));
  return `${prefix}${base64.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "")}`;
}

/** Six random digits, every code equally likely (rejection sampling). */
function randomCode(): string {
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const value = new Uint32Array(1);
  do crypto.getRandomValues(value);
  while (value[0]! >= limit);
  return String(value[0]! % 1_000_000).padStart(6, "0");
}

/** Equal-length hex digests compared without an early exit. */
function sameDigest(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1)
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function sessionCookie(token: string, secure: boolean, maxAge: number): string {
  return (
    `${AUTH_SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; ` +
    `Max-Age=${maxAge}${secure ? "; Secure" : ""}`
  );
}

/** The super-admin's session kept while switched; only auth routes see it. */
function ownerCookie(token: string, secure: boolean, maxAge: number): string {
  return (
    `${AUTH_OWNER_COOKIE}=${token}; Path=/api/auth; HttpOnly; SameSite=Lax; ` +
    `Max-Age=${maxAge}${secure ? "; Secure" : ""}`
  );
}

function handoffCookie(value: string, secure: boolean, maxAge: number): string {
  return (
    `${AUTH_HANDOFF_COOKIE}=${value}; Path=/api/auth/handoff; HttpOnly; ` +
    `SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`
  );
}

function stateCookie(value: string, secure: boolean, maxAge: number): string {
  return (
    `${AUTH_STATE_COOKIE}=${value}; Path=/api/auth; HttpOnly; ` +
    `SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`
  );
}

/** The credential in `Authorization: Bearer <credential>`, if any. */
function bearerOf(request: Request): string | null {
  return (
    /^Bearer (\S+)$/u.exec(request.headers.get("Authorization") ?? "")?.[1] ??
    null
  );
}

function normalizedEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length === 0 || email.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function failedRedirect(origin: string, secure: boolean): Response {
  const response = redirect(`${origin}/?auth=failed`);
  response.headers.append("Set-Cookie", stateCookie("", secure, 0));
  return response;
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

/**
 * Where a GitHub or Google sign-in comes back to: a page of AnalogArena
 * (/arena or below it, on this origin) when it asked for one, and `/` for
 * anything else, as before (docs/specs/analog-arena.md#sign-in-return).
 */
function signInReturnPath(
  requested: string | null,
  origin: string,
  regional = false,
): string {
  // A sign-in started on AnalogArena's host asks to be handed back there.
  if (requested?.startsWith(`${ARENA_ORIGIN}/`))
    return arenaPageAddress(requested) ?? "/";
  if (!requested?.startsWith("/")) return "/";
  let url: URL;
  try {
    url = new URL(requested, origin);
  } catch {
    return "/";
  }
  return url.origin === origin &&
    (isArenaPagePath(url.pathname) ||
      isBoardPagePath(url.pathname) ||
      (regional && url.pathname === REGIONAL_PREFIX + "authorize"))
    ? url.pathname + url.search
    : "/";
}

/**
 * `requested` as the full address of a Schematic Arena page on AnalogArena's
 * host, normalized, its query kept; null for anything else.
 */
function arenaPageAddress(requested: string | null): string | null {
  if (!requested?.startsWith(`${ARENA_ORIGIN}/`)) return null;
  let url: URL;
  try {
    url = new URL(requested);
  } catch {
    return null;
  }
  return url.origin === ARENA_ORIGIN && isArenaPagePath(url.pathname)
    ? url.origin + url.pathname + url.search
    : null;
}

/**
 * The page path a handoff on `url`'s host lands on: `requested` when it is
 * a Schematic Arena page there, query kept, and /schematic otherwise.
 */
function arenaLanding(url: URL, requested: string | null): string {
  if (!requested?.startsWith("/")) return SCHEMATIC_ARENA_PATH;
  let target: URL;
  try {
    target = new URL(requested, url.origin);
  } catch {
    return SCHEMATIC_ARENA_PATH;
  }
  return target.origin === url.origin && isArenaPagePath(target.pathname)
    ? target.pathname + target.search
    : SCHEMATIC_ARENA_PATH;
}

/** Where a handoff to the Schematic Arena page `page` begins. */
function handoffBeginning(page: URL): string {
  return (
    `${ARENA_ORIGIN}/api/auth/handoff/begin?` +
    new URLSearchParams({ return: page.pathname + page.search }).toString()
  );
}

/** A redirect that leaves no address behind it: the next page sees no referrer. */
function handoffRedirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

function noStoreJson(payload: unknown, status = 200): Response {
  return Response.json(payload, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

/**
 * Users, sessions, and the whole `/api/auth/*` surface. The worker entry
 * forwards those requests verbatim; `/internal/session-user` and
 * `/internal/owner-token-user` are the operations other modules (the
 * gallery) call through the binding, never reachable publicly because only
 * `/api/auth/*` is forwarded.
 */
export class AuthDO {
  private readonly sql: SqlStorage;
  private readonly owners: SiteOwners;
  private readonly deletingUsers = new Set<string>();
  private regionalAuthority?: RegionalAuthority;
  private readonly deletions: AccountDeletions;
  private readonly regional: RegionalConfig | null;
  private readonly profileBylines?: ProfileBylines;
  private readonly regionalAccountRequests = new WeakMap<
    Request,
    SessionUser
  >();
  /**
   * Provider/network seam; tests replace it. The arrow wrapper is
   * load-bearing: assigning the global `fetch` itself and invoking it as
   * `this.fetchLike(...)` rebinds `this` to the DO instance, which the
   * Workers runtime rejects with "Illegal invocation" (Node's fetch does
   * not care, so unit tests cannot catch the unwrapped form).
   */
  fetchLike: typeof fetch = (input, init) => fetch(input, init);
  /** Clock seam; tests replace it. */
  now: () => Date = () => new Date();

  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly env: AuthEnv,
  ) {
    this.sql = state.storage.sql;
    this.regional = regionalConfig(env.AUTH_REGIONAL_AUTHORITY);
    this.deletions = new AccountDeletions(this.sql);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        email TEXT,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        created_at TEXT NOT NULL,
        UNIQUE (provider, provider_id)
      ) WITHOUT ROWID
    `);
    try {
      // Additive upgrade for databases created before roles existed.
      this.sql.exec(
        "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'",
      );
    } catch {
      // Column already present.
    }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS data_migrations (
        id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      ) WITHOUT ROWID
    `);
    state.storage.transactionSync(() => {
      const applied = this.sql
        .exec<{ id: string }>(
          "SELECT id FROM data_migrations WHERE id = ?",
          TOKENZHANG_DISPLAY_NAME_MIGRATION,
        )
        .toArray();
      if (applied.length > 0) return;
      // One production account was initially named from its GitHub login.
      // Change only that legacy spelling; the marker preserves any later
      // display-name choice made by the account holder.
      this.sql.exec(
        `UPDATE users SET display_name = ?
         WHERE LOWER(REPLACE(TRIM(display_name), ' ', '')) = 'tokenzhang'`,
        TOKENZHANG_DISPLAY_NAME,
      );
      this.sql.exec(
        "INSERT INTO data_migrations(id, applied_at) VALUES (?, ?)",
        TOKENZHANG_DISPLAY_NAME_MIGRATION,
        new Date().toISOString(),
      );
    });
    state.storage.transactionSync(() => {
      const applied = this.sql
        .exec<{ id: string }>(
          "SELECT id FROM data_migrations WHERE id = ?",
          MAGIC_LI_DISPLAY_NAME_MIGRATION,
        )
        .toArray();
      if (applied.length > 0) return;
      // This identity owns the legacy Gallery byline migrated alongside this
      // account change. Updating the account keeps future submissions under
      // the same public name; the marker preserves later profile choices.
      this.sql.exec(
        "UPDATE users SET display_name = ? WHERE id = ?",
        MAGIC_LI_DISPLAY_NAME,
        MAGIC_LI_USER_ID,
      );
      this.sql.exec(
        "INSERT INTO data_migrations(id, applied_at) VALUES (?, ?)",
        MAGIC_LI_DISPLAY_NAME_MIGRATION,
        new Date().toISOString(),
      );
    });
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      ) WITHOUT ROWID
    `);
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at)",
    );
    // Emailed links gave way to codes typed into the asking browser; the
    // links' short-lived tokens have no further use.
    this.sql.exec("DROP TABLE IF EXISTS login_tokens");
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS login_codes (
        email TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        attempts INTEGER NOT NULL
      ) WITHOUT ROWID
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS login_rates (
        day TEXT NOT NULL,
        email_hash TEXT NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (day, email_hash)
      ) WITHOUT ROWID
    `);
    // One-time codes that hand a sign-in on to AnalogArena's host
    // (docs/specs/analog-arena.md#sign-in-handoff).
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS arena_handoffs (
        code_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        binding_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL
      ) WITHOUT ROWID
    `);
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_arena_handoffs_expires_at ON arena_handoffs(expires_at)",
    );
    // API tokens (#1769): a bearer per machine. Any account's edits the
    // selection board; only the Owner's also opens the dataset imports. A
    // token minted before terms (#2831) keeps a null expiry: it never expires.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS owner_tokens (
        token_hash TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        expires_at TEXT,
        source TEXT NOT NULL DEFAULT 'api',
        device_id TEXT
      ) WITHOUT ROWID
    `);
    for (const column of [
      "expires_at TEXT",
      "source TEXT NOT NULL DEFAULT 'api'",
      "device_id TEXT",
    ])
      try {
        this.sql.exec(`ALTER TABLE owner_tokens ADD COLUMN ${column}`);
      } catch {
        // Column already present.
      }
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_owner_tokens_user_id ON owner_tokens(user_id)",
    );
    // Gallery reads are public: the read keys that stood in for a session
    // are gone.
    this.sql.exec("DROP TABLE IF EXISTS read_keys");
    // Gallery account blocks and their trap reads are retired: nothing
    // refuses an account's writes for how it read.
    this.sql.exec("DROP TABLE IF EXISTS account_blocks");
    this.sql.exec("DROP TABLE IF EXISTS trap_reads");
    this.ensureAiSeats(state);
    this.owners = new SiteOwners(this.sql, OWNER_ACCOUNT_IDS);
    installPortfolios(this.sql);
    if (this.regional) {
      const bylines = new ProfileBylines(this.sql);
      this.profileBylines = bylines;
      state.storage.transactionSync(() => bylines.seed());
    }
  }

  async fetch(request: Request): Promise<Response> {
    const regional = this.regional;
    if (regional) {
      const canonical = canonicalAuthorityRequest(request, regional);
      if (!canonical) return noStoreJson({ error: "not-found" }, 404);
      request = canonical;
    }
    const url = new URL(request.url);
    if (
      url.origin === "https://auth" &&
      url.pathname === "/internal/portfolio" &&
      request.method === "POST"
    ) {
      const input = await readPortfolioBody(request);
      return this.state.storage.transactionSync(() =>
        lookupPortfolio(this.sql, input),
      );
    }
    const actionRpc =
      url.origin === "https://auth" &&
      request.method === "POST" &&
      [
        "/internal/resource-action-authorize",
        "/internal/resource-action-verify",
      ].includes(url.pathname);
    if (url.pathname.startsWith(REGIONAL_PREFIX) || actionRpc) {
      const config = regional;
      if (!config) return noStoreJson({ error: "not-found" }, 404);
      this.regionalAuthority ??= new RegionalAuthority(
        this.sql,
        config,
        (hash) => this.sessionUserByHash(hash),
        () => this.now().getTime(),
        enabledProviders(this.env),
        (id) => {
          const row = this.sql
            .exec<UserRow>("SELECT * FROM users WHERE id = ?", id)
            .toArray()[0];
          return row ? this.publicUser(row) : null;
        },
        async (request, user) => {
          this.regionalAccountRequests.set(request, user);
          try {
            return await this.fetch(request);
          } finally {
            this.regionalAccountRequests.delete(request);
          }
        },
        (token) => this.apiToken(token),
        (method, body) => this.deviceToken(method, body),
        (request) => this.fetch(request),
        this.deletions,
        this.profileBylines,
      );
      if (actionRpc) {
        if (url.pathname === "/internal/resource-action-authorize")
          return this.regionalAuthority.authorizeSourceAction(request);
        return this.regionalAuthority.verifyAction(await request.json());
      }
      return this.regionalAuthority.fetch(request);
    }
    if (
      url.origin === "https://auth" &&
      url.pathname === PROFILE_BYLINE_TICK &&
      request.method === "POST"
    )
      return this.profileBylines && this.env.GALLERY
        ? this.profileBylines.tick(this.env.GALLERY)
        : noStoreJson({ error: "byline-unavailable" }, 503);
    if (
      url.origin === "https://auth" &&
      url.pathname === ACCOUNT_DELETION_TICK &&
      request.method === "POST"
    ) {
      const deletion = await this.deletions.tick(
        this.env,
        regional?.origin ?? `https://${CANVAS_HOST}`,
      );
      const bylines = await this.profileBylines?.tick(this.env.GALLERY);
      return bylines && !bylines.ok ? bylines : deletion;
    }
    if (url.pathname === "/internal/session-user") {
      return noStoreJson({ user: await this.sessionUser(request) });
    }
    if (url.pathname === "/internal/device-token")
      return this.deviceToken(
        request.method,
        await request.json().catch(() => null),
      );
    if (url.pathname === "/internal/owner-token-user") {
      const found = await this.apiToken(bearerOf(request) ?? "");
      return found && "expired" in found
        ? noStoreJson({ user: null, error: "token-expired" }, 401)
        : noStoreJson({ user: found?.user ?? null });
    }
    if (
      url.pathname === "/internal/gallery-rejection" &&
      request.method === "POST"
    )
      return noStoreJson({ sent: await this.sendRejectionNotice(request) });
    if (!url.pathname.startsWith("/api/auth/")) {
      return Response.json({ error: "not-found" }, { status: 404 });
    }
    const route = url.pathname.slice("/api/auth/".length).replace(/\/+$/u, "");
    const method = request.method;
    if (route === "providers" && method === "GET") {
      return noStoreJson({
        ...enabledProviders(this.env),
        ...(regional?.accountDeletion === true &&
        this.canCoordinateDeletion(await this.sessionUser(request))
          ? { accountDeletion: true }
          : {}),
      });
    }
    if (route === "me" && method === "GET") {
      return noStoreJson({
        user: await this.me(request),
      });
    }
    if (route === "whoami" && method === "GET") {
      return this.whoami(request, url);
    }
    if (route === "handoff" && method === "GET") {
      return this.handoffStart(request, url);
    }
    if (route === "handoff/begin" && method === "GET") {
      return this.handoffBegin(url);
    }
    if (route === "handoff/complete" && method === "GET") {
      return this.handoffComplete(request, url);
    }
    if (route === "admin/stats" && method === "GET") {
      const caller = await this.superAdmin(request);
      if (caller instanceof Response) return caller;
      const row = this.sql
        // People's accounts; the AI accounts are the super-admin's own.
        .exec<{ registeredAccounts: number }>(
          "SELECT COUNT(*) AS registeredAccounts FROM users WHERE provider <> ?",
          AI_ACCOUNT_PROVIDER,
        )
        .one();
      return noStoreJson({
        registeredAccounts: Number(row.registeredAccounts),
      });
    }
    if (route === "github/start" && method === "GET") {
      return this.oauthStart(url, "github");
    }
    if (route === "github/callback" && method === "GET") {
      return this.githubCallback(request, url);
    }
    if (route === "google/start" && method === "GET") {
      return this.oauthStart(url, "google");
    }
    if (route === "google/callback" && method === "GET") {
      return this.googleCallback(request, url);
    }
    if (route === "email/start" && method === "POST") {
      return this.emailStart(request);
    }
    if (route === "email/verify" && method === "POST") {
      return this.emailVerify(request, url);
    }
    if (route === "logout" && method === "POST") {
      return this.logout(request, url);
    }
    if (route === "portfolio" && (method === "GET" || method === "POST")) {
      if (method === "POST" && !sameOrigin(request))
        return noStoreJson({ error: "forbidden" }, 403);
      const input =
        method === "POST" ? await readPortfolioBody(request) : undefined;
      const user = await this.sessionUser(request);
      if (!user) return noStoreJson({ error: "unauthorized" }, 401);
      if (input && "pinned" in input) {
        const { id, pinned } = input;
        if (
          typeof id !== "string" ||
          typeof pinned !== "boolean" ||
          Object.keys(input).length !== 2
        )
          return noStoreJson({ error: "invalid-pin" }, 400);
        const result = await this.env.GALLERY?.getByName("gallery").fetch(
          "https://gallery/portfolio-owned",
          { method: "POST", body: JSON.stringify({ actor: user.id }) },
        );
        if (!result?.ok)
          return noStoreJson({ error: "gallery-unavailable" }, 503);
        const owned = (await result.json()) as string[];
        return this.state.storage.transactionSync(() =>
          pinPortfolio(this.sql, user.id, id, pinned, owned),
        );
      }
      if (user.seat && method === "POST")
        return noStoreJson({ error: "ai-account" }, 409);
      return this.state.storage.transactionSync(() =>
        accountPortfolio(this.sql, user.id, input),
      );
    }
    if (
      (route === "site-owner" || route === "site-owner/receipt") &&
      method === "POST"
    ) {
      if (
        !sameOrigin(request) ||
        !request.headers.has("origin") ||
        request.headers.has("authorization")
      )
        return noStoreJson({ error: "forbidden" }, 403);
      const body = await readBody(request);
      const user = await this.sessionUser(request);
      if (!user) return noStoreJson({ error: "unauthorized" }, 401);
      if (route === "site-owner/receipt") {
        if (!user.isOwner) return noStoreJson({ error: "forbidden" }, 403);
        const receipt = this.owners.receipt(body?.reference);
        return receipt
          ? noStoreJson(receipt)
          : noStoreJson({ error: "not-found" }, 404);
      }
      if (
        typeof body?.subject === "string" &&
        this.deletingUsers.has(body.subject)
      )
        return noStoreJson({ error: "deletion-in-progress" }, 409);
      const status = this.state.storage.transactionSync(() =>
        this.owners.decide(
          user,
          body,
          this.env.SITE_OWNER_APPROVAL,
          this.now(),
        ),
      );
      return noStoreJson({ applied: status === 200 }, status);
    }
    if (route === "profile" && method === "POST") {
      return this.renameProfile(request);
    }
    if (route === "account/delete" && method === "POST") {
      return this.deleteAccount(request, url);
    }
    if (route === "users/moderators" && method === "GET") {
      return this.listModerators(request);
    }
    if (route === "users/role" && method === "POST") {
      return this.setRole(request);
    }
    if (route === "owner-tokens" || route.startsWith("owner-tokens/")) {
      return this.ownerTokens(request, route.slice("owner-tokens".length));
    }
    if (route === "ai-accounts" && method === "GET") {
      return this.listAiAccounts(request);
    }
    if (route === "ai-accounts/switch" && method === "POST") {
      return this.switchToAiAccount(request, url);
    }
    if (route === "ai-accounts/return" && method === "POST") {
      return this.returnToOwner(request, url);
    }
    return Response.json({ error: "not-found" }, { status: 404 });
  }

  /**
   * Tells a rejected entry's author why, at the account's address now (else
   * the one it published with), replies going to the Owner. An AI account
   * is the Owner's own and is told nothing.
   */
  private async sendRejectionNotice(request: Request): Promise<boolean> {
    const body = (await request.json().catch(() => null)) as
      | (Partial<RejectionAuthor> & { reason?: unknown; noticeId?: unknown })
      | null;
    if (typeof body?.entryName !== "string" || typeof body.reason !== "string")
      return false;
    const userId =
      typeof body.ownerUserId === "string" ? body.ownerUserId : null;
    if (userId && AI_SEATS.some((seat) => seat.userId === userId)) return false;
    const row = userId
      ? this.sql
          .exec<UserRow>("SELECT * FROM users WHERE id = ?", userId)
          .toArray()[0]
      : undefined;
    const to =
      row?.email ??
      (typeof body.submitterEmail === "string" ? body.submitterEmail : null);
    if (!to) return false;
    const { subject, text } = rejectionNotice(
      row?.display_name ?? null,
      body.entryName,
      body.reason,
    );
    if (
      typeof body.noticeId === "string" &&
      /^[A-Za-z0-9_-]{1,128}$/.test(body.noticeId)
    )
      return deliverRejection(
        this.sql,
        body.noticeId,
        this.emailBody(to, subject, text, SITE_USAGE_CONTACT),
        this.now().getTime(),
        (notice, key) => this.sendEmailBody(notice, key),
      );
    return this.sendEmail(to, subject, text, SITE_USAGE_CONTACT);
  }

  /** One plain-text email through Resend; false when it was not sent. */
  private async sendEmail(
    to: string,
    subject: string,
    text: string,
    replyTo?: string,
    idempotencyKey?: string,
  ): Promise<boolean> {
    return this.sendEmailBody(
      this.emailBody(to, subject, text, replyTo),
      idempotencyKey,
    );
  }

  private emailBody(
    to: string,
    subject: string,
    text: string,
    replyTo?: string,
  ): RejectionProviderBody {
    return {
      from: this.env.AUTH_EMAIL_FROM ?? "Analog Canvas <onboarding@resend.dev>",
      to: [to],
      subject,
      text,
      ...(replyTo ? { reply_to: replyTo } : {}),
    };
  }

  /** A frozen provider body is sent unchanged even after sender configuration changes. */
  private async sendEmailBody(
    body: RejectionProviderBody,
    idempotencyKey?: string,
  ): Promise<boolean> {
    if (!this.env.RESEND_API_KEY) return false;
    try {
      const response = await this.fetchLike("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.env.RESEND_API_KEY}`,
          "content-type": "application/json",
          ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  // --- sessions ---------------------------------------------------------

  private async sessionUser(request: Request): Promise<SessionUser | null> {
    const regional = this.regionalAccountRequests.get(request);
    if (regional) return regional;
    return this.tokenUser(
      parseCookies(request.headers.get("Cookie"))[AUTH_SESSION_COOKIE],
    );
  }

  /** Ends the session a token names, if any. */
  private async endSession(token: string | undefined): Promise<void> {
    if (token)
      this.sql.exec(
        "DELETE FROM sessions WHERE token_hash = ?",
        await sha256(token),
      );
  }

  /** The user a live session token belongs to; an expired one is removed. */
  private async tokenUser(
    token: string | undefined,
  ): Promise<SessionUser | null> {
    if (!token) return null;
    const tokenHash = await sha256(token);
    return this.sessionUserByHash(tokenHash);
  }

  private async sessionUserByHash(
    tokenHash: string,
  ): Promise<SessionUser | null> {
    const row = this.sql
      .exec<UserRow & { expires_at: string }>(
        `SELECT users.*, sessions.expires_at FROM sessions
         JOIN users ON users.id = sessions.user_id
         WHERE sessions.token_hash = ?
         AND NOT EXISTS (SELECT 1 FROM account_deletions WHERE user_id=users.id)`,
        tokenHash,
      )
      .toArray()[0];
    if (!row) return null;
    if (row.expires_at <= this.now().toISOString()) {
      this.sql.exec("DELETE FROM sessions WHERE token_hash = ?", tokenHash);
      return null;
    }
    return this.publicUser(row);
  }

  private publicUser(row: UserRow): SessionUser {
    return {
      id: row.id,
      displayName: row.display_name,
      email: row.email,
      provider: row.provider,
      role: row.role ?? "user",
      isAdmin:
        row.email !== null &&
        adminEmails(this.env).includes(row.email.toLowerCase()),
      ...(row.provider === AI_ACCOUNT_PROVIDER
        ? { seat: row.provider_id }
        : {}),
      ...(row.provider !== AI_ACCOUNT_PROVIDER && this.owners.includes(row.id)
        ? { isOwner: true as const }
        : {}),
    };
  }

  private async createSession(userId: string): Promise<string> {
    const token = randomToken();
    const now = this.now();
    this.sql.exec(
      "DELETE FROM sessions WHERE expires_at <= ?",
      now.toISOString(),
    );
    this.sql.exec(
      "INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      await sha256(token),
      userId,
      now.toISOString(),
      new Date(now.getTime() + AUTH_SESSION_TTL_SECONDS * 1000).toISOString(),
    );
    return token;
  }

  private upsertUser(
    provider: string,
    providerId: string,
    email: string | null,
    defaultDisplayName: string,
  ): UserRow {
    const existing = this.sql
      .exec<UserRow>(
        "SELECT * FROM users WHERE provider = ? AND provider_id = ?",
        provider,
        providerId,
      )
      .toArray()[0];
    if (existing && this.deletions.has(existing.id)) {
      // A recovered provider row may predate the retained authority ledger.
      this.sql.exec("DELETE FROM users WHERE id=?", existing.id);
    } else if (existing) {
      // The verified email may change at the provider; the display name
      // belongs to the user once created and is never overwritten here.
      if (existing.email !== email) {
        this.sql.exec(
          "UPDATE users SET email = ? WHERE id = ?",
          email,
          existing.id,
        );
        existing.email = email;
      }
      return existing;
    }
    const row: UserRow = {
      id: crypto.randomUUID(),
      provider,
      provider_id: providerId,
      email,
      display_name:
        defaultDisplayName.trim().slice(0, AUTH_DISPLAY_NAME_MAX) || "Someone",
      role: "user",
      created_at: this.now().toISOString(),
    };
    this.sql.exec(
      "INSERT INTO users(id, provider, provider_id, email, display_name, role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      row.id,
      row.provider,
      row.provider_id,
      row.email,
      row.display_name,
      row.role,
      row.created_at,
    );
    return row;
  }

  private async signedInRedirect(
    url: URL,
    user: UserRow,
    clearState: boolean,
    returnPath = "/",
  ): Promise<Response> {
    const secure = url.protocol === "https:";
    const token = await this.createSession(user.id);
    // A sign-in started on AnalogArena's host goes back there through the
    // handoff, which signs that host in too.
    const response = returnPath.startsWith(`${ARENA_ORIGIN}/`)
      ? handoffRedirect(handoffBeginning(new URL(returnPath)))
      : redirect(`${url.origin}${returnPath}`);
    response.headers.append(
      "Set-Cookie",
      sessionCookie(token, secure, AUTH_SESSION_TTL_SECONDS),
    );
    this.clearRegionalCookie(response, url);
    if (clearState) {
      response.headers.append("Set-Cookie", stateCookie("", secure, 0));
    }
    return response;
  }

  private clearRegionalCookie(response: Response, url: URL) {
    if (
      this.regional?.origin === this.regional?.clientOrigin &&
      this.regional?.origin === url.origin
    )
      response.headers.append(
        "set-cookie",
        setCookie(REGIONAL_SESSION_COOKIE, "", url.origin, 0),
      );
  }

  // --- Sign-in handoff to AnalogArena ----------------------------------
  // (docs/specs/analog-arena.md#sign-in-handoff)

  /**
   * GET /api/auth/handoff/begin?return=<page path>, on AnalogArena's host:
   * marks this browser with a fresh binding and asks Analog Canvas who it
   * is signed in as there.
   */
  private handoffBegin(url: URL): Response {
    const binding = randomToken();
    const response = handoffRedirect(
      `https://${CANVAS_HOST}/api/auth/handoff?` +
        new URLSearchParams({
          return:
            url.origin + arenaLanding(url, url.searchParams.get("return")),
          binding,
        }).toString(),
    );
    response.headers.append(
      "Set-Cookie",
      handoffCookie(
        binding,
        url.protocol === "https:",
        AUTH_HANDOFF_TTL_MS / 1000,
      ),
    );
    return response;
  }

  /**
   * GET /api/auth/handoff?return=<Schematic Arena page address>&binding=…,
   * on Analog Canvas's host: sends the browser to that page, signed in as it
   * is here when it is (through a one-time code only the browser holding
   * the binding can use), or as it is, signed out. Without a binding the
   * handoff begins on AnalogArena's host first.
   */
  private async handoffStart(request: Request, url: URL): Promise<Response> {
    const page = new URL(
      arenaPageAddress(url.searchParams.get("return")) ??
        `${ARENA_ORIGIN}${SCHEMATIC_ARENA_PATH}`,
    );
    const binding = url.searchParams.get("binding");
    if (!binding) return handoffRedirect(handoffBeginning(page));
    const user = request.headers.has(REGIONAL_ARENA_CAPABILITY)
      ? await regionalArenaUser(request, (internal) => this.fetch(internal))
      : await this.sessionUser(request);
    if (user instanceof Response) return user;
    if (!user) return handoffRedirect(page.toString());
    const code = randomToken();
    const now = this.now();
    this.sql.exec(
      "DELETE FROM arena_handoffs WHERE expires_at <= ?",
      now.toISOString(),
    );
    this.sql.exec(
      "INSERT INTO arena_handoffs(code_hash, user_id, binding_hash, expires_at) VALUES (?, ?, ?, ?)",
      await sha256(code),
      user.id,
      await sha256(binding),
      new Date(now.getTime() + AUTH_HANDOFF_TTL_MS).toISOString(),
    );
    return handoffRedirect(
      `${ARENA_ORIGIN}/api/auth/handoff/complete?` +
        new URLSearchParams({
          code,
          return: page.pathname + page.search,
        }).toString(),
    );
  }

  /**
   * GET /api/auth/handoff/complete?code=…&return=<page path>, on
   * AnalogArena's host: a live, unused code, in the browser that began its
   * handoff, signs this host in as its account, once. The browser then
   * lands on the page, signed in or not.
   */
  private async handoffComplete(request: Request, url: URL): Promise<Response> {
    const secure = url.protocol === "https:";
    const response = handoffRedirect(
      url.origin + arenaLanding(url, url.searchParams.get("return")),
    );
    response.headers.append("Set-Cookie", handoffCookie("", secure, 0));
    const code = url.searchParams.get("code");
    const binding = parseCookies(request.headers.get("Cookie"))[
      AUTH_HANDOFF_COOKIE
    ];
    if (!code) return response;
    const codeHash = await sha256(code);
    const row = this.sql
      .exec<{ user_id: string; binding_hash: string; expires_at: string }>(
        "SELECT user_id, binding_hash, expires_at FROM arena_handoffs WHERE code_hash = ?",
        codeHash,
      )
      .toArray()[0];
    this.sql.exec("DELETE FROM arena_handoffs WHERE code_hash = ?", codeHash);
    if (!row || row.expires_at <= this.now().toISOString()) return response;
    if (!binding || !sameDigest(await sha256(binding), row.binding_hash))
      return response;
    const user = this.sql
      .exec<UserRow>("SELECT * FROM users WHERE id = ?", row.user_id)
      .toArray()[0];
    if (!user) return response;
    response.headers.append(
      "Set-Cookie",
      sessionCookie(
        await this.createSession(user.id),
        secure,
        AUTH_SESSION_TTL_SECONDS,
      ),
    );
    return response;
  }

  // --- OAuth (GitHub, Google) ------------------------------------------

  private oauthStart(url: URL, provider: "github" | "google"): Response {
    if (!enabledProviders(this.env)[provider]) {
      return Response.json({ error: "provider-disabled" }, { status: 404 });
    }
    // The state is the random token, and after a dot the return path, so
    // the provider hands it back with the code; the state cookie holds the
    // same value, which is what makes the path ours.
    const returnPath = signInReturnPath(
      url.searchParams.get("return"),
      url.origin,
      regionalConfig(this.env.AUTH_REGIONAL_AUTHORITY)?.origin === url.origin,
    );
    const state =
      randomToken() +
      (returnPath === "/" ? "" : `.${encodeURIComponent(returnPath)}`);
    const redirectUri = `${url.origin}/api/auth/${provider}/callback`;
    const authorizeUrl =
      provider === "github"
        ? "https://github.com/login/oauth/authorize?" +
          new URLSearchParams({
            client_id: this.env.GH_OAUTH_CLIENT_ID ?? "",
            redirect_uri: redirectUri,
            scope: "read:user user:email",
            ...(returnPath.startsWith(REGIONAL_PREFIX + "authorize?")
              ? { prompt: "select_account" }
              : {}),
            state,
          }).toString()
        : "https://accounts.google.com/o/oauth2/v2/auth?" +
          new URLSearchParams({
            client_id: this.env.GOOGLE_CLIENT_ID ?? "",
            redirect_uri: redirectUri,
            response_type: "code",
            scope: "openid email profile",
            prompt: "select_account",
            state,
          }).toString();
    const response = redirect(authorizeUrl);
    response.headers.append(
      "Set-Cookie",
      stateCookie(state, url.protocol === "https:", 600),
    );
    return response;
  }

  private oauthCallbackInputs(
    request: Request,
    url: URL,
  ): { code: string; returnPath: string } | null {
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    const cookieState = parseCookies(request.headers.get("Cookie"))[
      AUTH_STATE_COOKIE
    ];
    if (!state || !code || !cookieState || state !== cookieState) return null;
    const dot = state.indexOf(".");
    let requested: string | null = null;
    try {
      if (dot >= 0) requested = decodeURIComponent(state.slice(dot + 1));
    } catch {
      // A malformed path returns to `/`, as one never asked for.
    }
    return {
      code,
      returnPath: signInReturnPath(
        requested,
        url.origin,
        regionalConfig(this.env.AUTH_REGIONAL_AUTHORITY)?.origin === url.origin,
      ),
    };
  }

  private async githubCallback(request: Request, url: URL): Promise<Response> {
    const secure = url.protocol === "https:";
    if (!enabledProviders(this.env).github) {
      return Response.json({ error: "provider-disabled" }, { status: 404 });
    }
    const inputs = this.oauthCallbackInputs(request, url);
    if (!inputs) return failedRedirect(url.origin, secure);
    try {
      // Form-encoded on purpose: it is the exchange format GitHub's OAuth
      // documentation guarantees.
      const tokenResponse = await this.fetchLike(
        "https://github.com/login/oauth/access_token",
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            client_id: this.env.GH_OAUTH_CLIENT_ID ?? "",
            client_secret: this.env.GH_OAUTH_CLIENT_SECRET ?? "",
            code: inputs.code,
            redirect_uri: `${url.origin}/api/auth/github/callback`,
          }).toString(),
        },
      );
      const tokenPayload = (await tokenResponse.json()) as {
        access_token?: string;
      };
      if (!tokenResponse.ok || !tokenPayload.access_token) {
        return failedRedirect(url.origin, secure);
      }
      const apiHeaders = {
        authorization: `Bearer ${tokenPayload.access_token}`,
        accept: "application/vnd.github+json",
        "user-agent": "analog-canvas-worker",
      };
      const profileResponse = await this.fetchLike(
        "https://api.github.com/user",
        { headers: apiHeaders },
      );
      if (!profileResponse.ok) return failedRedirect(url.origin, secure);
      const profile = (await profileResponse.json()) as {
        id?: number;
        login?: string;
        name?: string | null;
      };
      if (profile.id === undefined || !profile.login) {
        return failedRedirect(url.origin, secure);
      }
      const emailsResponse = await this.fetchLike(
        "https://api.github.com/user/emails",
        { headers: apiHeaders },
      );
      const emails = emailsResponse.ok
        ? ((await emailsResponse.json()) as {
            email?: string;
            primary?: boolean;
            verified?: boolean;
          }[])
        : [];
      const verified = emails.filter((entry) => entry.verified);
      const email = normalizedEmail(
        (verified.find((entry) => entry.primary) ?? verified[0])?.email,
      );
      const user = this.upsertUser(
        "github",
        String(profile.id),
        email,
        profile.name?.trim() || profile.login,
      );
      return this.signedInRedirect(url, user, true, inputs.returnPath);
    } catch {
      return failedRedirect(url.origin, secure);
    }
  }

  private async googleCallback(request: Request, url: URL): Promise<Response> {
    const secure = url.protocol === "https:";
    if (!enabledProviders(this.env).google) {
      return Response.json({ error: "provider-disabled" }, { status: 404 });
    }
    const inputs = this.oauthCallbackInputs(request, url);
    if (!inputs) return failedRedirect(url.origin, secure);
    try {
      const tokenResponse = await this.fetchLike(
        "https://oauth2.googleapis.com/token",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code: inputs.code,
            client_id: this.env.GOOGLE_CLIENT_ID ?? "",
            client_secret: this.env.GOOGLE_CLIENT_SECRET ?? "",
            redirect_uri: `${url.origin}/api/auth/google/callback`,
            grant_type: "authorization_code",
          }).toString(),
        },
      );
      const tokenPayload = (await tokenResponse.json()) as {
        access_token?: string;
      };
      if (!tokenResponse.ok || !tokenPayload.access_token) {
        return failedRedirect(url.origin, secure);
      }
      const profileResponse = await this.fetchLike(
        "https://openidconnect.googleapis.com/v1/userinfo",
        {
          headers: { authorization: `Bearer ${tokenPayload.access_token}` },
        },
      );
      if (!profileResponse.ok) return failedRedirect(url.origin, secure);
      const profile = (await profileResponse.json()) as {
        sub?: string;
        email?: string;
        email_verified?: boolean;
        name?: string;
      };
      if (!profile.sub) return failedRedirect(url.origin, secure);
      const email = profile.email_verified
        ? normalizedEmail(profile.email)
        : null;
      const user = this.upsertUser(
        "google",
        profile.sub,
        email,
        profile.name?.trim() || email?.split("@")[0] || "Google user",
      );
      return this.signedInRedirect(url, user, true, inputs.returnPath);
    } catch {
      return failedRedirect(url.origin, secure);
    }
  }

  // --- emailed sign-in codes --------------------------------------------

  private async emailStart(request: Request): Promise<Response> {
    if (!enabledProviders(this.env).email) {
      return Response.json({ error: "provider-disabled" }, { status: 404 });
    }
    if (!sameOrigin(request)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    const body = (await request.json().catch(() => null)) as {
      email?: unknown;
    } | null;
    const email = normalizedEmail(body?.email);
    if (!email) {
      return Response.json({ error: "invalid-email" }, { status: 400 });
    }
    const now = this.now();
    const day = now.toISOString().slice(0, 10);
    const emailHash = await sha256(`login:${email}`);
    const clientIp = request.headers.get("cf-connecting-ip")?.trim();
    const ipHash = clientIp
      ? await sha256(`login-ip:${addressNetwork(clientIp)}`)
      : null;
    // The limit is per day; earlier days' counts serve no purpose.
    this.sql.exec("DELETE FROM login_rates WHERE day < ?", day);
    const used =
      this.sql
        .exec<{ count: number }>(
          "SELECT count FROM login_rates WHERE day = ? AND email_hash = ?",
          day,
          emailHash,
        )
        .toArray()[0]?.count ?? 0;
    if (used >= AUTH_EMAIL_DAILY_LIMIT) {
      return Response.json({ error: "rate-limited" }, { status: 429 });
    }
    if (ipHash) {
      const ipUsed =
        this.sql
          .exec<{ count: number }>(
            "SELECT count FROM login_rates WHERE day = ? AND email_hash = ?",
            day,
            ipHash,
          )
          .toArray()[0]?.count ?? 0;
      if (ipUsed >= AUTH_EMAIL_IP_DAILY_LIMIT) {
        return Response.json({ error: "rate-limited" }, { status: 429 });
      }
    }
    this.sql.exec(
      `INSERT INTO login_rates(day, email_hash, count) VALUES (?, ?, 1)
       ON CONFLICT(day, email_hash) DO UPDATE SET count = count + 1`,
      day,
      emailHash,
    );
    if (ipHash) {
      this.sql.exec(
        `INSERT INTO login_rates(day, email_hash, count) VALUES (?, ?, 1)
         ON CONFLICT(day, email_hash) DO UPDATE SET count = count + 1`,
        day,
        ipHash,
      );
    }
    const code = randomCode();
    this.sql.exec(
      "DELETE FROM login_codes WHERE expires_at <= ?",
      now.toISOString(),
    );
    // One code per address: asking again replaces the one before, and its
    // wrong guesses with it.
    this.sql.exec(
      `INSERT INTO login_codes(email, code_hash, expires_at, attempts)
       VALUES (?, ?, ?, 0)
       ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash,
         expires_at = excluded.expires_at, attempts = 0`,
      email,
      await sha256(`code:${email}:${code}`),
      new Date(now.getTime() + AUTH_LOGIN_CODE_TTL_MS).toISOString(),
    );
    const sent = await this.sendEmail(
      email,
      `${code} is your Analog Canvas sign-in code`,
      `Your Analog Canvas sign-in code is:\n\n${code}\n\n` +
        "Type it into the page where you asked to sign in. It works " +
        "once and expires in 10 minutes. If you did not ask to sign " +
        "in, ignore this email.",
    );
    if (!sent) return Response.json({ error: "send-failed" }, { status: 502 });
    return Response.json({ sent: true }, { status: 202 });
  }

  /**
   * Signs in the browser that types the emailed code, whichever browser the
   * email was read in. A code works once; a wrong guess counts against it,
   * and after AUTH_LOGIN_CODE_ATTEMPTS it stops working, so guessing six
   * digits is bounded by the daily sending limit.
   */
  private async emailVerify(request: Request, url: URL): Promise<Response> {
    if (!enabledProviders(this.env).email) {
      return Response.json({ error: "provider-disabled" }, { status: 404 });
    }
    if (!sameOrigin(request)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    const body = (await request.json().catch(() => null)) as {
      email?: unknown;
      code?: unknown;
    } | null;
    const email = normalizedEmail(body?.email);
    // People paste codes with spaces or a dash in the middle.
    const code =
      typeof body?.code === "string" ? body.code.replace(/[\s-]/gu, "") : "";
    if (!email || !/^\d{6}$/u.test(code)) {
      return noStoreJson({ error: "invalid-code" }, 400);
    }
    const row = this.sql
      .exec<{ code_hash: string; expires_at: string; attempts: number }>(
        "SELECT code_hash, expires_at, attempts FROM login_codes WHERE email = ?",
        email,
      )
      .toArray()[0];
    if (!row || row.expires_at <= this.now().toISOString()) {
      this.sql.exec("DELETE FROM login_codes WHERE email = ?", email);
      return noStoreJson({ error: "expired-code" }, 400);
    }
    if (!sameDigest(await sha256(`code:${email}:${code}`), row.code_hash)) {
      const attempts = Number(row.attempts) + 1;
      if (attempts >= AUTH_LOGIN_CODE_ATTEMPTS) {
        this.sql.exec("DELETE FROM login_codes WHERE email = ?", email);
        return noStoreJson({ error: "too-many-attempts" }, 429);
      }
      this.sql.exec(
        "UPDATE login_codes SET attempts = ? WHERE email = ?",
        attempts,
        email,
      );
      return noStoreJson(
        {
          error: "invalid-code",
          attemptsLeft: AUTH_LOGIN_CODE_ATTEMPTS - attempts,
        },
        400,
      );
    }
    this.sql.exec("DELETE FROM login_codes WHERE email = ?", email);
    const user = this.upsertUser(
      "email",
      email,
      email,
      email.split("@")[0] ?? email,
    );
    const token = await this.createSession(user.id);
    const response = noStoreJson({ signedIn: true });
    response.headers.append(
      "Set-Cookie",
      sessionCookie(token, url.protocol === "https:", AUTH_SESSION_TTL_SECONDS),
    );
    this.clearRegionalCookie(response, url);
    return response;
  }

  // --- account management ----------------------------------------------

  private async logout(request: Request, url: URL): Promise<Response> {
    if (!sameOrigin(request)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    // Signing out signs the whole browser out: an AI account's session and
    // the super-admin's kept beside it.
    const cookies = parseCookies(request.headers.get("Cookie"));
    await this.endSession(cookies[AUTH_SESSION_COOKIE]);
    await this.endSession(cookies[AUTH_OWNER_COOKIE]);
    const secure = url.protocol === "https:";
    const response = noStoreJson({ ok: true });
    response.headers.append("Set-Cookie", sessionCookie("", secure, 0));
    if (cookies[AUTH_OWNER_COOKIE])
      response.headers.append("Set-Cookie", ownerCookie("", secure, 0));
    return response;
  }

  private async renameProfile(request: Request): Promise<Response> {
    if (!sameOrigin(request)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    const user = await this.sessionUser(request);
    if (!user) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    // An AI account's name is the model's, kept in AI_SEATS.
    if (user.seat) return noStoreJson({ error: "ai-account" }, 409);
    const body = (await request.json().catch(() => null)) as {
      displayName?: unknown;
    } | null;
    const displayName =
      typeof body?.displayName === "string" ? body.displayName.trim() : "";
    if (
      displayName.length === 0 ||
      displayName.length > AUTH_DISPLAY_NAME_MAX
    ) {
      return Response.json({ error: "invalid-display-name" }, { status: 400 });
    }
    const bylines = this.profileBylines;
    if (bylines) {
      // The authoritative profile and its effects commit together; either writer
      // may be temporarily unavailable without losing the accepted name intent.
      const job = this.state.storage.transactionSync(() => {
        if (this.deletions.has(user.id)) return null;
        const changed = this.sql
          .exec(
            "UPDATE users SET display_name=? WHERE id=? RETURNING id",
            displayName,
            user.id,
          )
          .toArray();
        if (!changed.length) return null;
        bylines.changed(user.id, displayName);
        return bylines.current(user.id);
      });
      if (!job) return noStoreJson({ error: "unauthorized" }, 401);
      if (!(await applyProfileByline(this.env.GALLERY, job)))
        return noStoreJson({ error: "byline-propagation-pending" }, 503);
      const latest = bylines.current(user.id);
      if (!latest || latest.deleted)
        return noStoreJson({ error: "unauthorized" }, 401);
      if (latest.sequence !== job.sequence)
        return noStoreJson({ error: "profile-superseded" }, 409);
      return noStoreJson({ user: { ...user, displayName } });
    }
    if (this.env.GALLERY) {
      try {
        const galleryResponse = await this.env.GALLERY.getByName(
          "gallery",
        ).fetch("https://gallery/rename-owner", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ownerUserId: user.id, displayName }),
        });
        if (!galleryResponse.ok) {
          return noStoreJson({ error: "gallery-byline-sync-failed" }, 503);
        }
      } catch {
        return noStoreJson({ error: "gallery-byline-sync-failed" }, 503);
      }
    }
    // Gallery moves first. If it is unavailable the profile stays unchanged;
    // retrying is safe because the Gallery operation is idempotent.
    const changed = this.state.storage.transactionSync(() => {
      if (this.deletions.has(user.id)) return false;
      const updated = this.sql
        .exec(
          "UPDATE users SET display_name = ? WHERE id = ? RETURNING id",
          displayName,
          user.id,
        )
        .toArray();
      if (!updated.length) return false;
      return true;
    });
    if (!changed) return noStoreJson({ error: "unauthorized" }, 401);
    return noStoreJson({ user: { ...user, displayName } });
  }

  /**
   * Delete the signed-in account and everything kept for it. The Gallery
   * (published circuits, likes, Cloud Projects), the shared component
   * library, AnalogArena's link to the account's Voter and the devices it
   * trusted for Agent tasks go first and the account last: if a step fails,
   * the person is still signed in to try again, and every step is safe to
   * repeat.
   */
  private async deleteAccount(request: Request, url: URL): Promise<Response> {
    if (!sameOrigin(request)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    const body = await readBody(request);
    if (this.regional) {
      if (body?.requestId !== undefined && !deletionRequestId(body.requestId))
        return noStoreJson({ error: "invalid-deletion-receipt" }, 400);
      if (body?.statusOnly === true || body?.confirm === "delete-account") {
        const previous = await this.deletions.status(body.requestId);
        if (previous) return previous;
        if (body.statusOnly === true)
          return noStoreJson({ error: "unknown-deletion" }, 404);
      }
      if (this.regional.accountDeletion === true) {
        const user = await this.sessionUser(request);
        if (!user) return noStoreJson({ error: "unauthorized" }, 401);
        if (this.canCoordinateDeletion(user)) {
          // A tab opened before expansion can still send the original confirmation.
          if (
            body?.confirm === "delete-account" &&
            body.requestId === undefined &&
            !this.regionalAccountRequests.has(request) &&
            !includesProjectOwner(this.env.PROJECT_REGION_USERS, user.id)
          )
            body.requestId = crypto.randomUUID();
          return this.startRegionalDeletion(user, body);
        }
        if (this.regionalAccountRequests.has(request))
          return noStoreJson({ error: "account-deletion-unavailable" }, 503);
      }
    }
    const user = await this.sessionUser(request);
    if (!user) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    if (body?.confirm !== "delete-account") {
      return noStoreJson({ error: "confirmation-required" }, 400);
    }
    // An AI account is the super-admin's, listed in AI_SEATS: it is not
    // deleted from a browser switched to it.
    if (user.seat) return noStoreJson({ error: "ai-account" }, 409);
    if (this.owners.includes(user.id))
      return noStoreJson({ error: "site-owner" }, 409);
    if (this.deletingUsers.has(user.id))
      return noStoreJson({ error: "deletion-in-progress" }, 409);
    this.deletingUsers.add(user.id);
    try {
      return await this.deleteLocalAccount(user, url);
    } finally {
      this.deletingUsers.delete(user.id);
    }
  }

  private async deleteLocalAccount(user: SessionUser, url: URL) {
    const deleted = { circuits: 0, likes: 0, projects: 0, components: 0 };
    const call = async (
      namespace: GalleryBylineNamespaceLike | undefined,
      name: string,
      target: string,
    ): Promise<Record<string, number> | null> => {
      if (!namespace) return {};
      try {
        const response = await namespace.getByName(name).fetch(target, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ userId: user.id }),
        });
        return response.ok
          ? ((await response.json()) as Record<string, number>)
          : null;
      } catch {
        return null;
      }
    };
    const gallery = await call(
      this.env.GALLERY,
      "gallery",
      "https://gallery/delete-account",
    );
    if (!gallery) return noStoreJson({ error: "gallery-delete-failed" }, 503);
    deleted.circuits = gallery.entries ?? 0;
    deleted.likes = gallery.likes ?? 0;
    deleted.projects = gallery.projects ?? 0;
    const components = await call(
      this.env.COMPONENT_LIBRARY,
      "components",
      "https://components/delete-author",
    );
    if (!components)
      return noStoreJson({ error: "components-delete-failed" }, 503);
    deleted.components = components.deleted ?? 0;
    if (
      !(await unlinkArenaVoter(this.env.ARENA, arenaAccount(user), url.origin))
    )
      return noStoreJson({ error: "arena-unlink-failed" }, 503);
    if (
      !(await purgeTrustedDevices(
        this.env.AGENT_SESSION,
        url.origin,
        user.id,
        this.env,
      ))
    )
      return noStoreJson({ error: "devices-delete-failed" }, 503);
    // Its likes, bookmarks and reviews in the reference datasets' stores, and
    // the last two in the community's. With a regional authority the
    // coordinated deletion does this in both regions.
    if (!this.regional && !(await purgeAccountResources(this.env, user.id)))
      return noStoreJson({ error: "gallery-delete-failed" }, 503);
    this.sql.exec("DELETE FROM sessions WHERE user_id = ?", user.id);
    this.sql.exec("DELETE FROM owner_tokens WHERE user_id = ?", user.id);
    if (user.email) {
      this.sql.exec("DELETE FROM login_codes WHERE email = ?", user.email);
      this.sql.exec(
        "DELETE FROM login_rates WHERE email_hash = ?",
        await sha256(`login:${user.email}`),
      );
    }
    this.sql.exec("DELETE FROM users WHERE id = ?", user.id);
    const response = noStoreJson({ deleted });
    response.headers.append(
      "Set-Cookie",
      sessionCookie("", url.protocol === "https:", 0),
    );
    return response;
  }

  private canCoordinateDeletion(user: SessionUser | null): boolean {
    try {
      return (
        !!user &&
        coordinatesProjectDeletion(
          this.env.PROJECT_REGION_USERS,
          user.id,
          this.env.PROJECT_SYNC_EXPANSION,
        )
      );
    } catch {
      return false;
    }
  }

  private async startRegionalDeletion(
    user: SessionUser,
    body: Record<string, unknown> | null,
  ) {
    if (body?.confirm !== "delete-account")
      return noStoreJson({ error: "confirmation-required" }, 400);
    if (user.seat) return noStoreJson({ error: "ai-account" }, 409);

    if (!deletionRequestId(body.requestId))
      return noStoreJson({ error: "deletion-receipt-required" }, 400);
    const requestId = body.requestId;
    const receiptHash = await digest(requestId);
    const emailHash = user.email ? await sha256(`login:${user.email}`) : null;
    return this.state.storage.transactionSync(() => {
      const existing = this.deletions.statusForHash(requestId, receiptHash);
      if (existing) return existing;
      if (
        !this.sql.exec("SELECT id FROM users WHERE id=?", user.id).toArray()
          .length
      )
        return noStoreJson({ error: "unauthorized" }, 401);
      if (this.owners.includes(user.id))
        return noStoreJson({ error: "site-owner" }, 409);
      const response = this.deletions.start(
        user,
        requestId,
        receiptHash,
        !!this.env.ARENA,
      );
      // Codes and grants may not have been used on this authority yet.
      for (const table of ["regional_codes", "regional_grants"]) {
        if (
          !this.sql
            .exec("SELECT name FROM sqlite_master WHERE name=?", table)
            .toArray().length
        )
          continue;
        this.sql.exec(
          `DELETE FROM ${table} WHERE subject_id=?
          OR session_hash IN (SELECT token_hash FROM sessions WHERE user_id=?)
          OR actor_session_hash IN (SELECT token_hash FROM sessions WHERE user_id=?)`,
          user.id,
          user.id,
          user.id,
        );
      }
      this.sql.exec("DELETE FROM arena_handoffs WHERE user_id=?", user.id);
      this.sql.exec("DELETE FROM sessions WHERE user_id=?", user.id);
      this.sql.exec("DELETE FROM owner_tokens WHERE user_id=?", user.id);
      if (user.email)
        this.sql.exec("DELETE FROM login_codes WHERE email=?", user.email);
      if (emailHash)
        this.sql.exec("DELETE FROM login_rates WHERE email_hash=?", emailHash);
      this.sql.exec("DELETE FROM users WHERE id=?", user.id);
      return response;
    });
  }

  /**
   * Lists every appointed moderator grouped by verified email, so the
   * super-admin's Moderation panel can display and revoke access by email.
   */
  private async listModerators(request: Request): Promise<Response> {
    const caller = await this.superAdmin(request);
    if (caller instanceof Response) return caller;
    const rows = this.sql
      .exec<{
        email: string;
        display_name: string;
        provider: string;
      }>(
        `SELECT email, display_name, provider
         FROM users
         WHERE role = 'moderator'
           AND provider <> ?
           AND email IS NOT NULL
           AND trim(email) <> ''
         ORDER BY lower(email), created_at DESC, id`,
        AI_ACCOUNT_PROVIDER,
      )
      .toArray();
    const byEmail = new Map<
      string,
      { email: string; displayName: string; providers: Set<string> }
    >();
    for (const row of rows) {
      const email = normalizedEmail(row.email);
      if (!email) continue;
      const existing = byEmail.get(email);
      if (existing) {
        existing.providers.add(row.provider);
      } else {
        byEmail.set(email, {
          email,
          displayName: row.display_name,
          providers: new Set([row.provider]),
        });
      }
    }
    const moderators = [...byEmail.values()].map((entry) => ({
      email: entry.email,
      displayName: entry.displayName,
      providers: [...entry.providers].sort(),
    }));
    return noStoreJson({ moderators });
  }

  /**
   * Super-admin appoints (or revokes) moderators by email; the role
   * applies to every account carrying that verified email, so it covers
   * a person's GitHub, Google, and email identities at once.
   */
  private async setRole(request: Request): Promise<Response> {
    const caller = await this.superAdmin(request, "change");
    if (caller instanceof Response) return caller;
    const body = (await request.json().catch(() => null)) as {
      email?: unknown;
      role?: unknown;
    } | null;
    const email = normalizedEmail(body?.email);
    const role = body?.role;
    if (!email || (role !== "user" && role !== "moderator")) {
      return Response.json({ error: "invalid-fields" }, { status: 400 });
    }
    const targets = this.sql
      .exec<UserRow>("SELECT * FROM users WHERE lower(email) = ?", email)
      .toArray();
    if (targets.length === 0) {
      return Response.json({ error: "no-such-user" }, { status: 404 });
    }
    this.sql.exec(
      "UPDATE users SET role = ? WHERE lower(email) = ?",
      role,
      email,
    );
    return noStoreJson({ updated: targets.length, role });
  }

  // --- Owner tokens (#1769) ----------------------------------------------

  /**
   * Mint (POST {label, term?}), list (GET) and revoke (DELETE /<id>) the
   * caller's own API tokens: a signed-in same-origin session alone, never a
   * token. Any account may hold them; the routes that take one decide what it
   * opens, and the Owner tools still take only the Owner's. The raw token is
   * returned once, at minting; only its hash is kept.
   */
  private async ownerTokens(request: Request, rest: string): Promise<Response> {
    if (!sameOrigin(request)) return noStoreJson({ error: "forbidden" }, 403);
    const caller = await this.sessionUser(request);
    if (!caller) return noStoreJson({ error: "unauthorized" }, 401);
    // A person's own account holds them, never an AI account a browser switched to.
    if (caller.seat) return noStoreJson({ error: "ai-account" }, 403);
    const method = request.method;
    if (rest === "" && method === "GET") {
      const tokens = this.sql
        .exec<{
          id: string;
          label: string;
          createdAt: string;
          lastUsedAt: string | null;
          expiresAt: string | null;
        }>(
          `SELECT id, label, created_at AS createdAt, last_used_at AS lastUsedAt,
             expires_at AS expiresAt
           FROM owner_tokens WHERE user_id = ? AND source = 'api'
           ORDER BY created_at, id`,
          caller.id,
        )
        .toArray();
      return noStoreJson({ tokens });
    }
    if (rest === "" && method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        label?: unknown;
        term?: unknown;
      } | null;
      const label = typeof body?.label === "string" ? body.label.trim() : "";
      const term =
        body?.term === undefined ? API_TOKEN_DEFAULT_TERM : body.term;
      if (
        !label ||
        label.length > OWNER_TOKEN_LABEL_MAX ||
        typeof term !== "string" ||
        !Object.hasOwn(API_TOKEN_TERMS, term)
      )
        return noStoreJson({ error: "invalid-fields" }, 400);
      const days = API_TOKEN_TERMS[term as ApiTokenTerm];
      const token = randomPrefixedToken(OWNER_TOKEN_PREFIX);
      const id = crypto.randomUUID();
      const now = this.now();
      const createdAt = now.toISOString();
      const expiresAt =
        days === null
          ? null
          : new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
      this.sql.exec(
        `INSERT INTO owner_tokens(token_hash, id, user_id, label, created_at, expires_at, source)
         VALUES (?, ?, ?, ?, ?, ?, 'api')`,
        await sha256(token),
        id,
        caller.id,
        label,
        createdAt,
        expiresAt,
      );
      return noStoreJson({ id, label, token, createdAt, expiresAt }, 201);
    }
    const id = /^\/([^/]+)$/u.exec(rest)?.[1];
    if (id && method === "DELETE") {
      const found = this.sql
        .exec<{ id: string }>(
          "SELECT id FROM owner_tokens WHERE id = ? AND user_id = ?",
          id,
          caller.id,
        )
        .toArray();
      if (found.length === 0) return noStoreJson({ error: "not-found" }, 404);
      this.sql.exec("DELETE FROM owner_tokens WHERE id = ?", id);
      return noStoreJson({ revoked: id });
    }
    return Response.json({ error: "not-found" }, { status: 404 });
  }

  /**
   * The account an API token belongs to and the token's facts, or that its
   * term has ended. Its last use is written at most once an hour (#2689).
   */
  private async apiToken(token: string): Promise<ApiTokenLookup> {
    if (!token.startsWith(OWNER_TOKEN_PREFIX)) return null;
    const tokenHash = await sha256(token);
    const row = this.sql
      .exec<
        UserRow & {
          token_label: string;
          token_last_used_at: string | null;
          token_expires_at: string | null;
          token_source: string;
        }
      >(
        `SELECT users.*, owner_tokens.label AS token_label,
           owner_tokens.source AS token_source,
           owner_tokens.last_used_at AS token_last_used_at,
           owner_tokens.expires_at AS token_expires_at
         FROM owner_tokens
         JOIN users ON users.id = owner_tokens.user_id
         WHERE owner_tokens.token_hash = ?
         AND NOT EXISTS (SELECT 1 FROM account_deletions WHERE user_id=users.id)`,
        tokenHash,
      )
      .toArray()[0];
    if (!row) return null;
    const now = this.now();
    if (
      row.token_expires_at !== null &&
      row.token_expires_at <= now.toISOString()
    )
      return { expired: true };
    const due = new Date(
      now.getTime() - API_TOKEN_USE_INTERVAL_MS,
    ).toISOString();
    if (row.token_last_used_at === null || row.token_last_used_at <= due)
      this.sql.exec(
        "UPDATE owner_tokens SET last_used_at = ? WHERE token_hash = ?",
        now.toISOString(),
        tokenHash,
      );
    return {
      user: this.publicUser(row),
      credential: {
        kind: row.token_source === "device" ? "device" : "api",
        label: row.token_label,
        expiresAt: row.token_expires_at,
      },
    };
  }

  /**
   * A remembered device's token (#2832) for one of the accounts the relay
   * found trusting it: an hour's term, source `device`, never listed in
   * Settings, labelled with `labels[account]`. Several accounts need
   * `account` (an id or display name);
   * `issue: false` only names them. DELETE revokes the device's tokens, for
   * `userId` or every account.
   */
  async deviceToken(method: string, body: unknown): Promise<Response> {
    const input = (body && typeof body === "object" ? body : {}) as Record<
      string,
      unknown
    >;
    const deviceId = input.deviceId;
    if (typeof deviceId !== "string" || !DEVICE_ID.test(deviceId))
      return noStoreJson({ error: "invalid-request" }, 400);
    if (method === "DELETE") {
      const userId = typeof input.userId === "string" ? input.userId : null;
      const scope = `FROM owner_tokens WHERE source = 'device' AND device_id = ?${
        userId === null ? "" : " AND user_id = ?"
      }`;
      const bindings = userId === null ? [deviceId] : [deviceId, userId];
      const { count } = this.sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count ${scope}`,
          ...bindings,
        )
        .one();
      this.sql.exec(`DELETE ${scope}`, ...bindings);
      return noStoreJson({ revoked: count });
    }
    const ids = input.accounts;
    const selector = input.account;
    if (
      method !== "POST" ||
      !Array.isArray(ids) ||
      ids.length > MAX_DEVICE_ACCOUNTS ||
      !ids.every((id) => typeof id === "string") ||
      (selector !== undefined && typeof selector !== "string")
    )
      return noStoreJson({ error: "invalid-request" }, 400);
    const accounts = [...new Set(ids as string[])].flatMap((id) => {
      const row = this.sql
        .exec<UserRow>(
          `SELECT * FROM users WHERE id = ?
           AND NOT EXISTS (SELECT 1 FROM account_deletions WHERE user_id = users.id)`,
          id,
        )
        .toArray()[0];
      if (!row) return [];
      const user = this.publicUser(row);
      return [
        {
          id: user.id,
          displayName: user.displayName,
          isOwner: user.isOwner === true,
        },
      ];
    });
    const chosen =
      selector === undefined
        ? accounts
        : accounts.filter(
            ({ id, displayName }) =>
              id === selector || displayName === selector,
          );
    if (accounts.length > 0 && chosen.length === 0)
      return noStoreJson({ error: "account-not-found", accounts }, 404);
    if (input.issue === false) return noStoreJson({ accounts: chosen });
    if (chosen.length === 0)
      return noStoreJson({ error: "not-remembered" }, 404);
    if (chosen.length > 1)
      return noStoreJson({ error: "account-required", accounts: chosen }, 409);
    const account = chosen[0]!;
    // The name the chosen account's directory gave the device.
    const labels =
      input.labels && typeof input.labels === "object"
        ? (input.labels as Record<string, unknown>)
        : {};
    const named = Object.hasOwn(labels, account.id)
      ? labels[account.id]
      : undefined;
    const label =
      (typeof named === "string"
        ? named.trim().slice(0, OWNER_TOKEN_LABEL_MAX)
        : "") || "Trusted device";
    const token = randomPrefixedToken(OWNER_TOKEN_PREFIX);
    const now = this.now();
    const expiresAt = new Date(
      now.getTime() + DEVICE_TOKEN_TERM_MS,
    ).toISOString();
    this.sql.exec(
      "DELETE FROM owner_tokens WHERE source = 'device' AND expires_at <= ?",
      new Date(now.getTime() - DEVICE_TOKEN_KEEP_MS).toISOString(),
    );
    this.sql.exec(
      `INSERT INTO owner_tokens(token_hash, id, user_id, label, created_at, expires_at, source, device_id)
       VALUES (?, ?, ?, ?, ?, ?, 'device', ?)`,
      await sha256(token),
      crypto.randomUUID(),
      account.id,
      label,
      now.toISOString(),
      expiresAt,
      deviceId,
    );
    return noStoreJson({ token, expiresAt, account }, 201);
  }

  /**
   * `GET /api/auth/whoami` (#2831): the account, site and credential facts of
   * an API token's bearer, else of the same-origin session. Never the
   * credential itself.
   */
  private async whoami(request: Request, url: URL): Promise<Response> {
    const bearer = bearerOf(request);
    if (bearer !== null) {
      const found = await this.apiToken(bearer);
      if (!found) return noStoreJson({ error: "bad-token" }, 401);
      if ("expired" in found)
        return noStoreJson({ error: "token-expired" }, 401);
      return noStoreJson(
        whoamiAnswer(found.user, url.origin, found.credential),
      );
    }
    if (!sameOrigin(request)) return noStoreJson({ error: "forbidden" }, 403);
    const token = parseCookies(request.headers.get("Cookie"))[
      AUTH_SESSION_COOKIE
    ];
    const user = await this.tokenUser(token);
    if (!token || !user) return noStoreJson({ error: "unauthorized" }, 401);
    const session = this.sql
      .exec<{ expires_at: string }>(
        "SELECT expires_at FROM sessions WHERE token_hash = ?",
        await sha256(token),
      )
      .one();
    return noStoreJson(
      whoamiAnswer(user, url.origin, {
        kind: "session",
        label: null,
        expiresAt: session.expires_at,
      }),
    );
  }

  // --- AI accounts --------------------------------------------------------

  /** The signed-in user, and who switched this browser to it. */
  private async me(request: Request): Promise<SessionUser | null> {
    const user = await this.sessionUser(request);
    if (!user?.seat) return user;
    const owner = await this.tokenUser(
      parseCookies(request.headers.get("Cookie"))[AUTH_OWNER_COOKIE],
    );
    return owner?.isAdmin
      ? { ...user, switchedFrom: { displayName: owner.displayName } }
      : user;
  }

  /** The super-admin, or a refusal; a change must also be same-origin. */
  private async superAdmin(
    request: Request,
    kind: "read" | "change" = "read",
  ): Promise<SessionUser | Response> {
    if (kind === "change" && !sameOrigin(request)) {
      return noStoreJson({ error: "forbidden" }, 403);
    }
    const caller = await this.sessionUser(request);
    if (!caller?.isAdmin) return noStoreJson({ error: "unauthorized" }, 401);
    return caller;
  }

  private aiAccount(userId: unknown): UserRow | undefined {
    return this.sql
      .exec<UserRow>(
        "SELECT * FROM users WHERE id = ? AND provider = ?",
        typeof userId === "string" ? userId : "",
        AI_ACCOUNT_PROVIDER,
      )
      .toArray()[0];
  }

  /**
   * Makes each seat in AI_SEATS that is not one yet, a new account or the
   * account an Agent published under converted in place, and gives a
   * renamed seat its listed name back. A converted account's role goes back
   * to user, so a seat holds no moderator's power.
   */
  private ensureAiSeats(state: DurableObjectStateLike): void {
    state.storage.transactionSync(() => {
      for (const { seat, userId, displayName, formerName } of AI_SEATS) {
        const row = this.sql
          .exec<UserRow>("SELECT * FROM users WHERE id = ?", userId)
          .toArray()[0];
        if (
          row?.provider === AI_ACCOUNT_PROVIDER &&
          row.display_name === displayName
        )
          continue;
        // Only the Agent's account it names is converted: a person's account
        // under a mistyped id, or one renamed since, is left alone.
        if (
          row &&
          row.provider !== AI_ACCOUNT_PROVIDER &&
          row.display_name !== formerName
        )
          continue;
        try {
          if (row)
            this.sql.exec(
              "UPDATE users SET provider = ?, provider_id = ?, email = NULL, role = 'user', display_name = ? WHERE id = ?",
              AI_ACCOUNT_PROVIDER,
              seat,
              displayName,
              userId,
            );
          else
            this.sql.exec(
              "INSERT INTO users(id, provider, provider_id, email, display_name, role, created_at) VALUES (?, ?, ?, NULL, ?, 'user', ?)",
              userId,
              AI_ACCOUNT_PROVIDER,
              seat,
              displayName,
              new Date().toISOString(),
            );
        } catch {
          // A seat that cannot be made (its seat name taken by another
          // row) must not stop every sign-in; it is simply not made.
        }
      }
    });
  }

  /** The seats in AI_SEATS order, with their current display names. */
  private aiAccounts() {
    return AI_SEATS.flatMap(({ seat, userId }) => {
      const row = this.aiAccount(userId);
      return row ? [{ id: row.id, seat, displayName: row.display_name }] : [];
    });
  }

  private async listAiAccounts(request: Request): Promise<Response> {
    const caller = await this.superAdmin(request);
    if (caller instanceof Response) return caller;
    return noStoreJson({ accounts: this.aiAccounts() });
  }

  /**
   * This browser becomes the AI account for the session's usual 30 days.
   * The super-admin's own session is kept beside it, so one click switches
   * back without signing in again.
   */
  private async switchToAiAccount(
    request: Request,
    url: URL,
  ): Promise<Response> {
    const caller = await this.superAdmin(request, "change");
    if (caller instanceof Response) return caller;
    const body = (await request.json().catch(() => null)) as {
      userId?: unknown;
    } | null;
    const account = this.aiAccount(body?.userId);
    if (!account) return noStoreJson({ error: "no-such-ai-account" }, 404);
    // A fresh session for the way back, as long as the AI account's: the
    // one in use now could run out first and leave no way back.
    await this.endSession(
      parseCookies(request.headers.get("Cookie"))[AUTH_SESSION_COOKIE],
    );
    const ownerToken = await this.createSession(caller.id);
    const secure = url.protocol === "https:";
    const response = noStoreJson({ switched: true });
    response.headers.append(
      "Set-Cookie",
      sessionCookie(
        await this.createSession(account.id),
        secure,
        AUTH_SESSION_TTL_SECONDS,
      ),
    );
    response.headers.append(
      "Set-Cookie",
      ownerCookie(ownerToken, secure, AUTH_SESSION_TTL_SECONDS),
    );
    return response;
  }

  /** Back to the super-admin's own session; the AI account's here ends. */
  private async returnToOwner(request: Request, url: URL): Promise<Response> {
    if (!sameOrigin(request)) return noStoreJson({ error: "forbidden" }, 403);
    const cookies = parseCookies(request.headers.get("Cookie"));
    const current = await this.tokenUser(cookies[AUTH_SESSION_COOKIE]);
    const ownerToken = cookies[AUTH_OWNER_COOKIE];
    const owner = await this.tokenUser(ownerToken);
    const secure = url.protocol === "https:";
    // Another tab already switched this browser back.
    if (current?.isAdmin && !owner) return noStoreJson({ returned: true });
    if (!current?.seat) return noStoreJson({ error: "not-switched" }, 409);
    // The AI account's session here ends either way: a browser whose way
    // back has gone (or whose owner is no longer the super-admin) is signed
    // out rather than left as the AI account.
    await this.endSession(cookies[AUTH_SESSION_COOKIE]);
    if (!ownerToken || !owner?.isAdmin) {
      await this.endSession(ownerToken);
      const refused = noStoreJson({ error: "unauthorized" }, 401);
      refused.headers.append("Set-Cookie", sessionCookie("", secure, 0));
      refused.headers.append("Set-Cookie", ownerCookie("", secure, 0));
      return refused;
    }
    const response = noStoreJson({ returned: true });
    response.headers.append(
      "Set-Cookie",
      sessionCookie(ownerToken, secure, AUTH_SESSION_TTL_SECONDS),
    );
    response.headers.append("Set-Cookie", ownerCookie("", secure, 0));
    return response;
  }
}
