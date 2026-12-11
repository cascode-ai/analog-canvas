// Agent session limits (#2830): how many unapproved launches an address may
// hold, and how many active sessions an account or a signed-out address may
// hold. One lease object per limit and key counts them in its own region;
// a session frees its slot as it ends, and a full object asks its holders
// whether they still hold it before refusing. A limit never stands in an
// Agent's way by failing: a lease object that cannot answer refuses nothing.

import type {
  AgentSessionNamespaceLike,
  DurableStorageLike,
} from "./agent-session-runtime";
import { sha256Text } from "./sha256-text";

/** The Worker sets these on session creation and launch approval alone. */
export const LIMIT_ADDRESS_HEADER = "x-agent-limit-address";
export const LIMIT_ACCOUNT_HEADER = "x-agent-limit-account";
/** A lease object's routes. */
export const SESSION_LIMIT_INTERNAL = "/session-limit/";
/** A lease object asks a session whether it still holds that lease. */
export const SESSION_LEASE_CHECK = "/session-lease-check";

const INTERNAL = "https://agent-session.internal";
const LEASES_KEY = "agent-session-limit-leases";
const NAME = /^agent-session-limit-(launch|account|address)-[a-f0-9]{64}$/u;
const KEY = /^[a-f0-9]{64}$/u;
const LEASE_CHECK_MS = 2_000;

type SessionLimit = "launch" | "account" | "address";

/** Spec #2817's values. */
export const SESSION_LIMITS: Record<SessionLimit, number> = {
  launch: 10,
  account: 64,
  address: 32,
};

const MESSAGES: Record<SessionLimit, string> = {
  launch: `This network already has ${SESSION_LIMITS.launch} Canvas tasks waiting for approval. Approve one of their browser pages, or close one: its task lapses within minutes.`,
  account: `This account already has ${SESSION_LIMITS.account} Agent sessions open here. Disconnect one in its Canvas tab's Agent panel, or wait for an idle one to expire.`,
  address: `This network already has ${SESSION_LIMITS.address} Agent sessions open without a signed-in account. Sign in to Canvas (${SESSION_LIMITS.account} per account), Disconnect one in its Canvas tab's Agent panel, or wait for an idle one to expire.`,
};

/** The slots a session holds, by lease object name, and its address key. */
export type HeldSlots = {
  /** Its slot as an unapproved launch, per address. */
  launch?: string;
  /** Its slot as an active session, per account or signed-out address. */
  active?: string;
  /** The keyed address it was opened from, for a launch approved signed out. */
  addressKey?: string;
};

/** A client address or account id as a lease key, never kept in clear. */
export function limitKey(value: string): Promise<string> {
  return sha256Text(`agent-session-limit\n${value}`);
}

/** The keyed account a session or approval counts against. */
export async function accountLimitHeaders(
  account: string | undefined,
): Promise<Record<string, string>> {
  return account ? { [LIMIT_ACCOUNT_HEADER]: await limitKey(account) } : {};
}

/**
 * The network an address counts for: an IPv4 address itself, an IPv6
 * address its /64, the block one subscriber is handed.
 */
export function addressNetwork(address: string): string {
  if (!address.includes(":")) return address;
  const v4 = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/u.exec(address)?.[1];
  if (v4 && /^::ffff:/iu.test(address)) return v4;
  const text = v4 ? `${address.slice(0, -v4.length)}0:0` : address;
  const [head = "", tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array<string>(Math.max(0, zeros)).fill("0")];
  return `${[...groups, ...right]
    .slice(0, 4)
    .map((group) => (parseInt(group, 16) || 0).toString(16))
    .join(":")}::/64`;
}

/**
 * The keys the Worker hands a new session for its limits: the client's
 * network (both regions name its address in cf-connecting-ip; none locally)
 * and the account.
 */
export async function limitHeaders(
  request: Request,
  account?: string,
): Promise<Record<string, string>> {
  const client = request.headers.get("cf-connecting-ip")?.trim();
  const address = client && addressNetwork(client);
  return {
    ...(address ? { [LIMIT_ADDRESS_HEADER]: await limitKey(address) } : {}),
    ...(await accountLimitHeaders(account)),
  };
}

/** A key the Worker set on an internal request, if well formed. */
export function limitKeyIn(headers: Headers, name: string): string | undefined {
  const value = headers.get(name);
  return value && KEY.test(value) ? value : undefined;
}

export function launchSlot(addressKey: string): string {
  return `agent-session-limit-launch-${addressKey}`;
}

/** An active session counts against its account, else its address. */
export function activeSlot(
  accountKey: string | undefined,
  addressKey: string | undefined,
): string | undefined {
  if (accountKey) return `agent-session-limit-account-${accountKey}`;
  return addressKey && `agent-session-limit-address-${addressKey}`;
}

function limitOf(slot: string): SessionLimit | undefined {
  return NAME.exec(slot)?.[1] as SessionLimit | undefined;
}

/** What a refusal says: which limit it reached and how to free a slot. */
export function sessionLimitMessage(slot: string): string {
  return MESSAGES[limitOf(slot) ?? "account"];
}

/**
 * Take a slot for a session; idempotent. False only when the limit is
 * reached and every holder still holds it.
 */
export async function takeSessionSlot(
  namespace: AgentSessionNamespaceLike,
  slot: string,
  session: string,
  until?: number,
): Promise<boolean> {
  if (!limitOf(slot)) return true;
  try {
    const response = await namespace
      .getByName(slot)
      .fetch(`${INTERNAL}${SESSION_LIMIT_INTERNAL}take`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: slot,
          session,
          ...(until === undefined ? {} : { until }),
        }),
      });
    return response.status !== 429;
  } catch {
    return true;
  }
}

/** Free a session's slot; a lost one is reclaimed when the object is full. */
export async function freeSessionSlot(
  namespace: AgentSessionNamespaceLike,
  slot: string,
  session: string,
): Promise<void> {
  await namespace
    .getByName(slot)
    .fetch(`${INTERNAL}${SESSION_LIMIT_INTERNAL}free`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session }),
    })
    .catch(() => undefined);
}

type Lease = { session: string; until?: number };

/** One limit and key's slots, in the lease object named for them. */
export class AgentSessionLeases {
  private queue = Promise.resolve();

  constructor(
    private readonly storage: DurableStorageLike,
    /** This region's sessions, which this object's leases name. */
    private readonly sessions: AgentSessionNamespaceLike | undefined,
  ) {}

  handle(request: Request): Promise<Response> {
    const next = this.queue.then(() => this.handleSerial(request));
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async handleSerial(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname.slice(
      SESSION_LIMIT_INTERNAL.length,
    );
    const body = (await request.json().catch(() => null)) as {
      name?: unknown;
      session?: unknown;
      until?: unknown;
    } | null;
    if (request.method !== "POST" || typeof body?.session !== "string")
      return new Response(null, { status: 400 });
    const session = body.session;
    const now = Date.now();
    let leases = ((await this.storage.get<Lease[]>(LEASES_KEY)) ?? []).filter(
      ({ until }) => until === undefined || until > now,
    );
    if (action === "free") {
      await this.storage.put(
        LEASES_KEY,
        leases.filter((lease) => lease.session !== session),
      );
      return new Response(null, { status: 204 });
    }
    const name = typeof body.name === "string" ? body.name : "";
    const limit = limitOf(name);
    if (action !== "take" || !limit) return new Response(null, { status: 400 });
    const max = SESSION_LIMITS[limit];
    if (!leases.some((lease) => lease.session === session)) {
      if (leases.length >= max) leases = await this.stillHeld(leases, name);
      if (leases.length >= max) {
        await this.storage.put(LEASES_KEY, leases);
        return Response.json({ ok: false }, { status: 429 });
      }
      leases.push({
        session,
        ...(typeof body.until === "number" ? { until: body.until } : {}),
      });
    }
    await this.storage.put(LEASES_KEY, leases);
    return Response.json({ ok: true });
  }

  /**
   * The leases whose sessions still hold them. An unsure answer, or none
   * within LEASE_CHECK_MS, keeps one, so a stuck session never stalls a key.
   */
  private async stillHeld(leases: Lease[], name: string): Promise<Lease[]> {
    const sessions = this.sessions;
    if (!sessions) return leases;
    const held = await Promise.all(
      leases.map(({ session }) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const unanswered = new Promise<boolean>((resolve) => {
          timer = setTimeout(resolve, LEASE_CHECK_MS, true);
        });
        return Promise.race([
          holds(sessions, session, name),
          unanswered,
        ]).finally(() => clearTimeout(timer));
      }),
    );
    return leases.filter((_, index) => held[index]);
  }
}

async function holds(
  sessions: AgentSessionNamespaceLike,
  session: string,
  name: string,
): Promise<boolean> {
  try {
    const response = await sessions
      .getByName(session)
      .fetch(INTERNAL + SESSION_LEASE_CHECK, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
    if (!response.ok) return response.status !== 404;
    return ((await response.json()) as { held?: unknown }).held === true;
  } catch {
    return true;
  }
}
