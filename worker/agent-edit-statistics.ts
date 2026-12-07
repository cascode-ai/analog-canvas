import { countable } from "../apps/editor/analytics/routes";
import {
  MAX_AGENT_EDITS,
  readVisitorId,
  recordAgentTally,
  type DurableObjectNamespaceLike,
} from "../apps/editor/analytics/worker";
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
export const AGENT_EDIT_BINDING_HEADER = "x-agent-edit-binding";

const COUNTED_KEY_PREFIX = "agent-edit-counted:";
const TALLIES_KEY = "agent-edit-tallies";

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
 * The binding a browser's request makes, under the visitor counting rules:
 * none without the key, for a request not counted, or while the account
 * region cannot say who is signed in.
 */
export async function bindAgentEdits(
  request: Request,
  env: AgentEditStatisticsEnv & Partial<AuthEnv>,
  sessionId: string,
): Promise<AgentEditBinding | null> {
  const key = env.AGENT_STATS_KEY;
  if (!key || !countable(request)) return null;
  const user = await sessionUserOf(request, env).catch(() => undefined);
  if (user === undefined) return null;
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

/**
 * One session's edit counts: each request ID at most once, kept as absolute
 * day × project tallies in the session's storage and sent to the region's
 * analytics store in the background. Counts run one at a time.
 */
export class AgentEditCounter {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly storage: DurableStorageLike,
    private readonly env: AgentEditStatisticsEnv,
  ) {}

  /** Count a request's edit of `projectId`, once per request ID. */
  count(
    binding: AgentEditBinding | undefined,
    sessionId: string,
    requestId: string,
    projectId: string,
  ): Promise<void> {
    const key = this.env.AGENT_STATS_KEY;
    if (!binding || !key) return Promise.resolve();
    const counted = this.queue.then(async () => {
      const project = await keyedHash(key, [
        "project",
        projectId,
        binding.owner,
      ]);
      const marker = COUNTED_KEY_PREFIX + requestId;
      if (await this.storage.get<true>(marker)) return;
      const tallies =
        (await this.storage.get<Record<string, number>>(TALLIES_KEY)) ?? {};
      const slot = `${new Date().toISOString().slice(0, 10)} ${project}`;
      tallies[slot] = Math.min((tallies[slot] ?? 0) + 1, MAX_AGENT_EDITS);
      await Promise.all([
        this.storage.put(marker, true),
        this.storage.put(TALLIES_KEY, tallies),
      ]);
      void this.send(binding, sessionId, { [slot]: tallies[slot] });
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
    const tallies = await this.storage.get<Record<string, number>>(TALLIES_KEY);
    if (tallies) void this.send(binding, sessionId, tallies);
  }

  private async send(
    binding: AgentEditBinding,
    sessionId: string,
    tallies: Record<string, number>,
  ): Promise<void> {
    const { ANALYTICS, AGENT_STATS_KEY } = this.env;
    if (!ANALYTICS || !AGENT_STATS_KEY) return;
    const session = await keyedHash(AGENT_STATS_KEY, ["session", sessionId]);
    await Promise.all(
      Object.entries(tallies).map(([slot, edits]) => {
        const [day, project] = slot.split(" ") as [string, string];
        return recordAgentTally(ANALYTICS, {
          day,
          session,
          project,
          cohort: binding.cohort,
          edits,
        }).catch((error: unknown) =>
          console.error("Agent edit tally not sent", error),
        );
      }),
    );
  }
}
