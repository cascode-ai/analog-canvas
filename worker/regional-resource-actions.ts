import {
  REGIONAL_ACTION_TIMEOUT_MS,
  deliveryBudget,
} from "./regional-action-budget";
import type { GalleryEnv } from "./gallery-store";
import type { ResourceSyncEnv } from "./resource-sync";
import {
  ApiTokenExpired,
  hasBearer,
  ownerTokenUserOf,
  sessionUserOf,
  type SessionUser,
} from "./auth";
import { digest, sessionIdentity } from "./regional-auth-contract";
import { sameOrigin } from "./same-origin";
import { readSyncJson } from "./project-sync-http";
import { catchUpResource } from "./resource-action-catchup";
import { readCurationRequest, validCurationRequest } from "./gallery-curation";
import type { GalleryEntrySummary } from "./gallery-store";
import {
  gallerySourceByKey,
  gallerySourceOfEntryId,
  galleryStoreName,
} from "./gallery-sources";
import { galleryDetails } from "./gallery-details-request";
import {
  galleryPresentationChange,
  presentationBody,
  presentationConfirmation,
  presentationHas,
  readGalleryPresentation,
  type GalleryFlagConfirmation,
} from "./gallery-presentation";
import { GALLERY_PRESENTATION_SYNC_PATH } from "./gallery-presentation-sync-path";
import { routeRegionalComponentActions } from "./regional-component-actions";
import { routeRegionalReviewActions } from "./regional-review-actions";
import { routeRegionalBoardActions } from "./regional-board-actions";
import { routeRegionalPublicationActions } from "./regional-publication-actions";
import { routeRegionalMaintenance } from "./regional-maintenance";
import { routeRegionalLikeActions } from "./regional-like-actions";
import { routeRegionalSubmissions } from "./regional-submissions";

export type ResourceActionEnv = GalleryEnv &
  ResourceSyncEnv & {
    RESOURCE_ACTION_PEER?: string;
    RESOURCE_SYNC_PEER_TOKEN?: string;
  };

/**
 * Curation and presentation, the metadata commands: open on a dataset entry
 * as well as a community one, and to the Owner's token as well as a session.
 */
function metadataCommand(action: unknown) {
  return action === "curation" || action === "presentation";
}

function publicationStore(env: ResourceActionEnv, id: string) {
  const source = gallerySourceOfEntryId(id);
  const stream = source?.key ?? "gallery";
  const store = env.GALLERY.getByName(galleryStoreName(source));
  return {
    stream,
    call: (operation: string, body: unknown) =>
      store.fetch("https://gallery/" + operation, {
        method: "POST",
        body: JSON.stringify(body),
      }),
  };
}

async function presentationSyncStatus(
  request: Request,
  env: ResourceActionEnv,
  id: string,
  query: URLSearchParams,
): Promise<Response> {
  if (!env.RESOURCE_REGION || !env.RESOURCE_ACTION_PEER)
    return fail("not-found", 404);
  if (request.method !== "GET") return fail("method-not-allowed", 405);
  const writer = query.get("writer");
  const epoch = query.get("epoch");
  const rawSequence = query.get("sequence");
  const sequence = Number(rawSequence);
  if (
    query.size !== 3 ||
    (writer !== "cn" && writer !== "overseas") ||
    !epoch ||
    !/^[A-Za-z0-9-]{1,80}$/.test(epoch) ||
    rawSequence === null ||
    !/^(0|[1-9][0-9]*)$/.test(rawSequence) ||
    !Number.isSafeInteger(sequence)
  )
    return fail("invalid-presentation-cursor", 400);
  const viaToken = hasBearer(request);
  const user = viaToken
    ? await ownerTokenUserOf(request, env)
    : await sessionUserOf(request, env);
  if (!user) return fail("unauthorized", 401);
  if (viaToken && !user.isOwner) return fail("owner-only", 403);
  if (!user.isOwner && !user.isAdmin) return fail("forbidden", 403);
  // A fallback request at the writer cannot confirm arrival at its replica.
  if (env.RESOURCE_REGION === writer) return answer({ state: "syncing" });
  const { stream, call } = publicationStore(env, id);
  try {
    const result = await call("resource-sync/status", { stream });
    if (!result.ok) return fail("action-propagation-pending", 503);
    const { received } = await result.json();
    if (
      received?.epoch !== epoch ||
      !Number.isSafeInteger(received.sequence) ||
      received.sequence < sequence
    )
      return answer({ state: "syncing" });
    const local = await call("preview-access", { id });
    if (local.status === 404) return answer({ state: "superseded" });
    if (!local.ok) return fail("action-propagation-pending", 503);
    const entry = await local.json();
    return entry.status === "public"
      ? answer({
          state: "synced",
          pinnedAt: entry.pinnedAt ?? null,
          highlighted: entry.highlighted === true,
          verified: entry.verified === true,
          hiddenReadings: entry.hiddenReadings,
        })
      : answer({ state: "superseded" });
  } catch {
    return fail("action-propagation-pending", 503);
  }
}

export async function routeRegionalResourceActions(
  request: Request,
  env: ResourceActionEnv,
): Promise<Response | null> {
  const response = await dispatchAction(request, env);
  if (!response || !env.RESOURCE_REGION || request.method === "GET")
    return response;
  const path = new URL(request.url).pathname;
  if (path.startsWith("/api/resource-actions/") || path.endsWith("/intent"))
    return response;
  const outcome =
    /\/sources\/[^/]+\/(entries|comparisons)$/.test(path) && response.ok
      ? "mixed"
      : await actionOutcome(response);
  // One countable event per entrance response. Never log the URL or the body.
  console.info("regional-action", outcome);
  const observed = new Response(response.body, response);
  observed.headers.set("x-canvas-action-outcome", outcome);
  return observed;
}

async function actionOutcome(response: Response) {
  if (response.status === 207) return "mixed";
  if (response.status === 202) return "syncing";
  if (response.ok) return "visible";
  const reason = (
    await response
      .clone()
      .json()
      .catch(() => null)
  )?.error;
  if (reason === "action-propagation-pending") return "syncing";
  if (reason === "action-superseded") return "superseded";
  return response.status >= 500 || response.status === 408
    ? "unconfirmed"
    : "refused";
}

async function dispatchAction(
  request: Request,
  env: ResourceActionEnv,
): Promise<Response | null> {
  const submission = await routeRegionalSubmissions(request, env);
  if (submission) return submission;
  const board = await routeRegionalBoardActions(request, env);
  if (board) return board;
  const maintenance = await routeRegionalMaintenance(request, env);
  if (maintenance) return maintenance;
  const publication = await routeRegionalPublicationActions(request, env);
  if (publication) return publication;
  const like = await routeRegionalLikeActions(request, env);
  if (like) return like;
  const review = await routeRegionalReviewActions(request, env);
  if (review) return review;
  const component = await routeRegionalComponentActions(request, env);
  if (component) return component;
  const url = new URL(request.url);
  const syncId = GALLERY_PRESENTATION_SYNC_PATH.exec(url.pathname)?.[1];
  if (syncId)
    return presentationSyncStatus(request, env, syncId, url.searchParams);
  const peerPath = "/api/resource-actions/lifecycle";
  const incoming = url.pathname === peerPath;
  const match =
    /^\/api\/gallery\/([A-Za-z0-9_-]{3,64})(?:\/(recycle|restore|curation|presentation))?$/.exec(
      url.pathname,
    );
  const action = match?.[2];
  if (
    !incoming &&
    (!match ||
      request.method !==
        (metadataCommand(action)
          ? "PATCH"
          : action
            ? "POST"
            : request.method === "PATCH"
              ? "PATCH"
              : "DELETE"))
  )
    return null;
  const idSource = !incoming ? gallerySourceOfEntryId(match![1]!) : null;
  const querySource = !incoming
    ? gallerySourceByKey(url.searchParams.get("source"))
    : null;
  if (
    !incoming &&
    (!metadataCommand(action)
      ? Boolean(idSource || querySource)
      : Boolean(querySource && !idSource))
  )
    return null;
  if (!env.RESOURCE_ACTION_PEER || !env.RESOURCE_REGION)
    return incoming ? fail("not-found", 404) : null;
  if (incoming && request.method !== "POST")
    return fail("method-not-allowed", 405);
  let peer: URL;
  try {
    peer = new URL(env.RESOURCE_ACTION_PEER);
    if (
      peer.protocol !== "https:" ||
      peer.origin !== env.RESOURCE_ACTION_PEER ||
      peer.username ||
      peer.password
    )
      return fail("action-not-configured", 503);
  } catch {
    return fail("action-not-configured", 503);
  }
  const viaToken = !incoming && metadataCommand(action) && hasBearer(request);
  const storeFor = (id: string) => publicationStore(env, id);
  const auth = async (operation: string, body: unknown) =>
    env
      .AUTH!.getByName("auth")
      .fetch("https://auth/internal/resource-action-" + operation, {
        method: "POST",
        headers: viaToken
          ? { authorization: request.headers.get("authorization") ?? "" }
          : !incoming
            ? { cookie: request.headers.get("cookie") ?? "" }
            : {},
        body: JSON.stringify(body),
      });
  let committed = false;
  try {
    let command: {
      id: string;
      action: string;
      commandId: string;
      target: string;
      input?: Record<string, unknown>;
    };
    let user: SessionUser | null;
    let targetStore: ReturnType<typeof storeFor>;
    if (incoming) {
      const body = (await readSyncJson(request, 65536)) as Record<
        string,
        unknown
      > | null;
      if (
        !body ||
        typeof body.id !== "string" ||
        !/^[A-Za-z0-9_-]{3,64}$/.test(body.id) ||
        ![
          "recycle",
          "restore",
          "delete",
          "curation",
          "details",
          "presentation",
        ].includes(String(body.action)) ||
        typeof body.commandId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(body.commandId) ||
        body.target !== env.RESOURCE_REGION
      )
        return fail("invalid-command", 400);
      command = {
        id: body.id,
        action: String(body.action),
        commandId: body.commandId,
        target: env.RESOURCE_REGION,
        ...(metadataCommand(body.action) || body.action === "details"
          ? { input: body.input as Record<string, unknown> }
          : {}),
      };
      if (command.action === "curation" && !validCurationRequest(command.input))
        return fail("invalid-curation", 400);
      if (command.action === "details" && !galleryDetails(command.input))
        return fail("invalid-fields", 400);
      if (
        gallerySourceOfEntryId(command.id) &&
        !metadataCommand(command.action)
      )
        return fail("dataset-read-only", 403);
      const verified = await auth("verify", {
        token: request.headers.get("authorization")?.replace(/^Bearer /, ""),
        binding: await digest(JSON.stringify(command)),
      });
      if (!verified.ok) return fail("unauthorized", verified.status);
      user = sessionIdentity((await verified.json()).user);
      targetStore = storeFor(command.id);
    } else {
      if (!viaToken && !sameOrigin(request)) return fail("forbidden", 403);
      user = viaToken
        ? await ownerTokenUserOf(request, env)
        : await sessionUserOf(request, env);
      if (!user) return fail("unauthorized", 401);
      if (viaToken && !user.isOwner) return fail("owner-only", 403);
      let input: Record<string, unknown> | undefined;
      if (action === "presentation") {
        if (!user.isAdmin && !user.isOwner) return fail("forbidden", 403);
        const parsed = await readGalleryPresentation(request);
        if (!parsed) return fail("invalid-fields", 400);
        input = presentationBody(parsed);
      }
      if (action === "curation") {
        const parsed = await readCurationRequest(request);
        if (parsed instanceof Response) return parsed;
        input = {
          ...(parsed.tags !== undefined ? { tags: parsed.tags } : {}),
          ...(parsed.attention !== undefined
            ? { attention: parsed.attention }
            : {}),
          ...(parsed.classification !== undefined
            ? { classification: parsed.classification }
            : {}),
          expectedPreviewRevision: parsed.expectedPreviewRevision,
          expectedCurationRevision: parsed.expectedCurationRevision,
          ...(parsed.source === "visual-audit"
            ? { source: parsed.source }
            : {}),
        };
      }
      const details = !action && request.method === "PATCH";
      if (details) {
        const parsed = galleryDetails(
          await readSyncJson(request, 65536).catch(() => null),
        );
        if (!parsed) return fail("invalid-fields", 400);
        input = parsed;
      }
      const key =
        request.headers.get("idempotency-key") ??
        (action === "curation"
          ? await digest(
              JSON.stringify({
                actor: user.id,
                id: match![1],
                action: "curation",
                input,
              }),
            )
          : crypto.randomUUID());
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(key))
        return fail("invalid-command-id", 400);
      targetStore = storeFor(match![1]!);
      const location = await targetStore.call("resource-sync/location", {
        stream: targetStore.stream,
        id: match![1],
      });
      if (!location.ok) return location;
      command = {
        id: match![1]!,
        action: action ?? (details ? "details" : "delete"),
        commandId: key,
        target: (await location.json()).origin,
        ...(input ? { input } : {}),
      };
    }
    if (!user) return fail("unauthorized", 401);
    const { stream, call } = targetStore;
    const binding = await digest(JSON.stringify(command));
    if (incoming || command.target === env.RESOURCE_REGION) {
      const location = await call("resource-sync/location", {
        stream,
        id: command.id,
      });
      if ((await location.json()).origin !== env.RESOURCE_REGION)
        return fail("wrong-writer", 409);
      const response = await call("lifecycle-command", {
        ...command,
        binding,
        user,
        userId: user.id,
      });
      if (!response.ok) return response;
      const outcome = await response.json();
      if (!incoming)
        return outcome.superseded
          ? fail("action-superseded", 409)
          : lifecycleAnswer(outcome);
      const status = await call("resource-sync/status", {
        stream,
        id: command.id,
      });
      const head = await status.json();
      return answer({
        ...outcome,
        sequence: head.sequence,
        epoch: head.epoch,
      });
    }
    const authorization = await auth("authorize", { binding });
    if (!authorization.ok)
      return fail("authorization-unavailable", authorization.status);
    const { token } = await authorization.json();
    const response = await fetch(peer.origin + peerPath, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(REGIONAL_ACTION_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify(command),
    });
    if (!response.ok)
      return new Response(response.body, {
        status: response.status,
        headers: {
          "cache-control": "no-store",
          "content-type": "application/json",
        },
      });
    const result = (await readSyncJson(response, 65536)) as {
      id: string;
      status: string;
      superseded?: boolean;
      epoch: string;
      sequence: number;
      entry?: GalleryEntrySummary;
      details?: { name: string; description: string };
      presentation?: GalleryFlagConfirmation;
    };
    if (
      result.id !== command.id ||
      !Number.isSafeInteger(result.sequence) ||
      typeof result.epoch !== "string"
    )
      return fail("action-unconfirmed", 503);
    committed = true;
    if (
      command.action === "presentation" &&
      !result.superseded &&
      request.headers.has("idempotency-key") &&
      request.headers.get("prefer") === "respond-async"
    ) {
      if (
        result.status !== "public" ||
        result.sequence < 0 ||
        !/^[A-Za-z0-9-]{1,80}$/.test(result.epoch)
      )
        return fail("action-unconfirmed", 503);
      return answer(
        {
          id: result.id,
          status: result.status,
          presentation: result.presentation,
          propagation: {
            writer: command.target,
            epoch: result.epoch,
            sequence: result.sequence,
          },
        },
        202,
      );
    }
    if (
      !(await catchUpResource(
        call,
        stream,
        peer.origin,
        env.RESOURCE_SYNC_PEER_TOKEN,
        result,
        command.action === "presentation" ||
          request.headers.get("prefer") === "wait=20"
          ? deliveryBudget()
          : undefined,
      ))
    )
      return fail("action-propagation-pending", 503);
    const current = await call(
      ["curation", "details"].includes(command.action)
        ? "any-entry"
        : "preview-access",
      { id: result.id },
    );
    if (!current.ok && current.status !== 404)
      return fail("action-propagation-pending", 503);
    let matches =
      result.status === "deleted" ? current.status === 404 : current.ok;
    if (matches && current.ok) {
      const latest = await current.json();
      matches = latest.status === result.status;
      if (command.action === "presentation") {
        const change = galleryPresentationChange(command.input);
        matches = matches && !!change && presentationHas(latest, change);
        const presentation = change && presentationConfirmation(latest, change);
        if (presentation) result.presentation = presentation;
      }
      if (command.action === "details")
        matches =
          matches &&
          !!result.details &&
          latest.entry?.name === result.details.name &&
          latest.entry?.description === result.details.description;
      if (command.action === "curation")
        matches =
          matches &&
          !!result.entry &&
          latest.entry?.curationRevision === result.entry.curationRevision &&
          latest.entry?.previewRevision === result.entry.previewRevision;
    }
    return result.superseded || !matches
      ? fail("action-superseded", 409)
      : lifecycleAnswer(result);
  } catch (error) {
    if (error instanceof ApiTokenExpired) throw error;
    return fail(
      committed ? "action-propagation-pending" : "action-unconfirmed",
      503,
    );
  }
}

function lifecycleAnswer(result: {
  id: string;
  status: string;
  entry?: GalleryEntrySummary;
  details?: { name: string; description: string };
  presentation?: GalleryFlagConfirmation;
}): Response {
  if (result.details) return answer({ id: result.id, ...result.details });
  if (result.entry) return answer({ entry: result.entry });
  return answer(
    result.status === "deleted"
      ? { id: result.id, deleted: true }
      : {
          id: result.id,
          status: result.status,
          presentation: result.presentation,
        },
  );
}

function answer(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}
function fail(error: string, status: number): Response {
  return answer({ error }, status);
}
