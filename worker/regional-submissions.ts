import {
  publicationStoreOperation,
  publicationPeerCommand,
  fetchPublicationPeer,
  CHECKED_REVIEW_SUBMIT,
} from "./gallery-publication-protocol";
import {
  ApiTokenExpired,
  AUTH_SESSION_COOKIE,
  hasBearer,
  ownerTokenUserOf,
  sessionUserOf,
  type SessionUser,
} from "./auth";
import { routeGalleryRequest } from "./gallery";
import { reviewAccountChanged } from "./gallery-reviews";
import { isRecord } from "./gallery-store";
import { digest, sessionIdentity } from "./regional-auth-contract";
import { readSyncJson } from "./project-sync-http";
import { sameOrigin } from "./same-origin";
import {
  REGIONAL_ACTION_TIMEOUT_MS,
  deliveryBudget,
} from "./regional-action-budget";
import { catchUpResource, type ResourceCall } from "./resource-action-catchup";
import {
  catchUpPublicationProjects,
  publicationProjectHead,
} from "./publication-project-catchup";
import type { ResourceActionEnv } from "./regional-resource-actions";
import { gallerySourceOfEntryId, galleryStoreName } from "./gallery-sources";

const PEER_PATH = "/api/resource-actions/submission";
const MAX = 3 * 1024 * 1024;
const validKey = (key: unknown): key is string =>
  typeof key === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(key);
const answer = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });
const fail = (error: string, status: number) => answer({ error }, status);
type Command = {
  path: string;
  body: unknown;
  commandId: string;
  target: string;
};
function reviewEntry(path: string) {
  return /^\/api\/gallery\/([A-Za-z0-9_-]{3,64})\/reviews(?:\/[A-Za-z0-9_-]{3,64}\/replies)?$/.exec(
    path,
  )?.[1];
}
function submissionConfirmed(value: unknown, path: string) {
  if (!isRecord(value)) return false;
  const entryId = reviewEntry(path);
  if (!entryId) return validKey(value.id);
  const reply = path.endsWith("/replies");
  const record = reply ? value.reply : value.review;
  return (
    isRecord(record) &&
    validKey(record.id) &&
    record.entryId === entryId &&
    (!reply || record.reviewId === path.split("/").at(-2))
  );
}
function submissionPath(path: string) {
  return path === "/api/gallery/submissions" || !!reviewEntry(path);
}
async function ownerOf(key: string) {
  const prepared = /^(cn|overseas)_[0-9a-f-]{36}$/.exec(key);
  return (
    prepared?.[1] ??
    (parseInt((await digest(key)).slice(0, 2), 16) % 2 === 0
      ? "cn"
      : "overseas")
  );
}

/** Check a foreign drawing at its publication origin before reviewing it. */
async function catchUpReviewDrawing(
  call: ResourceCall,
  stream: string,
  entryId: string,
  env: ResourceActionEnv,
  peer: URL,
): Promise<boolean> {
  const location = await call("resource-sync/location", {
    stream,
    id: entryId,
  });
  if (!location.ok) return false;
  const { origin, known } = (await location.json()) as {
    origin: string;
    known: boolean;
  };
  if (known && origin === env.RESOURCE_REGION) return true;
  const peerRegion = env.RESOURCE_REGION === "cn" ? "overseas" : "cn";
  const token = env.RESOURCE_SYNC_PEER_TOKEN;
  if (!token) return false;
  const head = await fetch(
    `${peer.origin}/api/resource-sync/${stream}/status?id=${encodeURIComponent(entryId)}`,
    {
      redirect: "manual",
      signal: AbortSignal.timeout(REGIONAL_ACTION_TIMEOUT_MS),
      headers: { authorization: "Bearer " + token },
    },
  );
  if (!head.ok) return false;
  const status = (await readSyncJson(head, 4096)) as {
    region?: unknown;
    epoch?: unknown;
    sequence?: unknown;
  } | null;
  if (
    !status ||
    status.region !== peerRegion ||
    typeof status.epoch !== "string" ||
    typeof status.sequence !== "number" ||
    !Number.isSafeInteger(status.sequence) ||
    status.sequence < 0
  )
    return false;
  return catchUpResource(call, stream, peer.origin, token, {
    epoch: status.epoch,
    sequence: status.sequence,
  });
}

/** The intent names a stable writer before any new publication is created. */
export async function routeRegionalSubmissions(
  request: Request,
  env: ResourceActionEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  const incoming = url.pathname === PEER_PATH;
  const prepare = url.pathname.endsWith("/intent");
  const commit = url.pathname.endsWith("/commit");
  const path = prepare || commit ? url.pathname.slice(0, -7) : url.pathname;
  const reply = path.endsWith("/replies");
  if (!incoming && (!submissionPath(path) || request.method !== "POST"))
    return null;
  if (!!env.RESOURCE_ACTION_PEER !== !!env.RESOURCE_REGION)
    return fail("action-not-configured", 503);
  const regional = !!env.RESOURCE_ACTION_PEER && !!env.RESOURCE_REGION;
  if (!regional) {
    if (incoming) return fail("not-found", 404);
    if (!prepare && !commit && !reply) return null;
  }
  if (request.method !== "POST") return fail("method-not-allowed", 405);
  let committed = false;
  let sent = false;
  try {
    const peer = regional ? new URL(env.RESOURCE_ACTION_PEER!) : null;
    if (
      peer &&
      (peer.protocol !== "https:" || peer.origin !== env.RESOURCE_ACTION_PEER)
    )
      return fail("action-not-configured", 503);
    const byToken =
      !incoming && path === "/api/gallery/submissions" && hasBearer(request);
    const auth = (operation: string, body: unknown) =>
      env
        .AUTH!.getByName("auth")
        .fetch("https://auth/internal/resource-action-" + operation, {
          method: "POST",
          headers: {
            cookie: request.headers.get("cookie") ?? "",
            ...(byToken
              ? { authorization: request.headers.get("authorization")! }
              : {}),
          },
          body: JSON.stringify(body),
        });
    let command: Command, user: SessionUser | null;
    if (incoming) {
      const wire = await readSyncJson(request, MAX);
      const checkedReview = isRecord(wire) && "reviewSubmission" in wire;
      const actorId = checkedReview ? wire.actorId : undefined;
      const { command: body, versioned } = publicationPeerCommand<Command>(
        checkedReview ? wire.reviewSubmission : wire,
      );
      if (
        !body ||
        typeof body.path !== "string" ||
        !submissionPath(body.path) ||
        (checkedReview &&
          (!body.path.endsWith("/reviews") ||
            typeof actorId !== "string" ||
            !actorId)) ||
        !validKey(body.commandId) ||
        body.target !== env.RESOURCE_REGION ||
        (await ownerOf(body.commandId)) !== body.target
      )
        return fail(
          versioned ? "invalid-publication-command" : "invalid-command",
          400,
        );
      command = {
        path: body.path,
        body: body.body,
        commandId: body.commandId,
        target: body.target,
      };
      const verified = await auth("verify", {
        token: request.headers.get("authorization")?.replace(/^Bearer /, ""),
        binding: await digest(
          JSON.stringify(
            checkedReview ? { reviewSubmission: command, actorId } : command,
          ),
        ),
      });
      if (!verified.ok) return fail("unauthorized", verified.status);
      user = sessionIdentity((await verified.json()).user);
      if (checkedReview && user?.id !== actorId)
        return fail("account-changed", 409);
      if (!versioned && !reviewEntry(command.path))
        return fail("gallery-upgrading", 503);
    } else {
      if (!byToken && !sameOrigin(request)) return fail("forbidden", 403);
      user = byToken
        ? await ownerTokenUserOf(request, env)
        : await sessionUserOf(request, env);
      if (!user) return fail("unauthorized", 401);
      if (byToken && !user.isOwner) return fail("owner-only", 403);
      if (reviewEntry(path) && reviewAccountChanged(request, user.id))
        return fail("account-changed", 409);
      if (prepare)
        return answer({
          key: regional
            ? `${env.RESOURCE_REGION}_${crypto.randomUUID()}`
            : crypto.randomUUID(),
        });
      if ((commit || reply) && !request.headers.has("idempotency-key"))
        return fail("invalid-command-id", 400);
      const commandId =
        request.headers.get("idempotency-key") ??
        `${env.RESOURCE_REGION}_${crypto.randomUUID()}`;
      if (!validKey(commandId)) return fail("invalid-command-id", 400);
      if (!regional && /^(cn|overseas)_/.test(commandId))
        return fail("action-not-configured", 503);
      command = {
        path,
        body: await readSyncJson(request, MAX),
        commandId,
        target: regional ? await ownerOf(commandId) : "local",
      };
    }
    if (!user) return fail("unauthorized", 401);
    const entryId = reviewEntry(command.path);
    const topLevelReview = command.path.endsWith("/reviews");
    const source = entryId ? gallerySourceOfEntryId(entryId) : null;
    const publicationStream = source?.key ?? "gallery";
    const stream = publicationStream + (entryId ? "-interactions" : "");
    const call = (operation: string, body: unknown) =>
      env.GALLERY.getByName(galleryStoreName(source)).fetch(
        "https://gallery/" + operation,
        { method: "POST", body: JSON.stringify(body) },
      );
    const drawingReady = () =>
      topLevelReview && entryId && peer
        ? catchUpReviewDrawing(
            call,
            publicationStream,
            entryId,
            env,
            peer,
          ).catch(() => false)
        : Promise.resolve(true);
    const binding = await digest(JSON.stringify(command));
    if (command.target === (regional ? env.RESOURCE_REGION : "local")) {
      // The peer authenticates the whole envelope. At the writer only, a
      // fresh confirmation for the same command can recover its old receipt.
      // handleSubmission validates every proof before reaching the store.
      const receiptBinding =
        command.path === "/api/gallery/submissions" &&
        command.body &&
        typeof command.body === "object" &&
        "dedication" in command.body
          ? await digest(
              JSON.stringify({
                ...command,
                body: { ...command.body, dedication: undefined },
              }),
            )
          : binding;
      if (
        incoming &&
        (command.body as { cloudProjectId?: unknown } | null)?.cloudProjectId &&
        !(await catchUpPublicationProjects(env))
      )
        return fail("project-propagation-pending", 503);
      const original = env.GALLERY;
      const authenticated = (reviewDrawingReady: boolean) => ({
        ...env,
        AUTH: {
          getByName: () => ({
            fetch: (input: string, init?: RequestInit) =>
              new URL(input).pathname === "/internal/session-user"
                ? Promise.resolve(answer({ user }))
                : env.AUTH!.getByName("auth").fetch(input, init),
          }),
        },
        GALLERY: {
          getByName: (name: string) => ({
            fetch: (input: string, init?: RequestInit) => {
              const href = new URL(input);
              const operation = publicationStoreOperation(
                href.pathname.slice(1),
              );
              if (peer && operation === "review-submit")
                href.pathname = "/" + CHECKED_REVIEW_SUBMIT;
              return original.getByName(name).fetch(
                href.toString(),
                ["submit", "review-submit", "review-reply"].includes(operation)
                  ? {
                      ...init,
                      body: JSON.stringify({
                        ...JSON.parse(String(init?.body ?? "{}")),
                        ...(operation === "review-submit"
                          ? { reviewDrawingReady }
                          : {}),
                        submissionReceipt: {
                          userId: user!.id,
                          scope: command.path,
                          commandId: command.commandId,
                          binding: receiptBinding,
                        },
                      }),
                    }
                  : init,
              );
            },
          }),
        },
      });
      const origin = url.origin;
      const submit = async (reviewDrawingReady: boolean) =>
        (await routeGalleryRequest(
          new Request(origin + command.path, {
            method: "POST",
            headers: {
              origin,
              cookie: `${AUTH_SESSION_COOKIE}=delegated`,
              "content-type": "application/json",
            },
            body: JSON.stringify(command.body),
          }),
          authenticated(reviewDrawingReady),
        )) ?? fail("not-found", 404);
      const needsOriginCheck = topLevelReview && peer !== null;
      // Reconcile receipts before waiting on another region. An unseen command
      // returns the readiness refusal and can be retried after catch-up.
      let response = await submit(!needsOriginCheck);
      if (needsOriginCheck && response.status === 404)
        return fail("gallery-upgrading", 503);
      if (
        needsOriginCheck &&
        response.status === 503 &&
        (
          await response
            .clone()
            .json()
            .catch(() => null)
        )?.error === "review-version-unconfirmed" &&
        (await drawingReady())
      )
        response = await submit(true);
      if (!response.ok || !incoming) return response;
      const result = await response.json();
      const id = entryId
        ? topLevelReview
          ? result.review?.id
          : result.reply?.id
        : result.id;
      const head = await (
        await call("resource-sync/status", { stream, id })
      ).json();
      return answer({
        result,
        status: response.status,
        epoch: head.epoch,
        sequence: head.sequence,
        projectHead: entryId ? null : await publicationProjectHead(env),
      });
    }
    if (!peer) return fail("action-not-configured", 503);
    const wireCommand = topLevelReview
      ? { reviewSubmission: command, actorId: user.id }
      : command;
    const authorized = await auth("authorize", {
      binding: topLevelReview
        ? await digest(JSON.stringify(wireCommand))
        : binding,
    });
    if (!authorized.ok)
      return fail("authorization-unavailable", authorized.status);
    sent = true;
    const response = await fetchPublicationPeer(
      peer.origin + PEER_PATH,
      wireCommand,
      !entryId,
      {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(REGIONAL_ACTION_TIMEOUT_MS),
        headers: {
          authorization: "Bearer " + (await authorized.json()).token,
          "content-type": "application/json",
        },
      },
    );
    if (!response.ok) {
      const rejection = await response
        .clone()
        .json()
        .catch(() => null);
      if (
        topLevelReview &&
        response.status === 400 &&
        rejection?.error === "invalid-command"
      )
        return fail("gallery-upgrading", 503);
      // The entrance needs the new drawing before showing a stale refusal.
      if (
        topLevelReview &&
        response.status === 409 &&
        rejection?.error === "stale" &&
        !(await drawingReady())
      )
        return fail("review-version-unconfirmed", 503);
      return new Response(response.body, {
        status: response.status,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      });
    }
    const result = (await readSyncJson(response, MAX)) as {
      result: unknown;
      status: number;
      epoch: string;
      sequence: number;
      projectHead?: { epoch: string; sequence: number } | null;
    };
    if (
      !result ||
      typeof result.epoch !== "string" ||
      !Number.isSafeInteger(result.sequence) ||
      !Number.isInteger(result.status) ||
      result.status < 200 ||
      result.status >= 300 ||
      !submissionConfirmed(result.result, command.path)
    )
      return fail("action-unconfirmed", 503);
    committed = true;
    const budget = deliveryBudget();
    // A duplicate pass can confirm from a writer with an empty interaction journal.
    if (
      (!entryId || result.sequence !== 0) &&
      !(await catchUpResource(
        call,
        stream,
        peer.origin,
        env.RESOURCE_SYNC_PEER_TOKEN,
        result,
        budget,
      ))
    )
      return fail("action-propagation-pending", 503);
    if (
      result.projectHead &&
      !(await catchUpPublicationProjects(env, result.projectHead, budget))
    )
      return fail("action-propagation-pending", 503);
    return answer(result.result, result.status);
  } catch (error) {
    if (error instanceof ApiTokenExpired) throw error;
    if (!sent && error instanceof RangeError) return fail("too-large", 413);
    if (!sent && error instanceof SyntaxError)
      return fail("invalid-fields", 400);
    return fail(
      committed ? "action-propagation-pending" : "action-unconfirmed",
      503,
    );
  }
}
