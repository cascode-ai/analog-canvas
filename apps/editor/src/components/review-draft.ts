import type { ReviewAnchor, ShownReview } from "../review-queue";
import type { Sent } from "./review-feedback";

export type ReviewSubmission = {
  kind: ShownReview["kind"];
  revision: string;
  note: string;
  anchor: ReviewAnchor | null;
};

type ReviewDraft = {
  body: ReviewSubmission;
  wroteOn: string;
  anchorOn?: string | null;
};

type StoredDraft = ReviewDraft & { pending: boolean };

const memoryDrafts = new Map<string, StoredDraft>();
const submissions = new Map<string, Promise<Sent>>();

export function readReviewDraft(key: string): StoredDraft | null {
  const inMemory = memoryDrafts.get(key);
  if (inMemory) return inMemory;
  try {
    const draft = JSON.parse(
      sessionStorage.getItem(key) ?? "null",
    ) as StoredDraft | null;
    if (
      !draft ||
      typeof draft.wroteOn !== "string" ||
      (draft.anchorOn != null && typeof draft.anchorOn !== "string") ||
      typeof draft.pending !== "boolean" ||
      typeof draft.body?.note !== "string" ||
      typeof draft.body.revision !== "string" ||
      !["comment", "issue", "pass"].includes(draft.body.kind) ||
      (draft.body.anchor !== null &&
        !["box", "device"].includes(draft.body.anchor?.kind))
    )
      return null;
    return draft;
  } catch {
    return null;
  }
}

export function saveReviewDraft(key: string, draft: StoredDraft | null) {
  if (draft) memoryDrafts.set(key, draft);
  else memoryDrafts.delete(key);
  try {
    if (draft) sessionStorage.setItem(key, JSON.stringify(draft));
    else sessionStorage.removeItem(key);
  } catch {
    /* The draft remains available while this page is open. */
  }
}

/** Preserve the attempted payload while the transport retains its intent. */
export function submitReviewDraft(
  key: string,
  attempted: ReviewDraft,
  send: (body: ReviewSubmission, confirmed: () => void) => Promise<Sent>,
): Promise<Sent> {
  const active = submissions.get(key);
  if (active) return active;
  const { body } = attempted;
  const draft = { ...attempted, pending: true };
  saveReviewDraft(key, draft);
  let confirmed = false;
  const request = send(body, () => {
    confirmed = true;
    saveReviewDraft(key, null);
  })
    .then((result) => {
      if (!confirmed) {
        const saved =
          "item" in result || (body.kind === "pass" && !result.pending)
            ? null
            : { ...draft, pending: result.pending === true };
        saveReviewDraft(key, saved);
      }
      return result;
    })
    .finally(() => submissions.delete(key));
  submissions.set(key, request);
  return request;
}
