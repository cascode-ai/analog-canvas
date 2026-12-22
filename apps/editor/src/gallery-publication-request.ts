import { rereadSession } from "./components/account";

type Pending = {
  dedication?: { time: number };
  fingerprint: string;
  key: string;
};
const pending = new Map<string, Pending>();
function parsePublication(text: string) {
  try {
    const body = JSON.parse(text);
    return body?.dedication ? body : null;
  } catch {
    return null;
  }
}

function readPending(identity: string): Pending | undefined {
  const current = pending.get(identity);
  if (current) return current;
  try {
    const stored = JSON.parse(
      globalThis.sessionStorage?.getItem(identity) ?? "null",
    ) as Pending | null;
    if (
      stored &&
      typeof stored.fingerprint === "string" &&
      typeof stored.key === "string"
    )
      return stored;
  } catch {
    /* Memory retains retry identity when storage is unavailable. */
  }
  return undefined;
}

function forgetPending(identity: string) {
  pending.delete(identity);
  try {
    globalThis.sessionStorage?.removeItem(identity);
  } catch {
    /* Storage may be disabled. */
  }
}

export async function prepareGallerySubmission(
  path: string,
  fetchLike: typeof fetch,
): Promise<string | Response> {
  const prepared = await fetchLike(path + "/intent", {
    method: "POST",
    credentials: "same-origin",
  });
  if (!prepared.ok) return prepared;
  const payload = (await prepared.json()) as { key?: unknown };
  if (
    typeof payload.key !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(payload.key)
  )
    throw new Error("Submission could not be prepared. Please try again.");
  return payload.key;
}

// Concurrent clicks can both reach preparation before session storage has a key.
const preparing = new Map<string, Promise<string | Response>>();
async function prepareOnce(
  identity: string,
  path: string,
  fetchLike: typeof fetch,
) {
  const running = preparing.get(identity);
  const request = running ?? prepareGallerySubmission(path, fetchLike);
  if (!running) preparing.set(identity, request);
  try {
    const result = await request;
    return typeof result === "string" ? result : result.clone();
  } finally {
    if (!running) preparing.delete(identity);
  }
}

/** Every Gallery write a person makes. A refused session is read again, so
 * the page offers sign-in or names the account it now is. */
export async function galleryPublicationRequest(
  path: string,
  init: RequestInit,
  fetchLike: typeof fetch = fetch,
  options: PublicationRequestOptions = {},
): Promise<Response> {
  const response = await sendPublication(path, init, fetchLike, options);
  if (
    !import.meta.env?.ICM_DESKTOP &&
    (response.status === 401 || (await isAccountChange(response)))
  )
    await rereadSession(fetchLike);
  return response;
}

async function isAccountChange(response: Response): Promise<boolean> {
  if (response.status !== 409) return false;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { error?: unknown } | null;
  return body?.error === "account-changed";
}

interface PublicationRequestOptions {
  accountId?: string | undefined;
  onConfirmed?: (replayed: boolean) => void;
}

/** Keep one publication intent across an uncertain reply and a page reload. */
async function sendPublication(
  path: string,
  init: RequestInit,
  fetchLike: typeof fetch,
  { accountId, onConfirmed }: PublicationRequestOptions,
): Promise<Response> {
  const endpoint = `canvas-publication:${init.method ?? "POST"}:${path}`;
  const identity = accountId ? `${endpoint}:account:${accountId}` : endpoint;
  const review = /^\/api\/gallery\/([^/]+)\/reviews$/.exec(path);
  const firstSubmission =
    init.method === "POST" &&
    (path === "/api/gallery/submissions" || review !== null);
  const publication =
    typeof init.body === "string" &&
    (path === "/api/gallery/submissions" || init.method === "PUT")
      ? parsePublication(init.body)
      : null;
  const bytes = new TextEncoder().encode(
    publication
      ? JSON.stringify({
          ...publication,
          dedication: undefined,
          publisher: publication.dedication.publisher,
        })
      : String(init.body ?? ""),
  );
  const fingerprint = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const previous = readPending(identity);
  const legacy = accountId && !previous ? readPending(endpoint) : undefined;
  const saved = previous ?? legacy;
  let command = saved?.fingerprint === fingerprint ? saved : undefined;
  // A lost create may already be durable. Reconfirm with the original key.
  if (
    command &&
    publication &&
    Date.now() - (command.dedication?.time ?? 0) >= 300000
  )
    command = { ...command, dedication: publication.dedication };
  if (!command) {
    let key = crypto.randomUUID() as string;
    if (firstSubmission) {
      const prepared = await prepareOnce(
        identity + ":" + fingerprint,
        path,
        fetchLike,
      );
      if (typeof prepared !== "string") return prepared;
      key = prepared;
    }
    command = { fingerprint, key, dedication: publication?.dedication };
  }
  if (publication && command.dedication)
    init = {
      ...init,
      body: JSON.stringify({ ...publication, dedication: command.dedication }),
    };
  pending.set(identity, command);
  try {
    globalThis.sessionStorage?.setItem(identity, JSON.stringify(command));
    if (command === legacy) forgetPending(endpoint);
  } catch {
    /* Reference images and drawings stay out of session storage. */
  }
  const headers = new Headers(init.headers);
  headers.set("idempotency-key", command.key);
  const response = await fetchLike(firstSubmission ? path + "/commit" : path, {
    ...init,
    headers,
  });
  if (
    response.ok &&
    init.method === "PATCH" &&
    /^\/api\/gallery\/[^/]+\/reviews\/[^/]+$/.test(path)
  ) {
    const result = await response
      .clone()
      .json()
      .catch(() => null);
    if (result?.ok !== true)
      return Response.json({ error: "action-unconfirmed" }, { status: 502 });
  }
  if (firstSubmission && response.ok) {
    // Headers alone do not acknowledge a commit. Read the complete small
    // result before retiring the intent; the caller still consumes its copy.
    // Request drawing bytes are never copied into this receipt check.
    const payload = (await response.clone().json()) as {
      id?: unknown;
      review?: { id?: unknown; entryId?: unknown };
    } | null;
    const id = review ? payload?.review?.id : payload?.id;
    if (
      typeof id !== "string" ||
      !id ||
      (review && payload?.review?.entryId !== review[1])
    )
      throw new Error("Submission was not confirmed. Please try again.");
  }
  // A refusal can follow an already committed, unanswered request. Only a
  // confirmed result or changed payload starts a new command. Server receipts
  // bind the key to the authenticated account as well as the request.
  if (
    response.ok &&
    response.status !== 207 &&
    pending.get(identity)?.key === command.key
  ) {
    onConfirmed?.(command === saved);
    forgetPending(identity);
  }
  return response;
}
