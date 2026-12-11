import type {
  GalleryPresentationChange,
  GalleryPresentationEntry,
  GalleryPresentationList,
  GalleryFlagConfirmation,
  GalleryFlagChange,
} from "../../../worker/gallery-presentation";
import {
  announceGalleryChange,
  galleryPinnedEntries,
  loadGalleryEntry,
  loadGalleryFeed,
  type GalleryChange,
  type GalleryFeedEntry,
  type GalleryFeedQuery,
} from "./gallery-client";
import {
  sameGalleryHiddenReadings,
  type GalleryHiddenReadings,
} from "./gallery-hidden-readings";
import { galleryPublicationRequest } from "./gallery-publication-request";
import {
  galleryFlagCommandPrefix,
  nextGalleryFlagOrder,
} from "./gallery-flag-command";
import {
  OFFLINE_FAILURE,
  isRequestFailure,
  requestFailureOf,
  UNREADABLE_REPLY,
  type RequestFailure,
} from "./request-failure";

function uncachedRead(signal: AbortSignal): typeof fetch {
  return (input, init) => fetch(input, { ...init, signal, cache: "no-store" });
}

export async function readConfirmedPinHead(
  query: GalleryFeedQuery,
  signal: AbortSignal,
) {
  const result = await loadGalleryFeed(uncachedRead(signal), {
    ...query,
    pinned: true,
  });
  if (isRequestFailure(result) || result.partialPins) return;
  return galleryPinnedEntries(result);
}

export async function readConfirmedFlag(
  entryId: string,
  field: GalleryFlagChange["field"],
  signal: AbortSignal,
): Promise<GalleryChange | RequestFailure> {
  const entry = await loadGalleryEntry(uncachedRead(signal), entryId);
  if (isRequestFailure(entry)) return entry;
  return field === "pinned"
    ? { entryId, pinnedAt: entry.pinnedAt ?? null }
    : field === "verified"
      ? { entryId, verified: entry.verified === true }
      : { entryId, highlighted: entry.highlighted === true };
}

export async function loadGalleryPresentation(
  signal: AbortSignal,
): Promise<GalleryPresentationList | RequestFailure> {
  let response: Response;
  try {
    response = await fetch("/api/gallery/presentation", {
      credentials: "same-origin",
      signal,
    });
  } catch {
    return OFFLINE_FAILURE;
  }
  if (!response.ok)
    return requestFailureOf(response, "Could not load Gallery presentation.");
  try {
    const result = (await response.json()) as GalleryPresentationList;
    if (Array.isArray(result.entries) && Array.isArray(result.homePinnedIds))
      return result;
  } catch {
    // The Settings route also runs while a new Worker is rolling out.
  }
  return UNREADABLE_REPLY;
}

/** The card as the site now answers it; the wall reads it again if this fails. */
async function answeredCard(
  entryId: string,
): Promise<GalleryChange["readings"] | undefined> {
  try {
    const response = await fetch(
      `/api/gallery/${encodeURIComponent(entryId)}?summary=1`,
      { credentials: "same-origin", cache: "no-store" },
    );
    if (!response.ok) return undefined;
    const { entry } = (await response.json()) as { entry?: GalleryFeedEntry };
    if (!entry) return undefined;
    return {
      ...(entry.card ? { card: entry.card } : {}),
      ...(entry.cardReadings ? { cardReadings: entry.cardReadings } : {}),
      ...(entry.hiddenReadings ? { hiddenReadings: entry.hiddenReadings } : {}),
    };
  } catch {
    return undefined;
  }
}

export type GalleryPresentationFailure = RequestFailure & {
  recheck?: boolean;
};

type GalleryPresentationProgress = "saved" | "synced" | "pending";

const messages = {
  saved: "Saved. Syncing to this region…",
  synced: "Synced to this region.",
  pending: "Saved. Waiting for this region to sync.",
} satisfies Record<GalleryPresentationProgress, string>;

function galleryPresentationMessage(
  name: string,
  field: GalleryPresentationChange["field"],
  stage: GalleryPresentationProgress,
) {
  const label = {
    pinned: "Pin",
    highlighted: "Highlight",
    verified: "Verified",
    hiddenReadings: "Card readings",
  }[field];
  return `${label} for “${name}”. ${messages[stage]}`;
}

type PresentationProgress = {
  report: (message: string) => void;
  isCurrent?: () => boolean;
};
type PresentationPropagation = {
  writer: "cn" | "overseas";
  epoch: string;
  sequence: number;
};
type ReplicaPresentation =
  | { state: "superseded" }
  | {
      state: "synced";
      pinnedAt: string | null;
      highlighted: boolean;
      verified?: boolean;
      hiddenReadings?: GalleryHiddenReadings;
    };
export type GalleryPresentationResult = GalleryChange & {
  propagationPending?: true;
};

function validPropagation(
  value: PresentationPropagation | undefined,
): value is PresentationPropagation {
  return (
    !!value &&
    (value.writer === "cn" || value.writer === "overseas") &&
    typeof value.epoch === "string" &&
    /^[A-Za-z0-9-]{1,80}$/.test(value.epoch) &&
    Number.isSafeInteger(value.sequence) &&
    value.sequence >= 0
  );
}

async function waitForReplica(
  url: string,
  { writer, epoch, sequence }: PresentationPropagation,
  isCurrent: () => boolean,
): Promise<ReplicaPresentation | null> {
  const status =
    url +
    "/sync?" +
    new URLSearchParams({ writer, epoch, sequence: String(sequence) });
  const deadline = performance.now() + 10 * 60_000;
  for (
    let delay = 1_000;
    performance.now() < deadline && isCurrent();
    delay = Math.min(delay * 2, 10_000)
  ) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (!isCurrent()) return null;
    try {
      const response = await fetch(status, {
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.timeout(5_000),
      });
      if ([401, 403].includes(response.status)) return null;
      if (response.ok) {
        const result = await response.json();
        if (result?.state === "superseded") return result;
        if (
          result?.state === "synced" &&
          (result.pinnedAt === null || typeof result.pinnedAt === "string") &&
          typeof result.highlighted === "boolean" &&
          (result.verified === undefined ||
            typeof result.verified === "boolean")
        )
          return result;
      }
    } catch {
      // A transient status failure leaves the writer acknowledgment intact.
    }
  }
  return null;
}

function matchesReplica(
  local: ReplicaPresentation,
  input: GalleryPresentationChange,
  expected: GalleryFlagConfirmation | undefined,
): boolean {
  if (local.state !== "synced") return false;
  if (input.field === "hiddenReadings")
    return sameGalleryHiddenReadings(local.hiddenReadings, input.readings);
  if (input.field === "highlighted") return local.highlighted === input.enabled;
  if (input.field === "verified")
    return (local.verified ?? false) === input.enabled;
  return expected && "pinnedAt" in expected
    ? local.pinnedAt === expected.pinnedAt
    : Boolean(local.pinnedAt) === input.enabled;
}

interface PresentationReply {
  id: string;
  status: string;
  presentation?: GalleryFlagConfirmation;
  propagation?: PresentationPropagation;
}

type FlagCommand = { key: string; enabled: boolean };
const flagCommands = new Map<string, FlagCommand>();
const BROWSER_ID_KEY = "icm.gallery.presentation.browser";
let browserIdentity: string | undefined;

function flagBrowserIdentity(): string {
  if (browserIdentity) return browserIdentity;
  const generated = crypto.randomUUID().replaceAll("-", "");
  try {
    const stored = localStorage.getItem(BROWSER_ID_KEY);
    if (stored && /^[a-f0-9]{32}$/u.test(stored))
      return (browserIdentity = stored);
    localStorage.setItem(BROWSER_ID_KEY, generated);
  } catch {
    // An unavailable store still permits ordering within this document.
  }
  return (browserIdentity = generated);
}

function flagCommand(
  entryId: string,
  { field, enabled }: GalleryFlagChange,
  order: number,
): { slot: string; key: string } {
  const slot = `icm.gallery.presentation:${entryId}:${field}`;
  const prefix = galleryFlagCommandPrefix(
    flagBrowserIdentity(),
    entryId,
    field,
  );
  let command = flagCommands.get(slot);
  if (!command) {
    try {
      command = JSON.parse(sessionStorage.getItem(slot) ?? "null") ?? undefined;
    } catch {
      // In-memory retries still retain their command.
    }
  }
  if (
    command?.enabled !== enabled ||
    typeof command.key !== "string" ||
    !command.key.startsWith(prefix) ||
    !/^\d{16}$/u.test(command.key.slice(prefix.length))
  )
    command = { enabled, key: prefix + String(order).padStart(16, "0") };
  flagCommands.set(slot, command);
  try {
    sessionStorage.setItem(slot, JSON.stringify(command));
  } catch {
    // The retained command lives in memory until it is acknowledged.
  }
  try {
    const latest = localStorage.getItem(slot);
    if (!latest?.startsWith(prefix) || latest < command.key)
      localStorage.setItem(slot, command.key);
  } catch {
    // The writer can still compare commands from this tab.
  }
  return { slot, key: command.key };
}

function forgetFlagCommand(slot: string, key: string) {
  if (flagCommands.get(slot)?.key !== key) return;
  flagCommands.delete(slot);
  try {
    sessionStorage.removeItem(slot);
  } catch {
    // The store may be blocked.
  }
}

function newerFlagCommand(slot: string, key: string): boolean {
  try {
    const latest = localStorage.getItem(slot);
    return !!latest && latest > key;
  } catch {
    // Document-local ordering still applies when storage is unavailable.
    return false;
  }
}

async function failureCode(response: Response | null): Promise<unknown> {
  return response && !response.ok
    ? (
        await response
          .clone()
          .json()
          .catch(() => null)
      )?.error
    : undefined;
}

const legacyFlagReads = new Map<string, Promise<Response | undefined>>();

/** One action reconciles the old key. Any later choice uses its ordered key. */
async function legacyFlagReply(
  url: string,
  input: GalleryFlagChange,
  init: RequestInit,
  request: typeof fetch,
): Promise<Response | undefined> {
  const slot = `${url}:${input.field}`;
  const previous = legacyFlagReads.get(slot);
  if (previous) {
    const response = await previous;
    if (
      response &&
      !response.ok &&
      (await failureCode(response)) !== "action-superseded"
    )
      return response;
    return;
  }
  const legacy = reconcileLegacyFlag(url, input, init, request);
  legacyFlagReads.set(slot, legacy);
  try {
    return await legacy;
  } finally {
    legacyFlagReads.delete(slot);
  }
}

async function reconcileLegacyFlag(
  url: string,
  input: GalleryFlagChange,
  init: RequestInit,
  request: typeof fetch,
): Promise<Response | undefined> {
  const slot = `canvas-publication:PATCH:${url}`;
  let raw: string | null;
  let legacy: { key?: unknown; fingerprint?: unknown } | null;
  try {
    raw = sessionStorage.getItem(slot);
    legacy = JSON.parse(raw ?? "null") as typeof legacy;
  } catch {
    return;
  }
  if (
    typeof legacy?.key !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(legacy.key)
  )
    return;
  const fingerprint = async (body: string) =>
    Array.from(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)),
      ),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
  const desired = String(init.body);
  const opposite = JSON.stringify({ [input.field]: !input.enabled });
  const same = legacy.fingerprint === (await fingerprint(desired));
  if (!same && legacy.fingerprint !== (await fingerprint(opposite))) return;
  const headers = new Headers(init.headers);
  headers.set("idempotency-key", legacy.key);
  const response = await request(url, {
    ...init,
    headers,
    body: same ? desired : opposite,
  });
  const terminal =
    response.ok || (await failureCode(response)) === "action-superseded";
  if (terminal) {
    try {
      if (sessionStorage.getItem(slot) === raw) sessionStorage.removeItem(slot);
    } catch {
      // The request still reconciled the stored command.
    }
  }
  if (same || !terminal) return response;
}

/** Settings and the card menu send the same command to the publication writer. */
export async function updateGalleryPresentation(
  entry: Pick<GalleryPresentationEntry, "id" | "name">,
  input: GalleryPresentationChange,
  order?: number,
  progress?: PresentationProgress,
): Promise<GalleryPresentationResult | GalleryPresentationFailure> {
  const message = `Could not update “${entry.name}”. Try again.`;
  const send = async (): Promise<
    GalleryPresentationResult | GalleryPresentationFailure
  > => {
    let reply: PresentationReply | undefined;
    const url = `/api/gallery/${encodeURIComponent(entry.id)}/presentation`;
    const flag =
      input.field !== "hiddenReadings" && order !== undefined
        ? flagCommand(entry.id, input, order)
        : undefined;
    const init: RequestInit = {
      method: "PATCH",
      credentials: "same-origin",
      keepalive: true,
      headers: {
        "content-type": "application/json",
        ...(flag && { "idempotency-key": flag.key }),
        ...(progress && { prefer: "respond-async" }),
      },
      body: JSON.stringify(
        input.field === "hiddenReadings"
          ? { hiddenReadings: input.readings }
          : { [input.field]: input.enabled },
      ),
    };
    const readResponse: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (response.ok) {
        reply = (await response.clone().json()) as PresentationReply;
        if (
          reply?.id !== entry.id ||
          reply.status !== "public" ||
          (response.status === 202 && !validPropagation(reply.propagation))
        )
          throw new Error("Presentation reply could not be confirmed.");
      }
      return response;
    };
    const request = async () => {
      try {
        if (flag && input.field !== "hiddenReadings")
          return (
            (await legacyFlagReply(url, input, init, readResponse)) ??
            (await readResponse(url, init))
          );
        return await galleryPublicationRequest(url, init, readResponse);
      } catch {
        return null;
      }
    };
    const started = performance.now();
    let response = await request();
    let code = await failureCode(response);
    if (
      (flag || progress) &&
      performance.now() - started < 5_000 &&
      (!response ||
        code === "action-unconfirmed" ||
        code === "action-propagation-pending")
    ) {
      // The writer may have committed. Reconcile the retained command once.
      const retry = await request();
      const retryCode = await failureCode(retry);
      if (
        retry &&
        (code !== "action-propagation-pending" ||
          retry.ok ||
          retryCode === "action-superseded")
      ) {
        response = retry;
        code = retryCode;
      }
    }
    if (!response)
      return {
        failure: "offline",
        message: `Could not confirm the change to “${entry.name}”. Try again.`,
      };
    if (!response.ok) {
      if (flag && code === "action-superseded")
        forgetFlagCommand(flag.slot, flag.key);
      const failure = await requestFailureOf(response, message);
      return { ...failure, recheck: code === "action-superseded" };
    }
    const newer = () => !!flag && newerFlagCommand(flag.slot, flag.key);
    const originalChoice = () => (progress?.isCurrent?.() ?? true) && !newer();
    if (flag) forgetFlagCommand(flag.slot, flag.key);
    const field = input.field === "hiddenReadings" ? undefined : input.field;
    if (newer() && field)
      return { entryId: entry.id, rereadPresentation: field };
    let flags = reply?.presentation;
    const reportProgress = (stage: GalleryPresentationProgress) => {
      if (originalChoice())
        progress?.report(
          galleryPresentationMessage(entry.name, input.field, stage),
        );
    };
    if (response.status === 202 && reply?.propagation) {
      reportProgress("saved");
      const replica = await waitForReplica(
        url,
        reply.propagation,
        originalChoice,
      );
      if (newer() && field)
        return { entryId: entry.id, rereadPresentation: field };
      if (!replica) {
        reportProgress("pending");
        return { entryId: entry.id, propagationPending: true };
      }
      if (!matchesReplica(replica, input, flags))
        return {
          failure: "server-error",
          message: "A newer change is visible in this region.",
          recheck: true,
        };
      if (replica.state === "synced" && input.field === "pinned")
        flags = { pinnedAt: replica.pinnedAt };
      reportProgress("synced");
    }
    let change: GalleryChange = { entryId: entry.id };
    if (input.field === "pinned") {
      if (flags && "pinnedAt" in flags) change.pinnedAt = flags.pinnedAt;
      else change.pinned = input.enabled; // Older writers answer without a pin time.
    } else if (input.field === "highlighted") {
      change.highlighted =
        flags && "highlighted" in flags ? flags.highlighted : input.enabled;
    } else if (input.field === "verified") {
      change.verified =
        flags && "verified" in flags ? flags.verified : input.enabled;
    } else {
      const readings = await answeredCard(entry.id);
      if (readings) change.readings = readings;
      announceGalleryChange(change);
    }
    return change;
  };
  try {
    return await send();
  } catch {
    return { failure: "offline", message };
  }
}

/** Publish a resolved flag from the lazily loaded administration path. */
export function completeGalleryFlag(
  entry: GalleryPresentationEntry,
  field: GalleryFlagChange["field"],
  result: GalleryPresentationResult | GalleryPresentationFailure,
  mounted: boolean,
  current: boolean,
  {
    confirm,
    fail,
  }: {
    confirm: (entry: GalleryPresentationEntry, change: GalleryChange) => void;
    fail: (result: GalleryPresentationFailure) => void;
  },
) {
  if (isRequestFailure(result)) {
    if (current) fail(result);
    return;
  }
  if (result.propagationPending) return;
  const reread = { entryId: entry.id, rereadPresentation: field };
  if (mounted) confirm(entry, current ? result : reread);
  // Other views read committed state; a late notice carries no old flag.
  announceGalleryChange(reread, !mounted);
}

export const PRESENTATION_LOAD_ERROR =
  "Gallery presentation could not load. Refresh the page and try again.";

export type PendingGalleryFlags = Partial<
  Record<GalleryFlagChange["field"], boolean>
>;

export type PendingGalleryFlagMap = Map<
  string,
  { entry: GalleryPresentationEntry; flags: PendingGalleryFlags }
>;

export function withPendingGalleryFlag(
  previous: PendingGalleryFlagMap,
  entry: GalleryPresentationEntry,
  field: GalleryFlagChange["field"],
  value?: boolean,
): PendingGalleryFlagMap {
  const next = new Map(previous);
  const flags = { ...next.get(entry.id)?.flags, [field]: value };
  if (
    flags.pinned === undefined &&
    flags.highlighted === undefined &&
    flags.verified === undefined
  )
    next.delete(entry.id);
  else next.set(entry.id, { entry, flags });
  return next;
}

export type GalleryFlagCommandCallbacks = {
  confirm: (entry: GalleryPresentationEntry, change: GalleryChange) => void;
  fail: (result: GalleryPresentationFailure) => void;
  progress: (message: string) => void;
};

export async function runGalleryFlagCommand(
  entry: GalleryPresentationEntry,
  input: GalleryFlagChange,
  clickOrder: number,
  isMounted: () => boolean,
  isCurrent: () => boolean,
  callbacks: GalleryFlagCommandCallbacks,
): Promise<void> {
  const order = nextGalleryFlagOrder(clickOrder);
  const result = await updateGalleryPresentation(entry, input, order, {
    isCurrent,
    report: callbacks.progress,
  });
  completeGalleryFlag(entry, input.field, result, isMounted(), isCurrent(), {
    confirm: callbacks.confirm,
    fail: callbacks.fail,
  });
}

export async function executeTrackedGalleryFlag({
  entry,
  input,
  clickOrder,
  active,
  isMounted,
  setPending,
  callbacks,
}: {
  entry: GalleryPresentationEntry;
  input: GalleryFlagChange;
  clickOrder: number;
  active: Map<string, number>;
  isMounted: () => boolean;
  setPending: (
    updater: (previous: PendingGalleryFlagMap) => PendingGalleryFlagMap,
  ) => void;
  callbacks: GalleryFlagCommandCallbacks;
}): Promise<void> {
  const key = `${entry.id}:${input.field}`;
  const isCurrent = () => isMounted() && active.get(key) === clickOrder;
  try {
    await runGalleryFlagCommand(
      entry,
      input,
      clickOrder,
      isMounted,
      isCurrent,
      callbacks,
    );
  } catch {
    if (isCurrent())
      callbacks.fail({
        failure: "server-error",
        message: PRESENTATION_LOAD_ERROR,
      });
  } finally {
    if (active.get(key) === clickOrder) {
      active.delete(key);
      if (isMounted())
        setPending((previous) =>
          withPendingGalleryFlag(previous, entry, input.field),
        );
    }
  }
}

export async function runGalleryReadingsCommand(
  entry: Pick<GalleryPresentationEntry, "id" | "name">,
  input: Extract<GalleryPresentationChange, { field: "hiddenReadings" }>,
  callbacks: {
    progress: (message: string) => void;
    confirm: (change: GalleryChange) => void;
    fail: (result: GalleryPresentationFailure) => void;
  },
): Promise<void> {
  const result = await updateGalleryPresentation(entry, input, undefined, {
    report: callbacks.progress,
  });
  if (isRequestFailure(result)) callbacks.fail(result);
  else if (!result.propagationPending) callbacks.confirm(result);
}
