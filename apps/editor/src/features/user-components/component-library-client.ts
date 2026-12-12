import {
  parseSharedComponentEntry,
  parseSharedComponentMetadata,
} from "./component-library-entry";
import type { ComponentDefinition } from "@icm/model";
// The subpath holds only the library schemas, not the Agent adapter (#1673).
import {
  ComponentLibrarySummarySchema,
  ComponentCatalogAuthorSchema,
  type ComponentCatalogQuery,
  type ComponentLibrarySummary,
} from "@icm/agent-adapter/component-resource";
import { SymbolDefinitionSchema, type SymbolDefinition } from "@icm/symbols";
import {
  type SharedDefinitionPayload,
  type ComponentLibraryPage,
  type ComponentLibraryStatus,
  type ComponentVersionSummary,
  type ComponentVisibility,
  type SharedComponent,
  type RejectedSharedComponent,
  type ComponentLibrarySummaryPage,
  summarizeSharedComponent,
} from "./component-library-contract";
import { actionMessage } from "../../request-failure";
import { definitionError } from "./component-definition-error";

import { ComponentLibraryError } from "./component-library-error";
export { ComponentLibraryError } from "./component-library-error";
async function responseJson(response: Response) {
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok)
    throw new ComponentLibraryError(
      isRecord(payload) && typeof payload.error === "string"
        ? (actionMessage(payload.error) ?? payload.error)
        : `Component library unavailable (${response.status})`,
      response.status,
      false,
      isRecord(payload) && typeof payload.code === "string"
        ? payload.code
        : undefined,
      isRecord(payload) &&
        isRecord(payload.existing) &&
        typeof payload.existing.id === "string" &&
        typeof payload.existing.revision === "number"
        ? { id: payload.existing.id, revision: payload.existing.revision }
        : undefined,
    );
  if (!isRecord(payload))
    throw new Error("Component library unavailable: invalid response");
  return payload;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Bound fetch and body reads together; a write timeout has an unknown outcome. */
async function libraryJson(
  url: string,
  init: RequestInit,
  fetchLibrary: typeof fetch,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  let rejectWait!: (reason: unknown) => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    rejectWait = reject;
  });
  const abort = () => {
    controller.abort();
    rejectWait(signal?.reason);
  };
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => {
    controller.abort();
    rejectWait(
      new ComponentLibraryError(
        init.method === "PUT" || init.method === "PATCH"
          ? "Publication outcome is unknown. Retry the same operation before editing again."
          : "Component library timed out. Try again.",
        408,
        init.method === "PUT" || init.method === "PATCH",
      ),
    );
  }, 10_000);
  try {
    return await Promise.race([
      fetchLibrary(url, {
        credentials: "same-origin",
        cache: "no-store",
        ...init,
        signal: controller.signal,
      }).then(responseJson),
      interrupted,
    ]);
  } catch (error) {
    if (
      !(error instanceof ComponentLibraryError) &&
      (init.method === "PUT" || init.method === "PATCH")
    )
      throw new ComponentLibraryError(
        "Publication outcome is unknown. Retry the same operation before editing again.",
        503,
        true,
      );
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/** Uncached account check before a fixed publication operation is sent. */
export async function publicationAccount(
  fetchLike: typeof fetch = fetch,
): Promise<{ id: string; isAdmin: boolean } | null> {
  const payload = await libraryJson("/api/auth/me", {}, fetchLike);
  const user = payload.user;
  return isRecord(user) && typeof user.id === "string"
    ? { id: user.id, isAdmin: user.isAdmin === true }
    : null;
}

export async function loadSharedComponentSummaries(
  query: string,
  cursor: string | null,
  deleted = false,
  signal?: AbortSignal,
  fetchLibrary: typeof fetch = fetch,
  catalog?: ComponentCatalogQuery,
  ifCatalogRevision?: number,
  /** Also the signed-in reader's own private records. */
  includePrivate = false,
): Promise<ComponentLibrarySummaryPage> {
  const params = new URLSearchParams({
    q: query,
    limit: catalog ? "128" : "20",
    view: "summary",
  });
  if (cursor) params.set("cursor", cursor);
  if (deleted) params.set("status", "deleted");
  if (includePrivate) params.set("private", "1");
  if (catalog) {
    params.set("catalog", String(catalog.version));
    params.set("type", catalog.type);
    params.set("order", catalog.order);
    if (catalog.authorId) params.set("author", catalog.authorId);
    if (ifCatalogRevision !== undefined)
      params.set("since", String(ifCatalogRevision));
  }
  const payload = await libraryJson(
    `/api/components?${params}`,
    {},
    fetchLibrary,
    signal,
  );
  if (
    !Array.isArray(payload.entries) ||
    (payload.nextCursor !== null && typeof payload.nextCursor !== "string")
  )
    throw Error("Component library unavailable: invalid page");
  if (
    catalog &&
    (!Number.isSafeInteger(payload.catalogRevision) ||
      Number(payload.catalogRevision) < 0)
  )
    throw Error(
      "This library does not support catalog filters yet. Reopen after the update.",
    );
  return {
    entries: payload.entries.map((value): ComponentLibrarySummary => {
      // An older service can still return its complete record during staged deployment.
      const metadata = parseSharedComponentMetadata(value);
      if (isRecord(value) && "definition" in value)
        return summarizeSharedComponent({
          ...metadata,
          definition: value.definition,
          circuit: value.circuit,
        } as SharedComponent);
      return ComponentLibrarySummarySchema.parse(value);
    }),
    nextCursor: payload.nextCursor,
    ...(catalog
      ? {
          catalogRevision: Number(payload.catalogRevision),
          ...(payload.notModified === true ? { notModified: true } : {}),
          ...(Array.isArray(payload.authors)
            ? {
                authors: payload.authors.map((author) =>
                  ComponentCatalogAuthorSchema.parse(author),
                ),
              }
            : {}),
        }
      : {}),
  };
}

/**
 * Revision-bound preview symbols of several records in one read, keyed by
 * `id:revision`; a record the service cannot show is absent. Null when the
 * service predates batched previews.
 */
export async function readSharedComponentPreviews(
  entries: readonly Pick<ComponentLibrarySummary, "id" | "revision">[],
  signal?: AbortSignal,
): Promise<Map<string, SymbolDefinition> | null> {
  const ids = entries.map((entry) => `${entry.id}:${entry.revision}`);
  const payload = await libraryJson(
    `/api/components?view=previews&ids=${encodeURIComponent(ids.join(","))}`,
    {},
    fetch,
    signal,
  );
  if (!Array.isArray(payload.previews)) return null;
  const symbols = new Map<string, SymbolDefinition>();
  for (const item of payload.previews) {
    if (!isRecord(item) || !("symbol" in item)) continue;
    const symbol = SymbolDefinitionSchema.safeParse(item.symbol);
    const key = `${String(item.id)}:${String(item.revision)}`;
    if (symbol.success && ids.includes(key)) symbols.set(key, symbol.data);
  }
  return symbols;
}

export async function readSharedComponentPreview(
  entry: ComponentLibrarySummary,
  signal?: AbortSignal,
) {
  const payload = await libraryJson(
    `/api/components/${encodeURIComponent(entry.id)}?view=preview&revision=${entry.revision}${entry.status === "deleted" ? "&status=deleted" : ""}`,
    {},
    fetch,
    signal,
  );
  if (payload.entry) {
    const full = parseSharedComponentEntry(payload.entry);
    if (full.id !== entry.id || full.revision !== entry.revision)
      throw new ComponentLibraryError(
        "This component changed. Refresh before selecting it.",
        409,
      );
    return full.definition.symbol;
  }
  if (payload.id !== entry.id || payload.revision !== entry.revision)
    throw new ComponentLibraryError(
      "This component changed. Refresh before selecting it.",
      409,
    );
  return SymbolDefinitionSchema.parse(payload.symbol);
}

export async function readSharedComponentRecord(
  entry: Pick<ComponentLibrarySummary, "id" | "revision" | "status">,
  signal?: AbortSignal,
  fetchLibrary: typeof fetch = fetch,
) {
  const payload = await libraryJson(
    `/api/components/${encodeURIComponent(entry.id)}${entry.status === "deleted" ? "?status=deleted" : ""}`,
    {},
    fetchLibrary,
    signal,
  );
  const metadata = parseSharedComponentMetadata(payload.entry);
  if (metadata.id !== entry.id || metadata.revision !== entry.revision)
    throw new ComponentLibraryError(
      "This component changed. Refresh before selecting it.",
      409,
    );
  return payload.entry as Record<string, unknown>;
}
/** Lightweight revision/permission check before reusing a cached public detail. */
export async function checkSharedComponentRevision(
  entry: Pick<ComponentLibrarySummary, "id" | "revision" | "status">,
  signal?: AbortSignal,
) {
  await libraryJson(
    `/api/components/${encodeURIComponent(entry.id)}?view=identity&revision=${entry.revision}${entry.status === "deleted" ? "&status=deleted" : ""}`,
    {},
    fetch,
    signal,
  ).then((payload) => {
    const identity = payload.entry
      ? parseSharedComponentMetadata(payload.entry)
      : payload;
    if (
      identity.id !== entry.id ||
      identity.revision !== entry.revision ||
      identity.status !== entry.status
    )
      throw new ComponentLibraryError(
        "This component changed. Refresh before selecting it.",
        409,
      );
  });
}

export async function loadSharedComponents(
  query: string,
  cursor: string | null,
  deleted = false,
  signal?: AbortSignal,
  fetchLibrary: typeof fetch = fetch,
): Promise<ComponentLibraryPage> {
  const params = new URLSearchParams({ q: query, limit: "20" });
  if (cursor) params.set("cursor", cursor);
  if (deleted) params.set("status", "deleted");
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  let timedOut = false;
  const timeout = setTimeout(() => {
    if (!controller.signal.aborted) {
      timedOut = true;
      controller.abort();
    }
  }, 10_000);
  try {
    const payload = await responseJson(
      await fetchLibrary(`/api/components?${params}`, {
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal,
      }),
    );
    if (
      !Array.isArray(payload.entries) ||
      (payload.nextCursor !== null && typeof payload.nextCursor !== "string")
    )
      throw new Error("Component library unavailable: invalid page");
    const entries: SharedComponent[] = [];
    const rejected: RejectedSharedComponent[] = [];
    for (const value of payload.entries) {
      const metadata = parseSharedComponentMetadata(value);
      try {
        entries.push(parseSharedComponentEntry(value));
      } catch (error) {
        const record = value as Record<string, unknown>;
        const symbol = isRecord(record.definition) && record.definition.symbol;
        rejected.push({
          id: metadata.id,
          author: metadata.author,
          name:
            isRecord(symbol) && typeof symbol.name === "string"
              ? symbol.name
              : metadata.id,
          message: definitionError(error),
          record,
        });
      }
    }
    return {
      entries,
      nextCursor: payload.nextCursor,
      ...(rejected.length ? { rejected } : {}),
    };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (timedOut)
      throw new ComponentLibraryError(
        "Component library timed out. Try again.",
        408,
      );
    throw error;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}
/** Resolve current lifecycle state even for records whose drawing needs repair.
 * The writer checks the original revision and recognizes exact retries. */
export async function readComponentLifecycle(
  id: string,
  fetchLibrary: typeof fetch,
) {
  const payload = await libraryJson(
    `/api/components/${encodeURIComponent(id)}`,
    {},
    fetchLibrary,
  );
  const record = parseSharedComponentMetadata(payload.entry);
  if (record.id !== id)
    throw new ComponentLibraryError("The component target changed.", 409);
  return record;
}

export async function readSharedComponent(
  id: string,
  fetchLibrary: typeof fetch = fetch,
  allowDeleted = false,
): Promise<SharedComponent> {
  const payload = await libraryJson(
    `/api/components/${encodeURIComponent(id)}`,
    {},
    fetchLibrary,
  );
  const entry = parseSharedComponentEntry(payload.entry);
  if (entry.status === "deleted" && !allowDeleted)
    throw new ComponentLibraryError(
      "This component was removed from the library.",
      404,
    );
  if (entry.status === "superseded" && !allowDeleted)
    throw new ComponentLibraryError(
      `This component was merged into ${entry.supersededBy ?? "another record"}.`,
      404,
      false,
      "COMPONENT_SUPERSEDED",
    );
  return entry;
}
/** The signed-in author's own editable records of one name, newest first. */
export interface SameNameComponent {
  id: string;
  revision: number;
  status: "shared" | "private";
  name: string;
  updatedAt: string;
}
export async function readSameNameComponents(
  name: string,
  signal?: AbortSignal,
  fetchLibrary: typeof fetch = fetch,
): Promise<SameNameComponent[]> {
  const payload = await libraryJson(
    `/api/components?view=same-name&name=${encodeURIComponent(name.trim().slice(0, 100))}`,
    {},
    fetchLibrary,
    signal,
  );
  // An older service has no such view; it answers with a plain list.
  if (!Array.isArray(payload.entries)) return [];
  return payload.entries.filter(
    (item): item is SameNameComponent =>
      isRecord(item) &&
      typeof item.id === "string" &&
      Number.isSafeInteger(item.revision) &&
      (item.status === "shared" || item.status === "private") &&
      typeof item.name === "string" &&
      typeof item.updatedAt === "string",
  );
}

/** Earlier definitions of a record, newest first; inserting uses the current one. */
export async function readComponentVersions(
  entry: Pick<ComponentLibrarySummary, "id">,
  signal?: AbortSignal,
  fetchLibrary: typeof fetch = fetch,
): Promise<{ revision: number; versions: ComponentVersionSummary[] }> {
  const payload = await libraryJson(
    `/api/components/${encodeURIComponent(entry.id)}?view=versions`,
    {},
    fetchLibrary,
    signal,
  );
  if (!Number.isSafeInteger(payload.revision))
    throw new Error("Component library unavailable: invalid response");
  return {
    revision: Number(payload.revision),
    versions: Array.isArray(payload.versions)
      ? payload.versions.filter(
          (item): item is ComponentVersionSummary =>
            isRecord(item) &&
            Number.isSafeInteger(item.revision) &&
            typeof item.sourceId === "string" &&
            typeof item.name === "string" &&
            typeof item.savedAt === "string",
        )
      : [],
  };
}

/** A record folded into another is read as the record it now belongs to. */
export async function readCurrentComponent(
  id: string,
  fetchLibrary: typeof fetch = fetch,
): Promise<SharedComponent> {
  const entry = await readSharedComponent(id, fetchLibrary, true);
  if (entry.status === "superseded" && entry.supersededBy)
    return readSharedComponent(entry.supersededBy, fetchLibrary);
  if (entry.status === "deleted")
    throw new ComponentLibraryError(
      "This component was removed from the library.",
      404,
    );
  return entry;
}

export type ComponentLifecycleAction =
  "delete" | "restore" | "make-public" | "make-private";
/** Identity-only management also works for malformed historical definitions. */
export async function changeComponentLifecycle(
  entry: { id: string; revision: number },
  action: ComponentLifecycleAction,
  fetchLibrary: typeof fetch = fetch,
) {
  const payload = await libraryJson(
    `/api/components/${encodeURIComponent(entry.id)}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: entry.revision, action }),
    },
    fetchLibrary,
  );
  return {
    entry: parseSharedComponentMetadata(payload.entry),
    outcome:
      payload.outcome === "unchanged"
        ? ("unchanged" as const)
        : ("changed" as const),
  };
}
export interface ComponentPublicationReceipt {
  entry: SharedComponent;
  outcome: "created" | "updated" | "unchanged";
}
export async function publishSharedComponent(
  id: string,
  revision: number,
  definition: ComponentDefinition,
  circuit?: SharedDefinitionPayload["circuit"],
  options: {
    idempotencyKey?: string;
    fetch?: typeof fetch;
    /** Omitted: a new record is public and an existing one keeps its status. */
    visibility?: ComponentVisibility;
  } = {},
): Promise<ComponentPublicationReceipt> {
  const payload = await libraryJson(
    `/api/components/${encodeURIComponent(id)}`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        revision,
        definition,
        ...(options.idempotencyKey
          ? { idempotencyKey: options.idempotencyKey }
          : {}),
        ...(options.visibility ? { visibility: options.visibility } : {}),
        ...(circuit ? { circuit } : {}),
      }),
    },
    options.fetch ?? fetch,
  );
  return {
    entry: parseSharedComponentEntry(payload.entry),
    outcome:
      payload.outcome === "unchanged"
        ? "unchanged"
        : payload.outcome === "updated" || revision > 0
          ? "updated"
          : "created",
  };
}
export async function manageSharedComponent(
  entry: SharedComponent,
  status: ComponentLibraryStatus,
): Promise<SharedComponent> {
  const payload = await libraryJson(
    `/api/components/${encodeURIComponent(entry.id)}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: entry.revision, status }),
    },
    fetch,
  );
  return parseSharedComponentEntry(payload.entry);
}
