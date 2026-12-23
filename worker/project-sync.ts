import type { GalleryEnv } from "./gallery-store";
import { resumeProjectCreate } from "./project-create-executor";
import {
  purgeAccountResources,
  type AccountResourceBindings,
} from "./account-deletions";
import { bearerMatches } from "./bearer";
import {
  decodeProjectSyncEvent,
  MAX_SYNC_BYTES,
} from "./project-sync-protocol";
import type { ProjectEvent, ProjectSyncStatus } from "./project-sync-journal";
import {
  gzipBody,
  readSyncJson,
  peerOrigin,
  syncTimeoutMs,
} from "./project-sync-http";
import {
  lookupAccounts,
  readDeletionForRecovery,
  requireKnownAccounts,
  unknownSyncOwner,
} from "./sync-identity";

/** Only a separately scoped peer credential can read private replication events. */
export async function routeProjectSync(
  request: Request,
  env: GalleryEnv & AccountResourceBindings,
): Promise<Response | null> {
  if (!new URL(request.url).pathname.startsWith("/api/project-sync/"))
    return null;
  try {
    const response = await handleProjectSync(request, env);
    if (!response) return null;
    const result = new Response(response.body, response);
    result.headers.set("cache-control", "no-store");
    return result;
  } catch (error) {
    if (!(
      error instanceof RangeError ||
      error instanceof SyntaxError ||
      error instanceof TypeError
    ))
      throw error;
    return Response.json(
      { error: error instanceof RangeError ? "too-large" : "invalid-event" },
      {
        status: error instanceof RangeError ? 413 : 400,
        headers: { "cache-control": "no-store" },
      },
    );
  }
}

async function handleProjectSync(
  request: Request,
  env: GalleryEnv & AccountResourceBindings,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/project-sync/")) return null;
  if (!env.PROJECTS || !env.PROJECT_SYNC_TOKEN)
    return Response.json({ error: "not-found" }, { status: 404 });
  if (url.pathname === "/api/project-sync/seed" && request.method === "POST") {
    if (!bearerMatches(request, env.PROJECT_SYNC_ADMIN_TOKEN))
      return Response.json({ error: "unauthorized" }, { status: 401 });
    return projectStore(env, "sync-seed", {});
  }
  if (url.pathname === "/api/project-sync/run" && request.method === "POST") {
    if (!bearerMatches(request, env.PROJECT_SYNC_ADMIN_TOKEN))
      return Response.json({ error: "unauthorized" }, { status: 401 });
    return Response.json(await pumpProjectSync(env), {
      headers: { "cache-control": "no-store" },
    });
  }
  if (
    url.pathname === "/api/project-sync/compact" &&
    request.method === "POST"
  ) {
    if (!bearerMatches(request, env.PROJECT_SYNC_ADMIN_TOKEN))
      return Response.json({ error: "unauthorized" }, { status: 401 });
    const body = (await readSyncJson(request, 4096)) as {
      checkpoint?: unknown;
      dryRun?: boolean;
    } | null;
    if (
      !body ||
      (body.dryRun !== undefined && typeof body.dryRun !== "boolean")
    )
      return Response.json({ error: "invalid-checkpoint" }, { status: 400 });
    return projectStore(env, "sync-compact", body);
  }
  if (
    url.pathname === "/api/project-sync/recover-account-deletions" &&
    request.method === "POST"
  ) {
    if (!bearerMatches(request, env.PROJECT_SYNC_ADMIN_TOKEN))
      return Response.json({ error: "unauthorized" }, { status: 401 });
    const body = (await readSyncJson(request, 4096)) as {
      after?: number;
    } | null;
    if (!body || !Number.isSafeInteger(body.after) || Number(body.after) < 0)
      return Response.json({ error: "invalid-cursor" }, { status: 400 });
    const job = await readDeletionForRecovery(env, Number(body.after));
    if (job instanceof Response) return job;
    if (!job) return Response.json({ status: "caught-up" });
    if (!(await purgeAccountResources(env, job.userId, { replay: true })))
      return Response.json({ status: "retry" }, { status: 503 });
    return Response.json({ status: "sent", sequence: job.sequence });
  }
  if (!bearerMatches(request, env.PROJECT_SYNC_TOKEN))
    return Response.json({ error: "unauthorized" }, { status: 401 });
  if (url.pathname === "/api/project-sync/pull" && request.method === "POST")
    return projectStore(env, "sync-pull", await readSyncJson(request, 4096));
  if (url.pathname === "/api/project-sync/quota" && request.method === "POST") {
    const body = (await readSyncJson(request, 4096)) as {
      id?: unknown;
      ownerUserId?: unknown;
    } | null;
    if (
      !body ||
      typeof body.id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,160}$/.test(body.id) ||
      typeof body.ownerUserId !== "string" ||
      !/^[a-zA-Z0-9:_-]{1,160}$/.test(body.ownerUserId)
    )
      return Response.json({ error: "invalid-reservation" }, { status: 400 });
    const denied = await requireProjectOwner(env, body.ownerUserId);
    if (denied) return denied;
    return projectStore(env, "sync-quota", body);
  }
  if (url.pathname === "/api/project-sync/status" && request.method === "GET") {
    const response = await projectStore(env, "sync-status", {});
    return new Response(response.body, {
      status: response.status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  }
  if (
    request.method === "POST" &&
    url.pathname === "/api/project-sync/events"
  ) {
    if (!env.PROJECT_IDENTITY_URL || !env.PROJECT_IDENTITY_TOKEN)
      return Response.json({ error: "identity-unavailable" }, { status: 503 });
    const input = (await readSyncJson(request, MAX_SYNC_BYTES * 2)) as {
      event?: unknown;
    } | null;
    const decoded = await decodeProjectSyncEvent(input?.event);
    if (!decoded)
      return Response.json({ error: "invalid-event" }, { status: 400 });
    return receiveProjectEvent(env, decoded);
  }
  if (request.method !== "GET" || url.pathname !== "/api/project-sync/events")
    return Response.json({ error: "not-found" }, { status: 404 });
  const response = await env.PROJECTS.getByName(
    env.PROJECTS_STORE_NAME ?? "projects",
  ).fetch("https://projects/sync-events", {
    method: "POST",
    body: JSON.stringify({
      after: Number(url.searchParams.get("after") ?? 0),
    }),
  });
  const result = new Response(response.body, response);
  result.headers.set("cache-control", "no-store");
  return result;
}

function projectStore(
  env: GalleryEnv,
  operation: string,
  body: unknown,
): Promise<Response> {
  return env
    .PROJECTS!.getByName(env.PROJECTS_STORE_NAME ?? "projects")
    .fetch(`https://projects/${operation}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
}

type Delivery = {
  status: "disabled" | "caught-up" | "sent" | "retry" | "blocked";
  stage?: string;
  httpStatus?: number;
  direction?: "pull" | "push";
  peerJournal?: { used: number; limit: number };
};

function peerFailure(stage: string, response: Response): Delivery {
  return {
    status: response.status >= 500 ? "retry" : "blocked",
    stage,
    httpStatus: response.status,
  };
}

/** One bounded delivery per tick. A lost response is retried from durable peer state. */
export async function pumpProjectSync(env: GalleryEnv): Promise<Delivery> {
  const pulled =
    env.PROJECT_SYNC_PULL === "true" ? await coordinatedPull(env, false) : null;
  let result =
    pulled?.status === "retry" || pulled?.status === "blocked"
      ? pulled
      : await deliverProjectSync(env);
  if (result.status === "caught-up" && pulled?.status === "sent")
    result = pulled;
  if (result.stage) result.direction = result === pulled ? "pull" : "push";
  if (env.PROJECTS) await projectStore(env, "sync-delivery", result);
  if (pulled?.peerJournal) result.peerJournal = pulled.peerJournal;
  if (
    env.PROJECTS &&
    env.PROJECT_REGION === "cn" &&
    env.PROJECT_WRITES_ENABLED !== "false"
  )
    await resumeProjectCreate(env, () => catchUpProjectQuota(env));
  return result;
}

/** Fetch one ordered peer event without exposing an inbound domestic endpoint. */
export async function catchUpProjectQuota(env: GalleryEnv) {
  const result = await coordinatedPull(env, true);
  if (result.status === "sent" || result.status === "caught-up") return null;
  return result.status === "blocked"
    ? "quota-catch-up-" + result.stage
    : "quota-catch-up-unavailable";
}

async function coordinatedPull(
  env: GalleryEnv,
  foreground: boolean,
): Promise<Delivery> {
  if (env.PROJECT_REGION !== "cn") return pullProjectSync(env, "background");
  const token = crypto.randomUUID();
  const lock = await projectStore(env, "sync-create-pull-lock", {
    token,
    foreground,
  });
  if (!lock.ok)
    return {
      status: "blocked",
      stage: "local-status",
      httpStatus: lock.status,
    };
  if (!((await lock.json()) as { acquired?: boolean }).acquired)
    return foreground
      ? { status: "retry", stage: "pull-in-progress" }
      : pullProjectSync(env, "busy");
  try {
    return await pullProjectSync(env, foreground ? "foreground" : "background");
  } finally {
    await projectStore(env, "sync-create-pull-lock", { token, release: true });
  }
}

async function pullProjectSync(
  env: GalleryEnv,
  mode: "background" | "foreground" | "busy",
): Promise<Delivery> {
  const budget = AbortSignal.timeout(mode === "foreground" ? 2_000 : 120_000);
  if (
    !env.PROJECTS ||
    !env.PROJECT_SYNC_PEER_URL ||
    !env.PROJECT_SYNC_PEER_TOKEN
  )
    return { status: "blocked", stage: "configuration" };
  let stage = "local-status";
  try {
    const localResponse = await projectStore(env, "sync-status", {});
    if (!localResponse.ok)
      return { status: "blocked", stage, httpStatus: localResponse.status };
    const local = (await localResponse.json()) as ProjectSyncStatus;
    // A lease can outlive its worker and an event response can take minutes.
    // Verify restart safety independently, without advancing either cursor.
    if (env.PROJECT_REGION === "cn" && mode !== "foreground" && local.fenced) {
      const proof = await reconcileProjectPeer(env);
      if ("failure" in proof && (mode === "busy" || !proof.retryWithPull))
        return proof.failure;
    }
    if (mode === "busy") return { status: "retry", stage: "pull-in-progress" };
    stage = "peer-pull";
    const response = await fetch(
      new URL("/api/project-sync/pull", peerOrigin(env.PROJECT_SYNC_PEER_URL)),
      {
        method: "POST",
        redirect: "manual",
        // The reply may carry one maximal event across the border.
        signal: budget,
        headers: {
          Authorization: `Bearer ${env.PROJECT_SYNC_PEER_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status: local }),
      },
    );
    if (!response.ok) return peerFailure(stage, response);
    stage = "peer-response";
    const result = (await readSyncJson(
      response,
      MAX_SYNC_BYTES * 2 + 4096,
    )) as { peer?: ProjectSyncStatus; events?: unknown[] } | null;
    if (!result || !Array.isArray(result.events) || result.events.length > 1)
      return { status: "blocked", stage };
    stage = "reconcile";
    const reconciled = await projectStore(env, "sync-reconcile", {
      peer: result.peer,
    });
    if (!reconciled.ok)
      return { status: "blocked", stage, httpStatus: reconciled.status };
    // Capacity travels on the existing private response, never a new peer request.
    const remote = result.peer;
    const peerJournal =
      remote &&
      Number.isSafeInteger(remote.journalBytes) &&
      Number.isSafeInteger(remote.journalLimitBytes) &&
      remote.journalBytes >= 0 &&
      remote.journalLimitBytes > 0
        ? {
            peerJournal: {
              used: remote.journalBytes,
              limit: remote.journalLimitBytes,
            },
          }
        : {};
    if (!result.events.length) return { status: "caught-up", ...peerJournal };
    stage = "decode-event";
    const decoded = await decodeProjectSyncEvent(result.events[0]);
    if (!decoded) return { status: "blocked", stage };
    stage = "receive-event";
    const received = await receiveProjectEvent(env, decoded, budget);
    if (received.ok) return { status: "sent", ...peerJournal };
    return peerFailure(stage, received);
  } catch {
    return { status: "retry", stage };
  }
}

async function reconcileProjectPeer(env: GalleryEnv): Promise<
  | { failure: Delivery; retryWithPull?: boolean }
  | {
      peer: URL;
      headers: Record<string, string>;
      remote: ProjectSyncStatus;
      local: ProjectSyncStatus;
    }
> {
  if (
    !env.PROJECTS ||
    !env.PROJECT_SYNC_PEER_URL ||
    !env.PROJECT_SYNC_PEER_TOKEN
  )
    return { failure: { status: "disabled", stage: "configuration" } };
  let stage = "peer-status";
  try {
    const peer = peerOrigin(env.PROJECT_SYNC_PEER_URL);
    const headers = {
      Authorization: `Bearer ${env.PROJECT_SYNC_PEER_TOKEN}`,
      "Content-Type": "application/json",
    };
    const response = await fetch(new URL("/api/project-sync/status", peer), {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      const failure = peerFailure(stage, response);
      return { failure, retryWithPull: failure.status === "retry" };
    }
    const remote = (await readSyncJson(response, 4096)) as ProjectSyncStatus;
    stage = "local-status";
    const status = await projectStore(env, "sync-status", {});
    if (!status.ok)
      return {
        failure: { status: "blocked", stage, httpStatus: status.status },
      };
    const local = (await status.json()) as ProjectSyncStatus;
    stage = "reconcile";
    const reconciled = await projectStore(env, "sync-reconcile", {
      peer: remote,
    });
    if (!reconciled.ok) {
      // A restored peer needs our receipt to persist its own recovery floor.
      // Only the lease holder can provide it through the normal pull.
      const receipt = local.received;
      return {
        failure: { status: "blocked", stage, httpStatus: reconciled.status },
        retryWithPull:
          !!receipt &&
          remote?.origin === receipt.origin &&
          remote.epoch === receipt.epoch &&
          Number.isSafeInteger(remote.sequence) &&
          remote.sequence >= 0 &&
          remote.sequence < receipt.sequence,
      };
    }
    if (
      !["cn", "overseas"].includes(remote.origin) ||
      remote.origin === local.origin ||
      (remote.received &&
        (remote.received.epoch !== local.epoch ||
          remote.received.origin !== local.origin ||
          !Number.isSafeInteger(remote.received.sequence) ||
          remote.received.sequence < 0))
    )
      return { failure: { status: "blocked", stage } };
    return { peer, headers, remote, local };
  } catch {
    return {
      failure: { status: "retry", stage },
      retryWithPull: stage === "peer-status",
    };
  }
}

async function deliverProjectSync(env: GalleryEnv): Promise<Delivery> {
  const proof = await reconcileProjectPeer(env);
  if ("failure" in proof) return proof.failure;
  const { peer, headers, remote, local } = proof;
  let stage = "export-event";
  try {
    const after = remote.received?.sequence ?? 0;
    const exported = await projectStore(env, "sync-events", { after });
    if (!exported.ok)
      return { status: "blocked", stage, httpStatus: exported.status };
    const { events } = (await exported.json()) as { events: ProjectEvent[] };
    if (!events.length) {
      stage = "acknowledge";
      const ack = await projectStore(env, "sync-ack", {
        epoch: local.epoch,
        sequence: after,
      });
      return ack.ok
        ? { status: "caught-up" }
        : { status: "blocked", stage, httpStatus: ack.status };
    }
    const event = events[0]!;
    const body = JSON.stringify({ event });
    stage = "send-event";
    const sent = await fetch(new URL("/api/project-sync/events", peer), {
      method: "POST",
      headers: { ...headers, "Content-Encoding": "gzip" },
      redirect: "manual",
      signal: AbortSignal.timeout(
        syncTimeoutMs(new TextEncoder().encode(body).length),
      ),
      body: await gzipBody(body),
    });
    if (!sent.ok) return peerFailure(stage, sent);
    stage = "peer-receipt";
    const received = (await readSyncJson(sent, 4096)) as {
      epoch: string;
      acknowledged: number;
    };
    if (
      received.epoch !== local.epoch ||
      !Number.isSafeInteger(received.acknowledged) ||
      received.acknowledged < event.sequence
    )
      return { status: "blocked", stage };
    stage = "acknowledge";
    const ack = await projectStore(env, "sync-ack", {
      epoch: received.epoch,
      sequence: received.acknowledged,
    });
    return ack.ok
      ? { status: "sent" }
      : { status: "blocked", stage, httpStatus: ack.status };
  } catch {
    return { status: "retry", stage };
  }
}

async function receiveProjectEvent(
  env: GalleryEnv,
  decoded: NonNullable<Awaited<ReturnType<typeof decodeProjectSyncEvent>>>,
  signal?: AbortSignal,
): Promise<Response> {
  const owners = await lookupAccounts(
    env,
    [decoded.ownerUserId],
    env.PROJECT_REGION === "overseas",
    signal,
  );
  if (owners instanceof Response) return owners;
  const retired = owners.deleted.includes(decoded.ownerUserId);
  if (owners.missing || (!decoded.change && !retired))
    return unknownSyncOwner();
  return projectStore(env, "sync-receive", { event: decoded.event, retired });
}

function requireProjectOwner(
  env: GalleryEnv,
  ownerUserId: string,
): Promise<Response | null> {
  return requireKnownAccounts(
    env,
    [ownerUserId],
    env.PROJECT_REGION === "overseas",
  );
}
