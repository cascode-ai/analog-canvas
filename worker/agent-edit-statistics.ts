import { refusesCounting } from "../apps/editor/analytics/routes";
import {
  MAX_AGENT_EDITS,
  readVisitorId,
  recordAgentTally,
  recordAgentTraffic,
  type AgentTrafficTotals,
  type DurableObjectNamespaceLike,
} from "../apps/editor/analytics/worker";
import { releaseAtLeast } from "@icm/agent-adapter";
import { AI_ACCOUNT_PROVIDER, sessionUserOf, type AuthEnv } from "./auth";
import type { DurableStorageLike } from "./agent-session-runtime";

/**
 * What a browser binding a session fixes for Agent edit statistics
 * ([agent-edit-statistics](../docs/specs/agent-edit-statistics.md)): its
 * cohort and the keyed hash of its owner. A session without one is not
 * counted; the account itself is never kept.
 */
export type AgentEditBinding = {
  cohort: "team" | "external";
  owner: string;
};

export type AgentEditStatisticsEnv = {
  /** The key both regions share for session and project hashes. */
  AGENT_STATS_KEY?: string;
  ANALYTICS?: DurableObjectNamespaceLike;
};

/** Carries a router's binding to the session object; never public. */
const AGENT_EDIT_BINDING_HEADER = "x-agent-edit-binding";

const COUNTED_KEY_PREFIX = "agent-edit-counted:";
const TALLIES_KEY = "agent-edit-tallies";
const TRAFFIC_KEY = "agent-traffic-totals";
const TOOL_CALL_KEY_PREFIX = "agent-tool-call:";
const TOOL_TEXT_KEY_PREFIX = "agent-tool-text-seen:";

/** A keyed hash of labelled parts, lowercase hex. */
async function keyedHash(key: string, parts: string[]): Promise<string> {
  const hmac = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    hmac,
    new TextEncoder().encode(JSON.stringify(parts)),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The binding a session's creation or launch approval makes: none without
 * the key or for a request that asks not to be counted. Every other session
 * counts, automated or without a browser; while the account region cannot
 * say who is signed in, it counts as not signed in.
 */
export async function bindAgentEdits(
  request: Request,
  env: AgentEditStatisticsEnv & Partial<AuthEnv>,
  sessionId: string,
): Promise<AgentEditBinding | null> {
  const key = env.AGENT_STATS_KEY;
  if (!key || refusesCounting(request)) return null;
  const user = await sessionUserOf(request, env).catch(() => null);
  const visitor = readVisitorId(request.headers.get("Cookie"));
  const team =
    user !== null &&
    (user.isOwner === true ||
      user.isAdmin ||
      user.role === "moderator" ||
      user.provider === AI_ACCOUNT_PROVIDER);
  return {
    cohort: team ? "team" : "external",
    owner: await keyedHash(
      key,
      user
        ? ["account", user.id]
        : visitor
          ? ["visitor", visitor]
          : ["session", sessionId],
    ),
  };
}

/** The binding a session object was handed, if its router made one. */
export function readAgentEditBinding(
  request: Request,
): AgentEditBinding | undefined {
  try {
    const value = JSON.parse(
      request.headers.get(AGENT_EDIT_BINDING_HEADER) ?? "null",
    ) as Partial<AgentEditBinding> | null;
    return value &&
      (value.cohort === "team" || value.cohort === "external") &&
      typeof value.owner === "string" &&
      /^[0-9a-f]{64}$/u.test(value.owner)
      ? { cohort: value.cohort, owner: value.owner }
      : undefined;
  } catch {
    return undefined;
  }
}

/** A router's headers for a session object, with its binding when made. */
export function bindingHeaders(
  binding: AgentEditBinding | null,
  headers: Record<string, string> = {},
): Record<string, string> {
  return binding
    ? { ...headers, [AGENT_EDIT_BINDING_HEADER]: JSON.stringify(binding) }
    : headers;
}

/** A session's keyed hash, the same for its edits and its traffic. */
function sessionHash(key: string, sessionId: string): Promise<string> {
  return keyedHash(key, ["session", sessionId]);
}

const utcToday = () => new Date().toISOString().slice(0, 10);

/**
 * A session's absolute tallies under one storage key, for a bound session in
 * a keyed region: counts run one at a time and send what they changed to the
 * region's analytics store in the background; the session's end sends them
 * all again, before its storage goes.
 */
abstract class SessionTallies<Tally> {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    protected readonly storage: DurableStorageLike,
    private readonly env: AgentEditStatisticsEnv,
    private readonly storageKey: string,
  ) {}

  /** Run one count after the ones before it; nothing without a binding or key. */
  protected update(
    binding: AgentEditBinding | undefined,
    sessionId: string,
    count: (
      tallies: Record<string, Tally>,
      key: string,
      binding: AgentEditBinding,
    ) => Promise<Record<string, Tally> | undefined>,
  ): Promise<void> {
    const key = this.env.AGENT_STATS_KEY;
    if (!binding || !key) return Promise.resolve();
    const counted = this.queue.then(async () => {
      const tallies =
        (await this.storage.get<Record<string, Tally>>(this.storageKey)) ?? {};
      const changed = await count(tallies, key, binding);
      if (!changed) return;
      await this.storage.put(this.storageKey, tallies);
      void this.send(binding, sessionId, changed);
    });
    this.queue = counted.catch(() => {});
    return counted;
  }

  /** Send every tally again as the session ends, before its storage goes. */
  async flush(
    binding: AgentEditBinding | undefined,
    sessionId: string,
  ): Promise<void> {
    await this.queue;
    if (!binding || !this.env.AGENT_STATS_KEY) return;
    const tallies = await this.storage.get<Record<string, Tally>>(
      this.storageKey,
    );
    if (tallies) void this.send(binding, sessionId, tallies);
  }

  /** Send one tally, named by its slot, as the analytics store takes it. */
  protected abstract record(
    analytics: DurableObjectNamespaceLike,
    slot: string,
    tally: Tally,
    owner: { session: string; cohort: AgentEditBinding["cohort"] },
  ): Promise<void>;

  private async send(
    binding: AgentEditBinding,
    sessionId: string,
    tallies: Record<string, Tally>,
  ): Promise<void> {
    const { ANALYTICS, AGENT_STATS_KEY } = this.env;
    if (!ANALYTICS || !AGENT_STATS_KEY) return;
    const owner = {
      session: await sessionHash(AGENT_STATS_KEY, sessionId),
      cohort: binding.cohort,
    };
    await Promise.all(
      Object.entries(tallies).map(([slot, tally]) =>
        this.record(ANALYTICS, slot, tally, owner).catch((error: unknown) =>
          console.error("Agent statistics tally not sent", error),
        ),
      ),
    );
  }
}

/**
 * One session's edit counts: each request ID at most once, kept as absolute
 * day × project tallies.
 */
export class AgentEditCounter extends SessionTallies<number> {
  constructor(storage: DurableStorageLike, env: AgentEditStatisticsEnv) {
    super(storage, env, TALLIES_KEY);
  }

  /** Count a request's edit of `projectId`, once per request ID. */
  count(
    binding: AgentEditBinding | undefined,
    sessionId: string,
    requestId: string,
    projectId: string,
  ): Promise<void> {
    return this.update(binding, sessionId, async (tallies, key, bound) => {
      const project = await keyedHash(key, ["project", projectId, bound.owner]);
      const marker = COUNTED_KEY_PREFIX + requestId;
      if (await this.storage.get<true>(marker)) return undefined;
      const slot = `${utcToday()} ${project}`;
      tallies[slot] = Math.min((tallies[slot] ?? 0) + 1, MAX_AGENT_EDITS);
      await this.storage.put(marker, true);
      return { [slot]: tallies[slot] };
    });
  }

  protected record(
    analytics: DurableObjectNamespaceLike,
    slot: string,
    edits: number,
    owner: { session: string; cohort: AgentEditBinding["cohort"] },
  ): Promise<void> {
    const [day, project] = slot.split(" ") as [string, string];
    return recordAgentTally(analytics, { day, project, edits, ...owner });
  }
}

/**
 * A body's size in bytes: as declared, else read from a copy made now, before
 * anything reads the body. Agent requests and the relay's JSON answers are
 * bounded, so the copy is too; an event stream, which does not end, counts 0.
 */
export function bodyBytes(message: Request | Response): Promise<number> {
  const declared = message.headers.get("content-length");
  if (declared !== null && /^\d+$/u.test(declared))
    return Promise.resolve(Number(declared));
  if (
    !message.body ||
    message.headers.get("content-type")?.startsWith("text/event-stream")
  )
    return Promise.resolve(0);
  return message
    .clone()
    .arrayBuffer()
    .then((body) => body.byteLength);
}

/** Token estimates of tool arguments (input) and text results (output). */
type ToolTextTokens = { input: number; output: number };

/**
 * What the MCP adapter says of a request (#2795): the tool call it was made
 * for, and one adapter client's running token estimates of the session's
 * completed tool text, under that client's id.
 */
export type AgentToolHeaders = {
  toolCall?: string;
  toolText?: ToolTextTokens & { adapter: string };
};

const TOOL_CALL_ID = /^[\w.:-]{1,128}$/u;
const TOOL_TEXT = /^([\w-]{1,64}),(\d{1,15}),(\d{1,15})$/u;

/** A request's tool headers; one that does not parse is left out. */
export function readAgentToolHeaders(request: Request): AgentToolHeaders {
  const call = request.headers.get("x-agent-tool-call");
  const text = TOOL_TEXT.exec(request.headers.get("x-agent-tool-text") ?? "");
  return {
    ...(call && TOOL_CALL_ID.test(call) ? { toolCall: call } : {}),
    ...(text
      ? {
          toolText: { adapter: text[1]!, input: +text[2]!, output: +text[3]! },
        }
      : {}),
  };
}

/**
 * One request as counted: its bytes, its answer's, its tool headers, and the
 * release of the MCP adapter that paired the session, if one did.
 */
export type AgentRequestTraffic = AgentToolHeaders & {
  requestBytes: number;
  responseBytes: number;
  adapterVersion?: string | null | undefined;
};

/** The first MCP adapter release that names its tool calls (#2795). */
export const TOOL_CALLS_SINCE_MCP = "0.17.138";

const NO_TRAFFIC: AgentTrafficTotals = {
  requests: 0,
  requestBytes: 0,
  responseBytes: 0,
  toolCalls: 0,
  toolCallRequests: 0,
  toolTextInputTokens: 0,
  toolTextOutputTokens: 0,
  mcpRequests: 0,
  legacyMcpRequests: 0,
};

/**
 * One session's Agent API traffic: each request its bearer authenticated,
 * retries included, with its bytes, kept as absolute per-day totals. A tool
 * call counts on the day its id is first seen; tool text counts the growth
 * of each adapter client's running estimates, so a resent or older value
 * adds nothing and a restarted adapter counts from 0. A request of a session
 * an MCP adapter paired is an MCP request, and a legacy one when that
 * adapter predates named tool calls.
 */
export class AgentTrafficCounter extends SessionTallies<AgentTrafficTotals> {
  constructor(storage: DurableStorageLike, env: AgentEditStatisticsEnv) {
    super(storage, env, TRAFFIC_KEY);
  }

  /** Count one authenticated request of a bound session. */
  count(
    binding: AgentEditBinding | undefined,
    sessionId: string,
    request: AgentRequestTraffic,
  ): Promise<void> {
    return this.update(binding, sessionId, async (totals) => {
      const day = utcToday();
      const add = (total: number, more: number) =>
        Math.min(total + more, Number.MAX_SAFE_INTEGER);
      const today = { ...NO_TRAFFIC, ...totals[day] };
      today.requests = add(today.requests, 1);
      today.requestBytes = add(today.requestBytes, request.requestBytes);
      today.responseBytes = add(today.responseBytes, request.responseBytes);
      if (request.adapterVersion) {
        today.mcpRequests = add(today.mcpRequests, 1);
        if (!releaseAtLeast(request.adapterVersion, TOOL_CALLS_SINCE_MCP))
          today.legacyMcpRequests = add(today.legacyMcpRequests, 1);
      }
      if (request.toolCall) {
        today.toolCallRequests = add(today.toolCallRequests, 1);
        if (await this.firstSeen(request.toolCall))
          today.toolCalls = add(today.toolCalls, 1);
      }
      if (request.toolText) {
        const grown = await this.toolTextGrowth(request.toolText);
        today.toolTextInputTokens = add(today.toolTextInputTokens, grown.input);
        today.toolTextOutputTokens = add(
          today.toolTextOutputTokens,
          grown.output,
        );
      }
      totals[day] = today;
      return { [day]: today };
    });
  }

  /** Whether this is the first request naming the tool call. */
  private async firstSeen(toolCall: string): Promise<boolean> {
    const marker = TOOL_CALL_KEY_PREFIX + toolCall;
    if (await this.storage.get<true>(marker)) return false;
    await this.storage.put(marker, true);
    return true;
  }

  /** How far an adapter client's running totals passed what it last sent. */
  private async toolTextGrowth({
    adapter,
    input,
    output,
  }: ToolTextTokens & { adapter: string }): Promise<ToolTextTokens> {
    const key = TOOL_TEXT_KEY_PREFIX + adapter;
    const seen = (await this.storage.get<ToolTextTokens>(key)) ?? {
      input: 0,
      output: 0,
    };
    await this.storage.put(key, {
      input: Math.max(seen.input, input),
      output: Math.max(seen.output, output),
    });
    return {
      input: Math.max(0, input - seen.input),
      output: Math.max(0, output - seen.output),
    };
  }

  protected record(
    analytics: DurableObjectNamespaceLike,
    day: string,
    totals: AgentTrafficTotals,
    owner: { session: string; cohort: AgentEditBinding["cohort"] },
  ): Promise<void> {
    return recordAgentTraffic(analytics, { day, ...owner, ...totals });
  }
}
