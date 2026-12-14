// The requests that post feedback and replies on a Gallery drawing. Review,
// a circuit's opened card and the Agent all send through these, so a retry
// never posts twice and the China site always learns who wrote.

import { actionMessage } from "../request-failure";
import {
  galleryPublicationRequest,
  prepareGallerySubmission,
} from "../gallery-publication-request";
import type { ShownReviewReply } from "../review-queue";
import type { ReviewSubmission } from "./review-draft";

/** A commit can lose its small receipt before or after the headers arrive. */
async function tryFeedbackCommit(
  fetchLike: typeof fetch,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
) {
  const response = await fetchLike(input, init).catch(() => null);
  if (!response) return null;
  try {
    // Wait for the body here. The publication client still validates the
    // receipt and keeps a complete but invalid response for manual recovery.
    if (response.ok) await response.clone().arrayBuffer();
    if (response.status === 503) {
      const failure = await response.clone().json();
      if (
        failure?.error === "review-version-unconfirmed" ||
        failure?.error === "action-propagation-pending" ||
        failure?.error === "action-unconfirmed"
      )
        return null;
    }
    return response;
  } catch (error) {
    // A complete but malformed error response needs explicit confirmation.
    return error instanceof SyntaxError ? response : null;
  }
}

export function reviewHeaders(viewerId?: string) {
  return {
    "content-type": "application/json",
    ...(viewerId ? { "x-canvas-reviewer": viewerId } : {}),
  };
}

export type ReviewCommit = {
  /** Null when no usable response came back. */
  response: Response | null;
  /** The commit went out, so the post may have landed. */
  attempted: boolean;
  /** The receipt answered a repeat of an earlier send. */
  replayed: boolean;
};

/**
 * Post a comment, issue or pass. One intent covers a lost reply or a reload,
 * so a retry of the same body never posts twice.
 */
export async function commitReview(
  base: string,
  body: ReviewSubmission & { flags?: readonly string[] },
  fetchLike: typeof fetch,
  viewerId: string | undefined,
  confirmed: () => void = () => {},
): Promise<ReviewCommit> {
  const sent: ReviewCommit = {
    response: null,
    attempted: false,
    replayed: false,
  };
  const commit: typeof fetch = async (input, init) => {
    if (input !== base + "/commit") return fetchLike(input, init);
    sent.attempted = true;
    if (body.kind === "pass") return fetchLike(input, init);
    const response = await tryFeedbackCommit(fetchLike, input, init);
    if (response) return response;
    // A region can catch up during this pause. Reuse the original body,
    // account and command key, even if the first write already landed.
    await new Promise((resolve) => setTimeout(resolve, 600));
    sent.replayed = true;
    return fetchLike(input, init);
  };
  try {
    sent.response = await galleryPublicationRequest(
      base,
      {
        method: "POST",
        credentials: "same-origin",
        headers: reviewHeaders(viewerId),
        body: JSON.stringify(body),
      },
      commit,
      {
        accountId: viewerId,
        onConfirmed: (reusedIntent) => {
          sent.replayed ||= reusedIntent;
          confirmed();
        },
      },
    );
  } catch {
    // The caller reads `attempted` to tell a lost post from an unsent one.
  }
  return sent;
}

export type ReplySubmission = {
  targetId: string;
  note: string;
  referenceRevision?: string;
};
export type ReplyIntent = {
  key: string | undefined;
  reviewerId: string;
  onPrepared(key: string): void;
};
export type SentReply =
  { reply: ShownReviewReply } | { error: string; unconfirmed: boolean };

const unconfirmedReply = {
  error: "The reply could not be confirmed. Try again.",
  unconfirmed: true,
};

/**
 * Reply in a message's thread. The caller keeps the prepared intent until
 * the reply is confirmed or refused, so a retry never posts twice.
 */
export async function commitReply(
  entryId: string,
  reviewId: string,
  body: ReplySubmission,
  intent: ReplyIntent,
  fetchLike: typeof fetch,
  onAccountChanged: () => void,
): Promise<SentReply> {
  try {
    const path = `/api/gallery/${encodeURIComponent(entryId)}/reviews/${encodeURIComponent(reviewId)}/replies`;
    let key = intent.key;
    if (!key) {
      const prepared = await prepareGallerySubmission(path, fetchLike);
      if (typeof prepared !== "string") {
        if (prepared.status === 401) onAccountChanged();
        return {
          error:
            prepared.status === 401
              ? "Sign in (top right) to reply."
              : "The reply could not be prepared. Try again.",
          unconfirmed: false,
        };
      }
      key = prepared;
      intent.onPrepared(key);
    }
    const response = await fetchLike(path + "/commit", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: JSON.stringify({
        ...body,
        expectedReviewerId: intent.reviewerId,
      }),
    });
    if (response.status === 401) {
      onAccountChanged();
      return { error: "Sign in (top right) to reply.", unconfirmed: true };
    }
    const payload = (await response.json()) as {
      reply?: ShownReviewReply;
      error?: string;
    } | null;
    if (response.status === 409 && payload?.error === "reviewer-changed") {
      onAccountChanged();
      return {
        error: "Your account changed. Sign back in to post this reply.",
        unconfirmed: true,
      };
    }
    // The writer checks its receipt before refusing an unavailable version.
    if (response.status === 409 && payload?.error === "version-unavailable")
      return {
        error:
          "That published version is unavailable. Change or clear the version and try again.",
        unconfirmed: false,
      };
    const outcome = actionMessage(payload?.error);
    if (outcome)
      return {
        error: outcome,
        unconfirmed: payload?.error !== "action-superseded",
      };
    const reply = payload?.reply;
    return response.ok &&
      typeof reply?.id === "string" &&
      reply.id !== "" &&
      reply.entryId === entryId &&
      reply.reviewId === reviewId &&
      reply.targetId === body.targetId &&
      reply.note === body.note &&
      reply.referenceRevision === body.referenceRevision &&
      typeof reply.reviewer === "string" &&
      typeof reply.at === "string" &&
      reply.mine === true
      ? { reply }
      : unconfirmedReply;
  } catch {
    return unconfirmedReply;
  }
}
