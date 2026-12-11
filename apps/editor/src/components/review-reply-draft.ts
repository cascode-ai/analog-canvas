import { useEffect, useState } from "react";
import type { ShownReviewReply } from "../review-queue";
import type {
  ReplyIntent,
  ReplySubmission,
  SentReply,
} from "./review-feedback";

export type ReplyDraft = ReplySubmission & {
  id: string;
  reviewId: string;
  unconfirmed: boolean;
  intentKey?: string;
};

const drafts = new Map<string, ReplyDraft | null>();
const inFlight = new Map<string, Promise<SentReply>>();

function readDraft(key: string | null): ReplyDraft | null {
  if (!key) return null;
  if (drafts.has(key)) return drafts.get(key) ?? null;
  try {
    const draft = JSON.parse(
      sessionStorage.getItem(key) ?? "null",
    ) as Partial<ReplyDraft> | null;
    return draft &&
      typeof draft.id === "string" &&
      typeof draft.reviewId === "string" &&
      typeof draft.targetId === "string" &&
      typeof draft.note === "string" &&
      typeof draft.unconfirmed === "boolean" &&
      (draft.intentKey === undefined || typeof draft.intentKey === "string") &&
      (draft.referenceRevision === undefined ||
        typeof draft.referenceRevision === "string")
      ? (draft as ReplyDraft)
      : null;
  } catch {
    return null;
  }
}

function writeDraft(key: string, next: ReplyDraft | null) {
  drafts.set(key, next);
  try {
    if (next) sessionStorage.setItem(key, JSON.stringify(next));
    else sessionStorage.removeItem(key);
  } catch {
    // The draft and its prepared intent remain in memory.
  }
}

type SendReply = (
  reviewId: string,
  body: ReplySubmission,
  intent: ReplyIntent,
) => Promise<SentReply>;

function submitDraft(
  key: string,
  draft: ReplyDraft,
  reviewerId: string,
  send: SendReply,
): Promise<SentReply> {
  const pending = inFlight.get(draft.id);
  if (pending) return pending;

  // A mounted drawing can come and go while this draft's request is in flight.
  const persist = (next: ReplyDraft | null) => {
    if (readDraft(key)?.id === draft.id) writeDraft(key, next);
  };
  let attempted = { ...draft, unconfirmed: true };
  persist(attempted);
  const request = send(
    draft.reviewId,
    {
      targetId: draft.targetId,
      note: draft.note.trim(),
      ...(draft.referenceRevision
        ? { referenceRevision: draft.referenceRevision }
        : {}),
    },
    {
      key: draft.intentKey,
      reviewerId,
      onPrepared: (intentKey) => {
        attempted = { ...attempted, intentKey };
        persist(attempted);
      },
    },
  )
    .then((result) => {
      persist(
        "reply" in result
          ? null
          : { ...attempted, unconfirmed: result.unconfirmed },
      );
      return result;
    })
    .finally(() => inFlight.delete(draft.id));
  inFlight.set(draft.id, request);
  return request;
}

export function useReviewReplyDraft(
  entryId: string,
  viewerId: string | null,
  send: SendReply,
  onReply: (reply: ShownReviewReply) => void,
) {
  const key = viewerId ? `icm.review.reply:${viewerId}:${entryId}` : null;
  const [saved, setSaved] = useState(() => ({ key, draft: readDraft(key) }));
  if (saved.key !== key) setSaved({ key, draft: readDraft(key) });
  const draft = saved.key === key ? saved.draft : null;
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const draftId = draft?.id;
  useEffect(() => {
    const request = draftId ? inFlight.get(draftId) : undefined;
    if (!request) {
      // The write may settle after the drawing rendered but before this effect.
      const latest = readDraft(key);
      setSaved((previous) =>
        previous.key === key &&
        (previous.draft?.id !== latest?.id ||
          previous.draft?.unconfirmed !== latest?.unconfirmed)
          ? { key, draft: latest }
          : previous,
      );
      return;
    }
    let current = true;
    setSending(true);
    void request.then((result) => {
      if (!current) return;
      if ("reply" in result) onReply(result.reply);
      else setError(result.error);
      setSaved({ key, draft: readDraft(key) });
      setSending(false);
    });
    return () => {
      current = false;
    };
  }, [draftId, key, onReply]);

  const change = (next: ReplyDraft | null) => {
    if (!key) return;
    // Editing a definitively refused draft prepares a new intent for the new payload.
    const updated = next ? { ...next } : null;
    if (updated && !updated.unconfirmed) delete updated.intentKey;
    writeDraft(key, updated);
    setSaved({ key, draft: updated });
    setError(null);
  };
  const submit = async () => {
    if (!key || !viewerId || !draft) return;
    const current = readDraft(key);
    if (current?.id !== draft.id || !current.note.trim()) {
      setSaved({ key, draft: current });
      return;
    }
    setSending(true);
    setError(null);
    try {
      const request = submitDraft(key, current, viewerId, send);
      setSaved({ key, draft: readDraft(key) });
      const result = await request;
      if ("reply" in result) onReply(result.reply);
      else setError(result.error);
    } finally {
      setSaved({ key, draft: readDraft(key) });
      setSending(false);
    }
  };
  return { draft, change, submit, sending, error };
}
