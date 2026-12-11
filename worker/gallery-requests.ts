// What the Gallery's routes share: calls into its store, session and
// credential checks, request fields, and preview rendering.

import { publicationWireOperation } from "./gallery-publication-protocol";
import { formulaPreviewNeedsRefresh } from "./gallery-preview";
import { prepareDocumentFormulaArtifacts } from "@icm/derived";
import { parseProject } from "@icm/project-protocol";
import { renderDocumentSvg } from "@icm/render-svg";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  type SymbolResolver,
} from "@icm/symbols";
import { type CircuitProject } from "@icm/model";
import { sessionUserOf, type SessionUser } from "./auth";
import { bearerMatches } from "./bearer";
import { aiSeatOf, isAiSeatEntry, type GalleryEnv } from "./gallery-store";

/** An exact read serves only the asset revision named by v. */
export function exactRevisionRefusal(
  url: URL,
  revision: string | undefined,
): Response | null {
  const requested = url.searchParams.get("v");
  if (
    url.searchParams.get("exact") !== "1" ||
    (requested && requested === revision)
  )
    return null;
  return Response.json(
    { error: "revision-unavailable" },
    { status: 404, headers: { "cache-control": "no-store" } },
  );
}

function galleryStub(env: GalleryEnv) {
  return env.GALLERY.getByName("gallery");
}

export async function callGallery<T>(
  env: GalleryEnv,
  operation: string,
  body: Record<string, unknown>,
): Promise<{ status: number; payload: T }> {
  const store =
    operation.startsWith("cloud-project-") && env.PROJECTS
      ? env.PROJECTS.getByName(env.PROJECTS_STORE_NAME ?? "projects")
      : galleryStub(env);
  const wireOperation = publicationWireOperation(operation);
  const response = await store.fetch(`https://gallery/${wireOperation}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json();
  if (
    operation !== wireOperation &&
    response.status === 404 &&
    payload?.error === "Unknown operation"
  )
    return { status: 503, payload: { error: "gallery-upgrading" } as T };
  return { status: response.status, payload: payload as T };
}

export async function isAdmin(
  request: Request,
  env: GalleryEnv,
  readSession: () => Promise<SessionUser | null> = () =>
    sessionUserOf(request, env),
): Promise<boolean> {
  const user = await readSession();
  return user?.isAdmin === true;
}

/**
 * The dedicated read-only Gallery credential. It authorizes only the bounded
 * Gallery reads that name it (the automated backup and the netlist pages):
 * never admin writes, unbounded dumps, or private Cloud Projects. Do not add
 * it to isAdmin.
 */
export function hasGalleryReadToken(
  request: Request,
  env: GalleryEnv,
): boolean {
  return bearerMatches(request, env.GALLERY_BACKUP_TOKEN);
}

/**
 * The dedicated read-only store credential: the same paginated backup pages,
 * with private Cloud Projects, and nothing else — no wall, no writes. Do not
 * add it to isAdmin.
 */
export function hasStoreBackupToken(
  request: Request,
  env: GalleryEnv,
): boolean {
  return bearerMatches(request, env.STORE_BACKUP_TOKEN);
}

/** `…/maintenance/automated-backup`, the only path the store credential opens. */
export function isAutomatedBackup(segments: readonly string[]): boolean {
  return (
    segments.length === 2 &&
    segments[0] === "maintenance" &&
    segments[1] === "automated-backup"
  );
}

/** Curation authority: an admin or an appointed moderator. */
export async function canReview(
  request: Request,
  env: GalleryEnv,
  readSession: () => Promise<SessionUser | null> = () =>
    sessionUserOf(request, env),
): Promise<boolean> {
  const user = await readSession();
  return user?.isAdmin === true || user?.role === "moderator";
}

/**
 * Whether a session reads a hidden (rejected or withdrawn) entry as its owner
 * does: it owns the entry, or both are AI accounts' (#1540; all are the
 * Owner's). Reading only: managing the entry stays its owner's.
 */
export function readsAsOwner(
  user: SessionUser | null,
  entry: {
    ownerUserId?: string | null | undefined;
    author?: string | null | undefined;
  },
): boolean {
  if (!user) return false;
  if (entry.ownerUserId != null && entry.ownerUserId === user.id) return true;
  return (
    aiSeatOf(user) !== undefined &&
    isAiSeatEntry(entry.ownerUserId, entry.author)
  );
}

export function readsPublishedSimulation(
  status: string | undefined,
  entry: { publicSimulation?: boolean } | undefined,
): boolean {
  return status === "public" && entry?.publicSimulation === true;
}

/** Existing privileged TB access, also used for writes and retained versions. */
export function readsTestbench(
  user: SessionUser | null,
  entry: {
    ownerUserId?: string | null | undefined;
    author?: string | null | undefined;
  },
): boolean {
  return user?.isOwner === true || readsAsOwner(user, entry);
}

/**
 * Who may manage one entry's lifecycle surfaces (withdrawal, version
 * history): a reviewer, or the signed-in owner of that entry. `reads` also
 * covers who reads its history as the owner does (readsAsOwner), and
 * `testbench` who reads its testbench (readsTestbench).
 */
export async function entryManager(
  request: Request,
  env: GalleryEnv,
  id: string,
  readSession: () => Promise<SessionUser | null> = () =>
    sessionUserOf(request, env),
): Promise<{
  found: boolean;
  reviewer: boolean;
  owner: boolean;
  reads: boolean;
  testbench: boolean;
  status: string | null;
  rejectReason: string | null;
  withdrawnByCurator: boolean;
}> {
  const existing = await callGallery<{
    entry?: { author?: string };
    ownerUserId?: string | null;
    status?: string;
    rejectReason?: string | null;
    withdrawnByCurator?: boolean;
  }>(env, "any-entry", { id });
  if (existing.status !== 200) {
    return {
      found: false,
      reviewer: false,
      owner: false,
      reads: false,
      testbench: false,
      status: null,
      rejectReason: null,
      withdrawnByCurator: false,
    };
  }
  const user = await readSession();
  const reviewer = user?.isAdmin === true || user?.role === "moderator";
  const owner =
    user !== null &&
    existing.payload.ownerUserId != null &&
    existing.payload.ownerUserId === user.id;
  const held = {
    ownerUserId: existing.payload.ownerUserId,
    author: existing.payload.entry?.author,
  };
  return {
    found: true,
    reviewer,
    owner,
    reads: readsAsOwner(user, held),
    testbench: readsTestbench(user, held),
    status: existing.payload.status ?? null,
    rejectReason: existing.payload.rejectReason ?? null,
    withdrawnByCurator: existing.payload.withdrawnByCurator === true,
  };
}

export function fieldText(value: unknown, maxLength: number): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length <= maxLength ? trimmed : null;
}

export async function renderPreview(
  project: CircuitProject,
  resolver: SymbolResolver,
): Promise<string> {
  const topDocument = project.documents.find(
    (document) => document.id === project.topDocumentId,
  )!;
  const prepared = await prepareDocumentFormulaArtifacts(topDocument);
  try {
    return renderDocumentSvg(topDocument, resolver);
  } finally {
    prepared.release();
  }
}

export async function recoverFormulaPreview(
  svg: string,
  projectText?: string,
): Promise<string> {
  if (!projectText || !formulaPreviewNeedsRefresh(svg)) return svg;
  const project = parseProject(projectText);
  return renderPreview(
    project,
    createProjectSymbolResolver(project, builtInSymbols),
  );
}
