// What was said about a Gallery entry, read and added to by an Agent as the
// Editor account: the same comments, issues and replies a circuit's opened
// card and Review show, through Review's own requests. Passes and
// resolutions stay with people in Review.

import {
  AGENT_API_VERSION,
  type AgentGalleryFeedbackItem,
  type AgentProjectResourceRequest,
  type AgentProjectResourceResponse,
} from "@icm/agent-adapter";
import { parseProject } from "@icm/project-protocol";
import { announceGalleryChange } from "../gallery-client";
import {
  galleryPublicationRequest,
  prepareGallerySubmission,
} from "../gallery-publication-request";
import { gallerySourceOfEntryId } from "../gallery-sources";
import { requestFailureOf } from "../request-failure";
import type { ShownReview, ShownReviewReply } from "../review-queue";

export type AgentGalleryFeedbackRequest = Extract<
  AgentProjectResourceRequest,
  { operation: "read-gallery-feedback" | "post-gallery-feedback" }
>;
type Recovery = "sign-in" | "refresh" | "fix-input" | "retry";

const SIGN_IN = "Sign in to the Editor first to post Gallery feedback";

function failure(
  request: AgentGalleryFeedbackRequest,
  code: string,
  message: string,
  recovery: Recovery,
): AgentProjectResourceResponse {
  return {
    apiVersion: AGENT_API_VERSION,
    requestId: request.requestId,
    operation: request.operation,
    ok: false,
    error: { code, message, recovery },
  };
}

/** Where Review shows the entry, or one message in it. */
function reviewUrl(entryId: string, message?: string): string {
  const scope = gallerySourceOfEntryId(entryId)?.key ?? "community";
  return `/review?scope=${scope}&id=${encodeURIComponent(entryId)}${message ? `&message=${encodeURIComponent(message)}` : ""}`;
}

const openIssue = (item: ShownReview) =>
  item.kind === "issue" && !item.resolved && !item.withdrawn;

function replyOf(reply: ShownReviewReply) {
  return {
    id: reply.id,
    targetId: reply.targetId,
    reviewer: reply.reviewer,
    mine: reply.mine,
    note: reply.note,
    at: reply.at,
    ...(reply.deleted ? { deleted: true as const } : {}),
  };
}

/**
 * The public comments and issues still readable, as the opened card lists
 * them: the current version's open issues first, then by number; earlier
 * versions' after.
 */
export function feedbackItems(
  items: readonly ShownReview[],
): AgentGalleryFeedbackItem[] {
  return items
    .filter(
      (item) =>
        item.public &&
        item.kind !== "pass" &&
        ((!item.deleted && !item.withdrawn) ||
          !!item.replies?.some((reply) => !reply.deleted)),
    )
    .sort(
      (a, b) =>
        Number(b.current) - Number(a.current) ||
        Number(openIssue(b)) - Number(openIssue(a)) ||
        (a.number ?? 0) - (b.number ?? 0),
    )
    .map((item) => ({
      id: item.id,
      number: item.number,
      kind: item.kind === "issue" ? "issue" : "comment",
      revision: item.revision,
      current: item.current,
      reviewer: item.reviewer,
      mine: item.mine,
      note: item.note,
      flags: item.flags,
      resolved: item.resolved,
      ...(item.withdrawn ? { withdrawn: true as const } : {}),
      ...(item.deleted ? { deleted: true as const } : {}),
      ...(item.edited ? { edited: true as const } : {}),
      ...(item.anchor?.kind === "device" ? { device: item.anchor.name } : {}),
      ...(item.anchor?.kind === "box" ? { boxed: true as const } : {}),
      at: item.at,
      ...(item.replies?.length ? { replies: item.replies.map(replyOf) } : {}),
    }));
}

/** The entry's feedback as Review lists it, or the failure to answer. */
async function readReviews(
  request: AgentGalleryFeedbackRequest,
  fetchLike: typeof fetch,
): Promise<
  | { revision: string; items: ShownReview[] }
  | { failed: AgentProjectResourceResponse }
> {
  let response: Response;
  try {
    response = await fetchLike(
      `/api/gallery/${encodeURIComponent(request.galleryEntryId)}/reviews`,
      { credentials: "same-origin", cache: "no-store" },
    );
  } catch {
    return {
      failed: failure(
        request,
        "GALLERY_UNAVAILABLE",
        "The entry's feedback could not be read",
        "retry",
      ),
    };
  }
  if (response.status === 404)
    return {
      failed: failure(
        request,
        "GALLERY_ENTRY_NOT_FOUND",
        "The Gallery entry does not exist",
        "fix-input",
      ),
    };
  if (!response.ok)
    return {
      failed: failure(
        request,
        "GALLERY_UNAVAILABLE",
        (await requestFailureOf(response)).message,
        "retry",
      ),
    };
  const payload = (await response.json().catch(() => null)) as {
    revision?: unknown;
    items?: unknown;
  } | null;
  if (typeof payload?.revision !== "string" || !Array.isArray(payload.items))
    return {
      failed: failure(
        request,
        "GALLERY_UNAVAILABLE",
        "The entry's feedback was not readable",
        "retry",
      ),
    };
  return {
    revision: payload.revision,
    items: (payload.items as ShownReview[]).filter(
      (item) => item.entryId === request.galleryEntryId,
    ),
  };
}

/** A device on the entry's drawing, by its name or instance ID. */
async function deviceAnchor(
  request: Extract<
    AgentGalleryFeedbackRequest,
    { operation: "post-gallery-feedback" }
  >,
  device: string,
  fetchLike: typeof fetch,
): Promise<
  | { kind: "device"; side: "redraw"; instanceId: string; name: string }
  | { failed: AgentProjectResourceResponse }
> {
  let project: ReturnType<typeof parseProject>;
  try {
    const response = await fetchLike(
      `/api/gallery/${encodeURIComponent(request.galleryEntryId)}`,
      { credentials: "same-origin" },
    );
    if (!response.ok) throw new Error(String(response.status));
    const { projectText } = (await response.json()) as {
      projectText?: unknown;
    };
    if (typeof projectText !== "string") throw new Error("no Project Code");
    project = parseProject(projectText);
  } catch {
    return {
      failed: failure(
        request,
        "GALLERY_UNAVAILABLE",
        "The entry's drawing could not be read to find the device",
        "retry",
      ),
    };
  }
  // The drawing Review and the card show: the top Cell.
  const drawing =
    project.documents.find(
      (document) => document.id === project.topDocumentId,
    ) ?? project.documents[0];
  const named = (drawing?.instances ?? []).map((instance) => ({
    instanceId: instance.id,
    name: instance.reference ?? instance.id,
  }));
  const wanted = device.trim().toLowerCase();
  const found =
    named.find((each) => each.name.toLowerCase() === wanted) ??
    named.find((each) => each.instanceId.toLowerCase() === wanted);
  if (!found)
    return {
      failed: failure(
        request,
        "GALLERY_DEVICE_NOT_FOUND",
        `No device ${device} on the drawing. Its devices: ${
          named
            .slice(0, 40)
            .map((each) => each.name)
            .join(", ") || "none"
        }.`,
        "fix-input",
      ),
    };
  return { kind: "device", side: "redraw", ...found };
}

/** Why the Gallery refused a feedback post, in the Agent's terms. */
function refusal(
  request: AgentGalleryFeedbackRequest,
  status: number,
  error: string | undefined,
  revision: string,
): AgentProjectResourceResponse {
  if (status === 401)
    return failure(request, "SIGN_IN_REQUIRED", SIGN_IN, "sign-in");
  switch (error ?? "") {
    case "stale":
    case "version-unavailable":
      return failure(
        request,
        "GALLERY_FEEDBACK_STALE",
        "The circuit has a newer version; read its feedback again before posting",
        "refresh",
      );
    case "own-entry":
      return failure(
        request,
        "GALLERY_FEEDBACK_OWN_ENTRY",
        "The Editor account drew this circuit: comment on it; others raise issues",
        "fix-input",
      );
    case "daily-review-limit":
      return failure(
        request,
        "GALLERY_FEEDBACK_LIMIT",
        "The account has posted today's limit of feedback here",
        "retry",
      );
    case "account-changed":
    case "reviewer-changed":
      return failure(
        request,
        "SIGN_IN_REQUIRED",
        "The Editor's account changed while posting; read the feedback again",
        "refresh",
      );
    case "invalid-fields":
      return failure(
        request,
        "GALLERY_FEEDBACK_INVALID",
        "The Gallery declined this feedback; check its words, reasons and device",
        "fix-input",
      );
    case "not-found":
      return failure(
        request,
        "GALLERY_ENTRY_NOT_FOUND",
        "The Gallery entry or message does not exist",
        "fix-input",
      );
  }
  return failure(
    request,
    "GALLERY_FEEDBACK_UNCONFIRMED",
    `The post on version ${revision} was not confirmed; repeat the same request to confirm it without posting twice`,
    "retry",
  );
}

async function post(
  request: Extract<
    AgentGalleryFeedbackRequest,
    { operation: "post-gallery-feedback" }
  >,
  fetchLike: typeof fetch,
): Promise<AgentProjectResourceResponse> {
  const note = request.note.trim();
  if (!note)
    return failure(
      request,
      "GALLERY_FEEDBACK_INVALID",
      "Feedback needs words",
      "fix-input",
    );
  if (request.flags?.length && request.kind !== "issue")
    return failure(
      request,
      "GALLERY_FEEDBACK_INVALID",
      'Reasons (flags) go with kind:"issue" only',
      "fix-input",
    );
  if (request.replyTo && (request.kind || request.flags || request.device))
    return failure(
      request,
      "GALLERY_FEEDBACK_INVALID",
      "A reply carries words only; leave out kind, flags and device",
      "fix-input",
    );
  const read = await readReviews(request, fetchLike);
  if ("failed" in read) return read.failed;
  const { revision, items } = read;
  if (request.previewRevision && request.previewRevision !== revision)
    return refusal(request, 409, "stale", revision);
  const entryPath = `/api/gallery/${encodeURIComponent(request.galleryEntryId)}/reviews`;
  const answered = (feedbackId: string, number: number | null) => {
    announceGalleryChange({ entryId: request.galleryEntryId });
    return {
      apiVersion: AGENT_API_VERSION,
      requestId: request.requestId,
      operation: request.operation,
      ok: true as const,
      galleryEntryId: request.galleryEntryId,
      previewRevision: revision,
      feedbackId,
      number,
      url: reviewUrl(request.galleryEntryId, feedbackId),
    };
  };

  if (request.replyTo) {
    const root = items.find(
      (item) =>
        item.public &&
        (item.id === request.replyTo ||
          item.replies?.some((reply) => reply.id === request.replyTo)),
    );
    if (!root || root.kind === "pass")
      return failure(
        request,
        "GALLERY_FEEDBACK_NOT_FOUND",
        "No public comment, issue or reply has that ID; read the feedback for message IDs",
        "fix-input",
      );
    const path = `${entryPath}/${encodeURIComponent(root.id)}/replies`;
    try {
      const key = await prepareGallerySubmission(path, fetchLike);
      if (typeof key !== "string")
        return refusal(request, key.status, undefined, revision);
      const response = await fetchLike(path + "/commit", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ targetId: request.replyTo, note }),
      });
      const payload = (await response.json().catch(() => null)) as {
        reply?: ShownReviewReply;
        error?: string;
      } | null;
      if (!response.ok || typeof payload?.reply?.id !== "string")
        return refusal(request, response.status, payload?.error, revision);
      return answered(payload.reply.id, root.number);
    } catch {
      return refusal(request, 0, undefined, revision);
    }
  }

  const anchor = request.device
    ? await deviceAnchor(request, request.device, fetchLike)
    : null;
  if (anchor && "failed" in anchor) return anchor.failed;
  const kind = request.kind ?? "comment";
  try {
    // One intent per identical post, so a repeated request never posts twice.
    const response = await galleryPublicationRequest(
      entryPath,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind,
          revision,
          note,
          anchor,
          ...(kind === "issue" && request.flags?.length
            ? { flags: request.flags }
            : {}),
        }),
      },
      fetchLike,
    );
    const payload = (await response.json().catch(() => null)) as {
      review?: ShownReview;
      error?: string;
    } | null;
    if (!response.ok || typeof payload?.review?.id !== "string")
      return refusal(request, response.status, payload?.error, revision);
    return answered(payload.review.id, payload.review.number);
  } catch {
    return refusal(request, 0, undefined, revision);
  }
}

/** Serve an Agent's Gallery feedback request in the Editor's session. */
export function createAgentGalleryFeedback(fetchLike: typeof fetch = fetch) {
  return async (
    request: AgentGalleryFeedbackRequest,
  ): Promise<AgentProjectResourceResponse> => {
    if (request.operation === "post-gallery-feedback")
      return post(request, fetchLike);
    const read = await readReviews(request, fetchLike);
    if ("failed" in read) return read.failed;
    return {
      apiVersion: AGENT_API_VERSION,
      requestId: request.requestId,
      operation: request.operation,
      ok: true,
      galleryEntryId: request.galleryEntryId,
      previewRevision: read.revision,
      items: feedbackItems(read.items),
      url: reviewUrl(request.galleryEntryId),
    };
  };
}
