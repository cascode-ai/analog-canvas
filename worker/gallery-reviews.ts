// Reviews over HTTP. Anyone reads the queues and an entry's public reviews;
// any signed-in account comments on an entry or reviews its current
// version; the Owner reads every review, the open issues and the disputes,
// and resolves issues. A dataset's entries take reviews though their store
// takes no other write.
//
//   GET  /api/gallery/review/<scope>/queue   what to review, in order
//   GET  /api/gallery/review/<scope>/people  signed in: each person's totals
//   GET  /api/gallery/review/<scope>/issues  Owner: open issues, disputes
//   GET  /api/gallery/<id>/reviews           public ones; blind ones to their readers
//   POST /api/gallery/<id>/reviews           {revision, kind, flags, note, anchor}
//   POST /api/gallery/<id>/reviews/<review>/replies/commit {targetId, note}
//   PATCH /api/gallery/<id>/reviews/<review> Owner: {resolved: true};
//                                            the issue's author: {flags}

import type { SessionUser } from "./auth-do";
import { withGalleryStore } from "./gallery-datasets";
import { callGallery, recoverFormulaPreview } from "./gallery-requests";
import {
  gallerySourceByKey,
  gallerySourceOfEntryId,
  type GallerySource,
} from "./gallery-sources";
import type { GalleryEnv } from "./gallery-store";
import { sameOrigin } from "./same-origin";

const NO_STORE = { "cache-control": "no-store" };

function storeOf(env: GalleryEnv, source: GallerySource | null): GalleryEnv {
  return source ? withGalleryStore(env, source) : env;
}

function answer(status: number, payload: unknown): Response {
  return Response.json(payload, { status, headers: NO_STORE });
}

export function reviewAccountChanged(
  request: Request,
  reviewerId: string,
): boolean {
  const expected = request.headers.get("x-canvas-reviewer");
  return expected !== null && expected !== reviewerId;
}

/** Parse the same writer action at a standalone or regional entrance. */
export function readReviewChange(
  request: Request,
  body: Record<string, unknown> | null,
) {
  if (body?.action === undefined) return undefined;
  if (body.flags !== undefined || body.resolved !== undefined)
    return answer(400, { error: "invalid-fields" });
  const commandId = request.headers.get("idempotency-key");
  if (!commandId || !/^[A-Za-z0-9_-]{1,128}$/.test(commandId))
    return answer(400, { error: "invalid-command-id" });
  const { action, revision, note, deletion } = body;
  return { commandId, change: { action, revision, note, deletion } };
}

/** The review routes, or null when the request is for another route. */
export async function routeReviews(
  request: Request,
  env: GalleryEnv,
  segments: string[],
  readSession: () => Promise<SessionUser | null>,
): Promise<Response | null> {
  const scoped = segments[0] === "review";
  const onEntry = segments[1] === "reviews" && !scoped;
  if (!scoped && !onEntry) return null;
  const writes = request.method !== "GET" && request.method !== "HEAD";
  const viewer = await readSession();
  const versionRead = onEntry && segments[2] === "versions";
  const publicRead =
    !writes &&
    (scoped ? segments[2] === "queue" : segments.length === 2 || versionRead);
  if (!viewer && !publicRead) return answer(401, { error: "sign-in-required" });
  if (writes && !sameOrigin(request))
    return answer(403, { error: "forbidden" });
  if (onEntry && writes && viewer && reviewAccountChanged(request, viewer.id))
    return answer(409, { error: "account-changed" });

  if (scoped) {
    const scope = segments[1] ?? "";
    const source = scope === "community" ? null : gallerySourceByKey(scope);
    if ((scope !== "community" && !source) || segments.length !== 3 || writes)
      return answer(404, { error: "not-found" });
    const operation = {
      queue: "review-queue",
      people: "review-people",
      issues: "review-issues",
    }[segments[2]!];
    if (!operation) return answer(404, { error: "not-found" });
    if (operation === "review-issues" && !viewer?.isOwner)
      return answer(403, { error: "owner-only" });
    const { status, payload } = await callGallery(
      storeOf(env, source),
      operation,
      { reviewerId: viewer?.id ?? "", compared: source?.comparisons === true },
    );
    return answer(status, payload);
  }

  const entryId = segments[0]!;
  const store = storeOf(env, gallerySourceOfEntryId(entryId));
  if (segments.length === 2 && request.method === "GET") {
    const { status, payload } = await callGallery(store, "review-entry", {
      entryId,
      viewerId: viewer?.id ?? "",
      viewerIsOwner: viewer?.isOwner === true,
    });
    return answer(status, payload);
  }
  if (versionRead && request.method === "GET") {
    if (segments.length === 3) {
      const { status, payload } = await callGallery(store, "review-versions", {
        entryId,
      });
      return answer(status, payload);
    }
    const revision = segments[3];
    if (
      segments.length !== 5 ||
      segments[4] !== "preview.svg" ||
      !revision ||
      !/^[0-9a-f]{64}$/.test(revision)
    )
      return answer(404, { error: "not-found" });
    const { status, payload } = await callGallery<{
      svgText?: string;
      projectText?: string;
    }>(store, "review-version-preview", { entryId, revision });
    if (status !== 200 || !payload.svgText)
      return answer(status, { error: "not-found" });
    return new Response(
      await recoverFormulaPreview(payload.svgText, payload.projectText),
      {
        headers: {
          ...NO_STORE,
          "content-type": "image/svg+xml",
          "content-security-policy":
            "default-src 'none'; style-src 'unsafe-inline'",
        },
      },
    );
  }
  if (!viewer) return answer(401, { error: "sign-in-required" });
  if (
    segments.length === 4 &&
    segments[3] === "replies" &&
    request.method === "POST"
  ) {
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (
      body?.expectedReviewerId !== undefined &&
      body.expectedReviewerId !== viewer.id
    )
      return answer(409, { error: "reviewer-changed" });
    const { status, payload } = await callGallery(store, "review-reply", {
      entryId,
      reviewId: segments[2],
      targetId: body?.targetId,
      note: body?.note,
      referenceRevision: body?.referenceRevision,
      reviewerId: viewer.id,
      reviewerName: viewer.displayName,
      viewerIsOwner: viewer.isOwner === true,
    });
    return answer(status, payload);
  }
  if (segments.length === 2 && request.method === "POST") {
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const { status, payload } = await callGallery(store, "review-submit", {
      entryId,
      revision: body?.revision,
      kind: body?.kind,
      verdict: body?.verdict,
      flags: body?.flags,
      note: body?.note,
      anchor: body?.anchor,
      marks: body?.marks,
      reviewerId: viewer.id,
      reviewerName: viewer.displayName,
      day: new Date().toISOString().slice(0, 10),
    });
    return answer(status, payload);
  }
  if (segments.length === 3 && request.method === "PATCH") {
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const parsed = readReviewChange(request, body);
    if (parsed instanceof Response) return parsed;
    if (parsed) {
      const { status, payload } = await callGallery<{
        superseded?: boolean;
        undoMs?: number;
      }>(store, "review-command", {
        entryId,
        reviewId: segments[2],
        user: viewer,
        userId: viewer.id,
        ...parsed,
      });
      if (status !== 200) return answer(status, payload);
      return payload.superseded
        ? answer(409, { error: "action-superseded" })
        : answer(200, { ok: true, undoMs: payload.undoMs });
    }
    if (Array.isArray(body?.flags)) {
      const { status, payload } = await callGallery(store, "review-retag", {
        entryId,
        reviewId: segments[2],
        reviewerId: viewer.id,
        flags: body.flags,
      });
      return answer(status, payload);
    }
    if (!viewer.isOwner) return answer(403, { error: "owner-only" });
    if (body?.resolved !== true)
      return answer(400, { error: "invalid-fields" });
    const { status, payload } = await callGallery(store, "review-resolve", {
      entryId,
      reviewId: segments[2],
      resolvedBy: viewer.displayName,
    });
    return answer(status, payload);
  }
  return answer(404, { error: "not-found" });
}
