import type { AgentSessionScope, AgentTransportErrorCode } from "./envelope.js";
import { sha256Hex } from "@icm/derived";
import {
  BROWSER_LAUNCH_GRANT_PREFIX,
  browserLaunchClock,
  type BrowserLaunchClock,
} from "./browser-launch.js";

/**
 * Pure, runtime-agnostic Agent session state machine (WP-WA4). All time is
 * injected (`now`, epoch ms) and all randomness is injected (`random`), so the
 * entire authorization/idempotency/expiry/limit contract is deterministic and
 * fake-time testable without the Cloudflare runtime.
 *
 * Contract source: [`docs/specs/web-agent-session.md`](../../docs/specs/web-agent-session.md).
 * The machine never inspects or persists a Project and never creates an actor or
 * edit — it only authenticates, authorizes, deduplicates, expires, and rate
 * limits. Secrets are stored as verifiers and compared in constant time.
 */

export type AgentSessionStatus = "active" | "paused" | "revoked";

export interface AgentSessionLimits {
  /** Short hand-off claim lifetime. */
  claimTtlMs: number;
  /**
   * After its first redemption a Claim answers only the same adapter's retry
   * (a lost response), and only this long. Absent in older persisted limits.
   */
  claimRetryGraceMs?: number;
  /** Capability token lifetime. */
  tokenTtlMs: number;
  /** Sliding inactivity timeout; every credential also requires a live session. */
  sessionTtlMs: number;
  /**
   * How long after the last Agent operation or edit a person merely present
   * in the paired editor keeps renewing the session, so a forgotten open tab
   * still expires. Absent in older persisted limits.
   */
  presenceCapMs?: number;
  /** Hard request-body ceiling before any forward. */
  maxRequestBytes: number;
  /** Hard browser relay envelope ceiling (request or response). */
  maxMessageBytes: number;
  /** Sliding request rate limit. */
  rateLimit: { windowMs: number; maxRequests: number };
  /** How long a completed requestId result is served as idempotent. */
  resultCacheTtlMs: number;
  /** Maximum count and aggregate serialized bytes retained in relay memory. */
  resultCacheMaxEntries: number;
  resultCacheMaxBytes: number;
}

const CLAIM_RETRY_GRACE_MS = 2 * 60 * 1000;

export const DEFAULT_AGENT_SESSION_LIMITS: AgentSessionLimits = {
  claimTtlMs: 30 * 60 * 1000,
  claimRetryGraceMs: CLAIM_RETRY_GRACE_MS,
  tokenTtlMs: 8 * 60 * 60 * 1000,
  sessionTtlMs: 30 * 60 * 1000,
  // The bearer lifetime: presence alone never outlives what an Agent that
  // stopped working could still use.
  presenceCapMs: 8 * 60 * 60 * 1000,
  // A file-resource request or response carries up to 10 MB decoded
  // (AGENT_FILE_RESOURCE_MAX_BYTES), about 13.4 MB as base64; leave room for
  // the typed envelope. The platform's own ceiling is a 32 MiB WebSocket
  // message into the Durable Object, and 128 MB of memory for the relay's
  // copies. At 3 and 6 MB these held files to 1.5 MB.
  maxRequestBytes: 16_000_000,
  maxMessageBytes: 16_000_000,
  rateLimit: { windowMs: 60_000, maxRequests: 60 },
  resultCacheTtlMs: 5 * 60 * 1000,
  resultCacheMaxEntries: 32,
  resultCacheMaxBytes: 16_000_000,
};

/** Secrets returned once when a session is created. */
export interface CreatedAgentSession {
  sessionId: string;
  editorSecret: string;
  claimCode: string;
  claimExpiresAt: number;
  expiresAt: number;
}

/** A successfully redeemed claim yields a bearer token, returned once. */
export interface RedeemedAgentClaim {
  agentToken: string;
  tokenExpiresAt: number;
  connectorToken: string;
  connectorExpiresAt: number;
  scopes: AgentSessionScope[];
}

export interface AuthorizedAgent {
  sessionId: string;
  scopes: AgentSessionScope[];
  expiresAt: number;
}

export type SessionAuthorizationResult =
  | { ok: true; session: AuthorizedAgent }
  | { ok: false; code: AgentTransportErrorCode };

export type RequestBeginResult =
  | { kind: "cached"; result: unknown }
  | { kind: "proceed" }
  | { kind: "rejected"; code: AgentTransportErrorCode };

interface ClaimRecord {
  codeVerifier: string;
  expiresAt: number;
  /** Retained only to distinguish an unclaimed session in persisted state. */
  used: boolean;
  /** First redemption; absent in Claims redeemed before single use. */
  redeemedAt?: number;
  /** Verifier of the redemption key the first redeemer named, if any. */
  redeemedBy?: string;
}

/**
 * Credentials a later redemption replaced while they were live, so their
 * holder learns it was taken over instead of guessing at a stale token.
 */
interface ReplacedCredential {
  connector: string;
  token?: string;
}

const REPLACED_CREDENTIAL_LIMIT = 4;

interface TokenRecord {
  verifier: string;
  scopes: AgentSessionScope[];
  expiresAt: number;
}

/** A browser launch's grant deadline, which its open page renews (#2828). */
interface LaunchRecord {
  expiresAt: number;
  /** No renewal reaches past this. */
  deadline: number;
  /** How far past each renewal the grant lives. */
  renewalMs: number;
}

/** What a launch created before renewal lived: 90 s, unrenewable. */
const LEGACY_LAUNCH_MS = 90_000;

interface ConnectorRecord {
  verifier: string;
  expiresAt: number;
}

interface RateWindow {
  windowStart: number;
  count: number;
}

interface CachedResult {
  /** Omitted for one-shot artifacts so the relay never retains their bytes. */
  result?: unknown;
  unavailable?: true;
  completedAt: number;
  payloadHash: string;
  byteLength: number;
}

interface PendingRequest {
  payloadHash: string;
  startedAt: number;
  completedAt?: number;
  /** Read-only requests may be retried after eviction and need no durable ID. */
  replayMode?: "read" | "write";
  circuitWriteSucceeded?: true;
}

/**
 * A completed write's request identity, kept for the rest of the session so
 * a retry is never executed again. The host stores each one once, outside
 * the session state (`completedRequestsToStore`, `recallRequest`).
 */
export interface CompletedAgentRequest {
  payloadHash: string;
  startedAt: number;
  completedAt: number;
  circuitWriteSucceeded?: true;
}

interface SessionInternals {
  contextRevision?: string;
  sessionId: string;
  editorSecretVerifier: string;
  projectSessionId: string;
  projectId: string;
  documentIds: Set<string>;
  scopes: AgentSessionScope[];
  status: AgentSessionStatus;
  expiresAt: number;
  /** The last Agent operation, edit or explicit keep-alive; not presence. */
  activityAt: number;
  claim: ClaimRecord | null;
  token: TokenRecord | null;
  launch: LaunchRecord | null;
  connector: ConnectorRecord | null;
  replaced: ReplacedCredential[];
  rateWindow: RateWindow;
  cache: Map<string, CachedResult>;
  pending: Map<string, PendingRequest>;
}

/** Constant-time string equality for equal-length high-entropy secrets. */
export function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

function secretVerifier(secret: string): string {
  return sha256Hex(secret);
}

export interface PersistedAgentSessionState {
  contextRevision?: string;
  version: 1;
  limits: AgentSessionLimits;
  sessionId: string;
  editorSecretVerifier: string;
  projectSessionId: string;
  projectId: string;
  documentIds: string[];
  scopes: AgentSessionScope[];
  status: AgentSessionStatus;
  expiresAt: number;
  /** Optional for sessions persisted before presence renewal. */
  activityAt?: number;
  claim: ClaimRecord | null;
  token: TokenRecord | null;
  /** A browser launch's grant deadline; absent before renewal and off launches. */
  launch?: LaunchRecord;
  /** Optional for backward-compatible restore of pre-M4 Durable Object state. */
  connector?: ConnectorRecord | null;
  /** Optional for states saved before takeover was reported. */
  replaced?: ReplacedCredential[];
  rateWindow: RateWindow;
  /**
   * Write requests in flight. States saved before completed writes were
   * stored apart also list those; restore offers them to be stored.
   */
  requestLedger?: Array<[string, PendingRequest]>;
}

export interface CreateAgentSessionOptions {
  limits?: Partial<AgentSessionLimits>;
  sessionId?: string;
  browserLaunch?: boolean;
  /** A launch's lifetime; real time unless a test relay shortens it. */
  launchClock?: BrowserLaunchClock;
  projectSessionId: string;
  projectId: string;
  documentIds: readonly string[];
  scopes: readonly AgentSessionScope[];
  now: number;
  random: () => string;
}

export class AgentSessionMachine {
  get contextRevision(): string | undefined {
    return this.internals.contextRevision;
  }

  /** The authenticated browser supplies context; pairing survives Project changes. */
  bindContext(
    contextRevision: string,
    projectId: string,
    documentIds: readonly string[],
  ): void {
    this.internals.contextRevision = contextRevision;
    this.internals.projectId = projectId;
    this.internals.documentIds = new Set(documentIds);
  }
  private readonly activeRequests = new Set<string>();
  /** Completed writes brought back from the host's store for one retry. */
  private readonly recalledRequests = new Set<string>();

  private constructor(
    private readonly limits: AgentSessionLimits,
    private readonly internals: SessionInternals,
    private readonly random: () => string,
  ) {}

  /**
   * Create a session bound to an immutable `projectSessionId`, a Project
   * identity, and the authorized Document set. Plaintext secrets are returned
   * once; only verifiers are retained. The granted scopes are carried into any
   * token minted at claim redemption.
   */
  static create(options: CreateAgentSessionOptions): {
    machine: AgentSessionMachine;
    session: CreatedAgentSession;
  } {
    const limits = { ...DEFAULT_AGENT_SESSION_LIMITS, ...options.limits };
    const sessionId = options.sessionId ?? options.random();
    const editorSecret = options.browserLaunch
      ? BROWSER_LAUNCH_GRANT_PREFIX + options.random()
      : options.random();
    const claimCode = options.random();
    const claimExpiresAt = options.now + limits.claimTtlMs;
    const expiresAt = options.now + limits.sessionTtlMs;
    const launchClock = options.launchClock ?? browserLaunchClock();
    const machine = new AgentSessionMachine(
      limits,
      {
        sessionId,
        editorSecretVerifier: secretVerifier(editorSecret),
        projectSessionId: options.projectSessionId,
        projectId: options.projectId,
        documentIds: new Set(options.documentIds),
        scopes: [...options.scopes],
        status: "active",
        expiresAt,
        activityAt: options.now,
        claim: {
          codeVerifier: secretVerifier(claimCode),
          expiresAt: claimExpiresAt,
          used: false,
        },
        token: null,
        launch: options.browserLaunch
          ? {
              expiresAt: options.now + launchClock.renewalMs,
              deadline: options.now + launchClock.maxMs,
              renewalMs: launchClock.renewalMs,
            }
          : null,
        connector: null,
        replaced: [],
        rateWindow: { windowStart: options.now, count: 0 },
        cache: new Map(),
        pending: new Map(),
      },
      options.random,
    );
    return {
      machine,
      session: {
        sessionId,
        editorSecret,
        claimCode,
        claimExpiresAt,
        expiresAt,
      },
    };
  }

  get sessionId(): string {
    return this.internals.sessionId;
  }

  get projectId(): string {
    return this.internals.projectId;
  }

  get projectSessionId(): string {
    return this.internals.projectSessionId;
  }

  /** The editor's order: its first Cell is an Agent's default. */
  get documentIds(): string[] {
    return [...this.internals.documentIds];
  }

  get scopes(): AgentSessionScope[] {
    return [...this.internals.scopes];
  }

  get expiresAt(): number {
    return this.internals.expiresAt;
  }

  /** Whether this session currently has a live Agent capability. */
  get claimed(): boolean {
    return this.paired && this.internals.token !== null;
  }

  /** Whether an Agent has redeemed this session's Claim, live or not. */
  get paired(): boolean {
    return this.internals.claim?.used === true;
  }

  static restore(
    state: PersistedAgentSessionState,
    random: () => string,
    now: number,
  ): AgentSessionMachine {
    if (state.version !== 1) {
      throw new Error("Unsupported Agent session state version");
    }
    // Old persisted sessions used a seven-day absolute lifetime. Cap their
    // remaining window on first restore; never resurrect an expired session.
    const limits = {
      ...DEFAULT_AGENT_SESSION_LIMITS,
      ...structuredClone(state.limits),
    };
    limits.sessionTtlMs = Math.min(
      limits.sessionTtlMs,
      DEFAULT_AGENT_SESSION_LIMITS.sessionTtlMs,
    );
    return new AgentSessionMachine(
      limits,
      {
        sessionId: state.sessionId,
        editorSecretVerifier: state.editorSecretVerifier,
        projectSessionId: state.projectSessionId,
        projectId: state.projectId,
        ...(state.contextRevision
          ? { contextRevision: state.contextRevision }
          : {}),
        documentIds: new Set(state.documentIds),
        scopes: [...state.scopes],
        status: state.status,
        expiresAt: Math.min(state.expiresAt, now + limits.sessionTtlMs),
        // Before presence, the idle deadline was always the last activity
        // plus the idle window.
        activityAt: state.activityAt ?? state.expiresAt - limits.sessionTtlMs,
        claim: state.claim ? { ...state.claim } : null,
        token: state.token
          ? { ...state.token, scopes: [...state.token.scopes] }
          : null,
        launch: state.launch
          ? { ...state.launch }
          : AgentSessionMachine.legacyLaunch(state),
        connector: state.connector ? { ...state.connector } : null,
        replaced: (state.replaced ?? []).map((value) => ({ ...value })),
        rateWindow: { ...state.rateWindow },
        // Project-bearing responses remain process-local. Only request IDs,
        // payload hashes, and timestamps survive to preserve at-most-once
        // execution without retaining Snapshot/render bodies. Completed
        // writes an older state still lists wait in `pending` until the host
        // stores them.
        cache: new Map(),
        pending: new Map(
          (state.requestLedger ?? []).map(([id, value]) => [id, { ...value }]),
        ),
      },
      random,
    );
  }

  /** A launch saved before renewal keeps its 90 s from creation. */
  private static legacyLaunch(
    state: PersistedAgentSessionState,
  ): LaunchRecord | null {
    if (!state.claim) return null;
    const expiresAt =
      state.claim.expiresAt - state.limits.claimTtlMs + LEGACY_LAUNCH_MS;
    return { expiresAt, deadline: expiresAt, renewalMs: 0 };
  }

  serialize(): PersistedAgentSessionState {
    return {
      version: 1,
      limits: structuredClone(this.limits),
      sessionId: this.internals.sessionId,
      editorSecretVerifier: this.internals.editorSecretVerifier,
      projectSessionId: this.internals.projectSessionId,
      projectId: this.internals.projectId,
      ...(this.contextRevision
        ? { contextRevision: this.contextRevision }
        : {}),
      documentIds: this.documentIds,
      scopes: this.scopes,
      status: this.internals.status,
      expiresAt: this.internals.expiresAt,
      activityAt: this.internals.activityAt,
      claim: this.internals.claim ? { ...this.internals.claim } : null,
      token: this.internals.token
        ? { ...this.internals.token, scopes: [...this.internals.token.scopes] }
        : null,
      ...(this.internals.launch
        ? { launch: { ...this.internals.launch } }
        : {}),
      connector: this.internals.connector
        ? { ...this.internals.connector }
        : null,
      ...(this.internals.replaced.length
        ? { replaced: this.internals.replaced.map((value) => ({ ...value })) }
        : {}),
      rateWindow: { ...this.internals.rateWindow },
      // Completed writes are stored apart, one record each, so the state
      // stays the same size however many writes a session completes.
      requestLedger: [...this.internals.pending.entries()]
        .filter(
          ([, value]) =>
            value.replayMode !== "read" && value.completedAt === undefined,
        )
        .map(([id, value]) => [id, { ...value }]),
    };
  }

  /** Visible status at `now`, deriving `expired` from the session lifetime. */
  statusAt(now: number): AgentSessionStatus | "expired" {
    if (this.internals.status === "revoked") return "revoked";
    if (now >= this.internals.expiresAt) return "expired";
    return this.internals.status;
  }

  /** Only admitted operations or authenticated human edits count as activity. */
  recordActivity(now: number): boolean {
    if (!this.extendIdleDeadline(now)) return false;
    this.internals.activityAt = Math.max(this.internals.activityAt, now);
    return true;
  }

  /**
   * A person present in the paired editor, reading or reviewing: renews the
   * idle deadline as activity does, but only within the presence cap after
   * the last real activity, so a forgotten open tab still expires.
   */
  recordPresence(now: number): boolean {
    const cap =
      this.limits.presenceCapMs ?? DEFAULT_AGENT_SESSION_LIMITS.presenceCapMs!;
    if (now - this.internals.activityAt >= cap) return false;
    return this.extendIdleDeadline(now);
  }

  private extendIdleDeadline(now: number): boolean {
    if (this.lifecycleCode(now)) return false;
    this.internals.expiresAt = Math.max(
      this.internals.expiresAt,
      now + this.limits.sessionTtlMs,
    );
    if (this.internals.connector) {
      this.internals.connector.expiresAt = this.internals.expiresAt;
    }
    return true;
  }

  /** Authenticate the browser WebSocket channel with the editor secret. */
  authorizeEditor(secret: string): boolean {
    return (
      !secret.startsWith(BROWSER_LAUNCH_GRANT_PREFIX) &&
      constantTimeEqual(
        secretVerifier(secret),
        this.internals.editorSecretVerifier,
      )
    );
  }

  matchesBrowserLaunchGrant(grant: string, now: number): boolean {
    return (
      grant.startsWith(BROWSER_LAUNCH_GRANT_PREFIX) &&
      !!this.internals.claim?.used &&
      this.statusAt(now) === "active" &&
      this.browserLaunchOpen(now) &&
      constantTimeEqual(
        secretVerifier(grant),
        this.internals.editorSecretVerifier,
      )
    );
  }

  /**
   * Whether the launch's last renewal still holds. It outlasts approval by
   * at most one renewal, which covers the approved tab opening the editor.
   */
  browserLaunchOpen(now: number): boolean {
    return !!this.internals.launch && now < this.internals.launch.expiresAt;
  }

  /**
   * The open approval page keeps an unused grant alive one renewal past now,
   * never past its deadline. Returns the new expiry, or null for a grant
   * that is used, unknown or already lapsed.
   */
  renewBrowserLaunch(grant: string, now: number): number | null {
    const launch = this.internals.launch;
    if (!launch || !this.matchesBrowserLaunchGrant(grant, now)) return null;
    launch.expiresAt = Math.min(
      launch.deadline,
      Math.max(launch.expiresAt, now + launch.renewalMs),
    );
    return launch.expiresAt;
  }

  /** A launch grant has no Editor authority and can be exchanged exactly once. */
  approveBrowserLaunch(grant: string, now: number): string | null {
    if (!this.matchesBrowserLaunchGrant(grant, now)) return null;
    const secret = this.random();
    this.internals.editorSecretVerifier = secretVerifier(secret);
    return secret;
  }

  /**
   * Exchange a valid hand-off claim for a scoped capability token. A Claim
   * is redeemed once: afterwards only a retry by the same redeemer within
   * the grace window is answered, with fresh credentials that replace the
   * previous ones. A redeemer that named no key (older adapters, raw HTTP)
   * cannot be told apart, so a retry that names none is answered too.
   */
  redeemClaim(
    code: string,
    now: number,
    redemptionKey?: string,
  ):
    | { ok: true; claim: RedeemedAgentClaim }
    | { ok: false; code: AgentTransportErrorCode } {
    const refusal = this.claimRefusal(code, now, redemptionKey);
    if (refusal) return { ok: false, code: refusal };
    const claim = this.internals.claim!;
    if (!claim.used) {
      claim.used = true;
      claim.redeemedAt = now;
      if (redemptionKey !== undefined)
        claim.redeemedBy = secretVerifier(redemptionKey);
    }

    this.recordActivity(now);
    if (this.internals.connector) {
      this.internals.replaced = [
        ...this.internals.replaced,
        {
          connector: this.internals.connector.verifier,
          ...(this.internals.token
            ? { token: this.internals.token.verifier }
            : {}),
        },
      ].slice(-REPLACED_CREDENTIAL_LIMIT);
    }
    const connectorToken = this.random();
    const connectorExpiresAt = this.internals.expiresAt;
    this.internals.connector = {
      verifier: secretVerifier(connectorToken),
      expiresAt: connectorExpiresAt,
    };
    const bearer = this.mintBearer(now);
    return {
      ok: true,
      claim: {
        ...bearer,
        connectorToken,
        connectorExpiresAt,
      },
    };
  }

  /**
   * Why redeeming this claim now would be refused, or null; redeems nothing,
   * so a check made before redemption leaves the Claim as it was.
   */
  claimRefusal(
    code: string,
    now: number,
    redemptionKey?: string,
  ): AgentTransportErrorCode | null {
    const lifecycle = this.lifecycleCode(now);
    if (lifecycle) return lifecycle;
    const claim = this.internals.claim;
    if (!claim || !constantTimeEqual(secretVerifier(code), claim.codeVerifier))
      return "CLAIM_INVALID";
    if (now >= claim.expiresAt) return "CLAIM_EXPIRED";
    if (!claim.used) return null;
    const redeemer =
      redemptionKey === undefined ? undefined : secretVerifier(redemptionKey);
    const grace = this.limits.claimRetryGraceMs ?? CLAIM_RETRY_GRACE_MS;
    const sameRedeemer =
      claim.redeemedBy === undefined || redeemer === undefined
        ? claim.redeemedBy === redeemer
        : constantTimeEqual(redeemer, claim.redeemedBy);
    const retry =
      claim.redeemedAt !== undefined &&
      now - claim.redeemedAt < grace &&
      sameRedeemer;
    return retry ? null : "CLAIM_ALREADY_REDEEMED";
  }

  /** Why resuming this connector now would be refused, or null. */
  connectorRefusal(
    connectorToken: string,
    now: number,
  ): AgentTransportErrorCode | null {
    const lifecycle = this.lifecycleCode(now);
    if (lifecycle) return lifecycle;
    const connector = this.internals.connector;
    const verifier = secretVerifier(connectorToken);
    if (!connector || !constantTimeEqual(verifier, connector.verifier))
      return this.replacedBy("connector", verifier)
        ? "SESSION_TAKEN_OVER"
        : "CONNECTOR_INVALID";
    return now >= connector.expiresAt ? "CONNECTOR_EXPIRED" : null;
  }

  /** Exchange a persistent connector secret for a fresh short-lived bearer. */
  resumeConnector(
    connectorToken: string,
    now: number,
  ):
    | { ok: true; claim: RedeemedAgentClaim }
    | { ok: false; code: AgentTransportErrorCode } {
    const refusal = this.connectorRefusal(connectorToken, now);
    if (refusal) return { ok: false, code: refusal };
    const connector = this.internals.connector!;
    return {
      ok: true,
      claim: {
        ...this.mintBearer(now),
        connectorToken,
        connectorExpiresAt: connector.expiresAt,
      },
    };
  }

  /** Validate an Agent bearer token and return the authorized session. */
  authorize(token: string, now: number): SessionAuthorizationResult {
    const auth = this.authorizeStatus(token, now);
    if (!auth.ok) return auth;
    if (this.internals.status === "paused") {
      return { ok: false, code: "SESSION_PAUSED" };
    }
    return auth;
  }

  /** A paused session may inspect its status without resuming or renewing it. */
  authorizeStatus(token: string, now: number): SessionAuthorizationResult {
    const lifecycle = this.lifecycleCode(now);
    if (lifecycle) return { ok: false, code: lifecycle };
    const record = this.internals.token;
    const verifier = secretVerifier(token);
    if (!record || !constantTimeEqual(verifier, record.verifier)) {
      return {
        ok: false,
        code: this.replacedBy("token", verifier)
          ? "SESSION_TAKEN_OVER"
          : "TOKEN_INVALID",
      };
    }
    if (now >= record.expiresAt) return { ok: false, code: "TOKEN_EXPIRED" };
    return {
      ok: true,
      session: {
        sessionId: this.internals.sessionId,
        scopes: [...record.scopes],
        expiresAt: record.expiresAt,
      },
    };
  }

  /** Require a scope on an already-authorized session. */
  assertScope(
    scopes: readonly AgentSessionScope[],
    required: AgentSessionScope,
  ): { ok: true } | { ok: false; code: AgentTransportErrorCode } {
    return this.assertScopes(scopes, [required]);
  }

  /** Require every scope an operation needs. */
  assertScopes(
    scopes: readonly AgentSessionScope[],
    required: readonly AgentSessionScope[],
  ): { ok: true } | { ok: false; code: AgentTransportErrorCode } {
    return required.every((scope) => scopes.includes(scope))
      ? { ok: true }
      : { ok: false, code: "TOKEN_SCOPE_INSUFFICIENT" };
  }

  assertDocument(
    projectId: string,
    documentId: string,
  ): { ok: true } | { ok: false; code: AgentTransportErrorCode } {
    return projectId === this.internals.projectId &&
      this.internals.documentIds.has(documentId)
      ? { ok: true }
      : { ok: false, code: "TOKEN_SCOPE_INSUFFICIENT" };
  }

  /** Only the trusted browser transport calls this, never an Agent request. */
  updateEditorDocuments(
    projectId: string,
    documentIds: readonly string[],
  ): boolean {
    if (projectId !== this.internals.projectId || documentIds.length === 0)
      return false;
    const next = [...new Set(documentIds)];
    if (JSON.stringify(next) === JSON.stringify(this.documentIds)) return false;
    this.internals.documentIds = new Set(next);
    return true;
  }

  /**
   * Begin a forwarded request: reject on pause/revoke/expiry/rate-limit, serve a
   * cached terminal result for a repeated `requestId`, or allow the forward to
   * proceed. A completed write never runs again; an evicted read may. For a
   * request ID it does not hold, the host first recalls any stored record.
   */
  beginRequest(
    requestId: string,
    now: number,
    payloadHash = requestId,
    replayMode: "read" | "write" = "write",
  ): RequestBeginResult {
    const lifecycle = this.lifecycleCode(now);
    if (lifecycle) return { kind: "rejected", code: lifecycle };
    if (this.internals.status === "paused") {
      return { kind: "rejected", code: "SESSION_PAUSED" };
    }
    const cached = this.internals.cache.get(requestId);
    if (cached && now - cached.completedAt < this.limits.resultCacheTtlMs) {
      if (cached.unavailable) {
        return cached.payloadHash === payloadHash
          ? { kind: "rejected", code: "REQUEST_RESULT_UNAVAILABLE" }
          : { kind: "rejected", code: "REQUEST_ID_REUSED" };
      }
      return cached.payloadHash === payloadHash
        ? { kind: "cached", result: cached.result }
        : { kind: "rejected", code: "REQUEST_ID_REUSED" };
    }
    if (cached) this.internals.cache.delete(requestId);
    const pending = this.internals.pending.get(requestId);
    if (pending) {
      if (pending.payloadHash !== payloadHash) {
        return { kind: "rejected", code: "REQUEST_ID_REUSED" };
      }
      if (pending.completedAt !== undefined) {
        return { kind: "rejected", code: "REQUEST_RESULT_UNAVAILABLE" };
      }
      if (this.activeRequests.has(requestId)) {
        return { kind: "rejected", code: "REQUEST_IN_PROGRESS" };
      }
      this.activeRequests.add(requestId);
      return { kind: "proceed" };
    }
    const { rateLimit } = this.limits;
    const window = this.internals.rateWindow;
    if (now - window.windowStart >= rateLimit.windowMs) {
      window.windowStart = now;
      window.count = 0;
    }
    if (window.count >= rateLimit.maxRequests) {
      return { kind: "rejected", code: "RATE_LIMITED" };
    }
    window.count += 1;
    this.internals.pending.set(requestId, {
      payloadHash,
      startedAt: now,
      replayMode,
    });
    this.activeRequests.add(requestId);
    return { kind: "proceed" };
  }

  /** Cache a terminal forwarded result for idempotent replay. */
  completeRequest(
    requestId: string,
    result: unknown,
    now: number,
    circuitWriteSucceeded = false,
  ): void {
    const pending = this.internals.pending.get(requestId);
    this.activeRequests.delete(requestId);
    if (pending?.replayMode === "read")
      this.internals.pending.delete(requestId);
    else
      this.internals.pending.set(requestId, {
        payloadHash: pending?.payloadHash ?? requestId,
        startedAt: pending?.startedAt ?? now,
        completedAt: now,
        replayMode: "write",
        ...(circuitWriteSucceeded ? { circuitWriteSucceeded: true } : {}),
      });
    const byteLength = new TextEncoder().encode(
      JSON.stringify(result),
    ).byteLength;
    if (byteLength > this.limits.resultCacheMaxBytes) return;
    this.internals.cache.set(requestId, {
      result,
      completedAt: now,
      payloadHash: pending?.payloadHash ?? requestId,
      byteLength,
    });
    let totalBytes = [...this.internals.cache.values()].reduce(
      (total, entry) => total + entry.byteLength,
      0,
    );
    while (
      this.internals.cache.size > this.limits.resultCacheMaxEntries ||
      totalBytes > this.limits.resultCacheMaxBytes
    ) {
      const oldestId = this.internals.cache.keys().next().value;
      if (oldestId === undefined) break;
      const oldest = this.internals.cache.get(oldestId);
      this.internals.cache.delete(oldestId);
      totalBytes -= oldest?.byteLength ?? 0;
    }
  }

  /**
   * Complete a request without retaining exported bytes or an oversized receipt:
   * a retry with the same requestId is rejected instead of replaying a stale
   * browser artifact through the Durable Object.
   */
  completeRequestWithoutResult(
    requestId: string,
    now: number,
    circuitWriteSucceeded = false,
  ): void {
    const pending = this.internals.pending.get(requestId);
    this.activeRequests.delete(requestId);
    if (pending?.replayMode === "read")
      this.internals.pending.delete(requestId);
    else
      this.internals.pending.set(requestId, {
        payloadHash: pending?.payloadHash ?? requestId,
        startedAt: pending?.startedAt ?? now,
        completedAt: now,
        replayMode: "write",
        ...(circuitWriteSucceeded ? { circuitWriteSucceeded: true } : {}),
      });
    if (circuitWriteSucceeded && pending?.replayMode === "write") return;
    this.internals.cache.set(requestId, {
      unavailable: true,
      completedAt: now,
      payloadHash: pending?.payloadHash ?? requestId,
      byteLength: 0,
    });
  }

  failRequest(requestId: string, forget = true): void {
    this.activeRequests.delete(requestId);
    if (forget) this.internals.pending.delete(requestId);
  }

  /** Whether this machine holds the request ID, in flight or completed. */
  holdsRequest(requestId: string): boolean {
    return this.internals.pending.has(requestId);
  }

  /**
   * Completed writes for the host to store, each once under its own key,
   * before it stores `serialize()`, which leaves them out. A record recalled
   * from that store is not offered again.
   */
  completedRequestsToStore(): Array<[string, CompletedAgentRequest]> {
    const completed: Array<[string, CompletedAgentRequest]> = [];
    for (const [requestId, value] of this.internals.pending) {
      if (
        value.completedAt === undefined ||
        value.replayMode === "read" ||
        this.recalledRequests.has(requestId)
      )
        continue;
      completed.push([
        requestId,
        {
          payloadHash: value.payloadHash,
          startedAt: value.startedAt,
          completedAt: value.completedAt,
          ...(value.circuitWriteSucceeded
            ? { circuitWriteSucceeded: true }
            : {}),
        },
      ]);
    }
    return completed;
  }

  /**
   * The host has stored these completed writes: drop them from memory, with
   * every record recalled from the store. A retry recalls its record again.
   */
  forgetStoredRequests(requestIds: Iterable<string>): void {
    for (const requestId of [...requestIds, ...this.recalledRequests]) {
      if (this.internals.pending.get(requestId)?.completedAt !== undefined)
        this.internals.pending.delete(requestId);
    }
    this.recalledRequests.clear();
  }

  /**
   * Bring back a completed write the host stored, for a request ID this
   * machine no longer holds, so `beginRequest` answers a retry as before:
   * `REQUEST_RESULT_UNAVAILABLE`, or `REQUEST_ID_REUSED` for another payload.
   */
  recallRequest(requestId: string, record: CompletedAgentRequest): void {
    if (this.internals.pending.has(requestId)) return;
    this.internals.pending.set(requestId, {
      payloadHash: record.payloadHash,
      startedAt: record.startedAt,
      completedAt: record.completedAt,
      replayMode: "write",
    });
    this.recalledRequests.add(requestId);
  }

  /** Enforce the relay-level request-size ceiling. */
  checkSize(
    bytes: number,
  ): { ok: true } | { ok: false; code: AgentTransportErrorCode } {
    return bytes > this.limits.maxRequestBytes
      ? { ok: false, code: "REQUEST_TOO_LARGE" }
      : { ok: true };
  }

  checkMessageSize(
    bytes: number,
  ): { ok: true } | { ok: false; code: AgentTransportErrorCode } {
    return bytes > this.limits.maxMessageBytes
      ? { ok: false, code: "MESSAGE_TOO_LARGE" }
      : { ok: true };
  }

  pause(): void {
    if (this.internals.status === "active") this.internals.status = "paused";
  }

  resume(): void {
    if (this.internals.status === "paused") this.internals.status = "active";
  }

  revoke(): void {
    this.internals.status = "revoked";
  }

  /**
   * Project replacement terminates the session (document.replaced). The old token
   * can never address the new Project; the user must authorize a new session.
   */
  replaceProject(): void {
    this.internals.status = "revoked";
    this.internals.token = null;
    this.internals.connector = null;
    this.internals.claim = null;
  }

  private mintBearer(
    now: number,
  ): Pick<RedeemedAgentClaim, "agentToken" | "tokenExpiresAt" | "scopes"> {
    const agentToken = this.random();
    // Rotation is independent of the sliding idle deadline. Authorization
    // checks the session first, so an idle-expired bearer has no authority.
    const tokenExpiresAt = now + this.limits.tokenTtlMs;
    this.internals.token = {
      verifier: secretVerifier(agentToken),
      scopes: [...this.internals.scopes],
      expiresAt: tokenExpiresAt,
    };
    return {
      agentToken,
      tokenExpiresAt,
      scopes: [...this.internals.scopes],
    };
  }

  private replacedBy(kind: "connector" | "token", verifier: string): boolean {
    return this.internals.replaced.some((replaced) => {
      const previous = replaced[kind];
      return previous !== undefined && constantTimeEqual(verifier, previous);
    });
  }

  private lifecycleCode(now: number): AgentTransportErrorCode | null {
    if (this.internals.status === "revoked") return "SESSION_REVOKED";
    if (now >= this.internals.expiresAt) return "SESSION_EXPIRED";
    return null;
  }
}
