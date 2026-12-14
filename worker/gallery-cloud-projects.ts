// Private Cloud Projects over HTTP: save, open, list, favorite, delete,
// save history and shelf thumbnails.

import { formulaPreviewNeedsRefresh } from "./gallery-preview";
import {
  CURRENT_PROJECT_FILE_VERSION,
  ProjectWriterNotActiveError,
  parseProject,
  serializeCompactProject,
} from "@icm/project-protocol";
import { builtInSymbols, createProjectSymbolResolver } from "@icm/symbols";
import { ProjectWriteNameSchema, type CircuitProject } from "@icm/model";
import { sessionUserOf } from "./auth";
import { sameOrigin } from "./same-origin";
import { reserveRegionalProject } from "./project-quota";
import { projectCreateIntent } from "./project-create-receipt";
import createFormat from "./project-create-operation-format.json";
import { beginProjectCreate } from "./project-create-executor";
import { catchUpProjectQuota } from "./project-sync";
import { includesProjectOwner } from "./project-region-scope";
import {
  GALLERY_MAX_PROJECT_BYTES,
  shortId,
  type GalleryEnv,
} from "./gallery-store";
import {
  callGallery,
  recoverFormulaPreview,
  renderPreview,
} from "./gallery-requests";

interface CloudProjectSaveBody {
  name?: unknown;
  projectText?: unknown;
  galleryEntryId?: unknown;
  resolveHeads?: unknown;
}

/** Private, stable Cloud Projects. Save updates a bound Project in place. */
async function handleCloudProjects(
  request: Request,
  env: GalleryEnv,
  projectId: string | null,
  archived?: { name: string; projectText: string },
): Promise<Response> {
  if (request.method !== "GET" && !sameOrigin(request)) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  const user = await sessionUserOf(request, env);
  if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });

  if (request.method === "GET") {
    const { status, payload } = projectId
      ? await callGallery(env, "cloud-project-open", {
          userId: user.id,
          id: projectId,
        })
      : await callGallery(env, "cloud-project-list", { userId: user.id });
    return Response.json(payload, {
      status,
      headers: { "cache-control": "no-store" },
    });
  }

  if (request.method === "DELETE" && projectId) {
    const { status, payload } = await callGallery(env, "cloud-project-delete", {
      userId: user.id,
      id: projectId,
    });
    return Response.json(payload, { status });
  }

  if (request.method === "PATCH" && projectId) {
    const fields = (await request.json().catch(() => null)) as {
      favorite?: unknown;
    } | null;
    if (!fields || typeof fields.favorite !== "boolean")
      return Response.json({ error: "invalid-fields" }, { status: 400 });
    const { status, payload } = await callGallery(
      env,
      "cloud-project-favorite",
      {
        userId: user.id,
        id: projectId,
        favorite: fields.favorite,
      },
    );
    return Response.json(payload, { status });
  }

  const body: CloudProjectSaveBody | null =
    archived ??
    ((await request.json().catch(() => null)) as CloudProjectSaveBody | null);
  const name = ProjectWriteNameSchema.safeParse(body?.name).data;
  if (!body || !name || typeof body.projectText !== "string") {
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  }
  if (
    body.galleryEntryId !== undefined &&
    (typeof body.galleryEntryId !== "string" || !body.galleryEntryId)
  ) {
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  }
  if (
    !archived &&
    new TextEncoder().encode(body.projectText).length >
      GALLERY_MAX_PROJECT_BYTES
  ) {
    return Response.json({ error: "too-large" }, { status: 413 });
  }
  let project: CircuitProject;
  let projectText: string;
  try {
    project = parseProject(body.projectText);
    const projectName = ProjectWriteNameSchema.safeParse(project.name);
    if (!projectName.success)
      return Response.json({ error: "invalid-fields" }, { status: 400 });
    project.name = projectName.data;
    projectText = serializeCompactProject(project);
  } catch (error) {
    if (error instanceof ProjectWriterNotActiveError)
      return Response.json(
        { error: "project-format-not-active" },
        { status: 409 },
      );
    return Response.json({ error: "invalid-project" }, { status: 400 });
  }
  if (new TextEncoder().encode(projectText).length > GALLERY_MAX_PROJECT_BYTES)
    return Response.json({ error: "too-large" }, { status: 413 });
  const operation =
    request.method === "POST" ? "cloud-project-create" : "cloud-project-update";
  const expectedRevisionMatch = request.headers
    .get("if-match")
    ?.match(/^revision-(\d+)$/u);
  const saveToken = env.PROJECTS ? request.headers.get("if-match") : null;
  const allowLegacyRevision =
    env.PROJECT_REGION === "overseas" &&
    env.PROJECT_SYNC_EXPANSION?.trim() === "all";
  if (
    request.method === "PUT" &&
    !(env.PROJECTS
      ? saveToken?.startsWith("head-") ||
        (allowLegacyRevision && expectedRevisionMatch)
      : expectedRevisionMatch)
  ) {
    return Response.json(
      { error: "expected-revision-required" },
      { status: 428 },
    );
  }
  const createKey =
    env.PROJECTS && request.method === "POST"
      ? request.headers.get("idempotency-key")
      : null;
  if (createKey && !/^[a-zA-Z0-9_-]{1,160}$/.test(createKey))
    return Response.json({ error: "invalid-idempotency-key" }, { status: 400 });
  if (env.regionalProjectCreateTicket && !createKey)
    return Response.json(
      { error: "idempotency-key-required" },
      { status: 400 },
    );
  const fields = {
    userId: user.id,
    id:
      projectId ??
      createKey ??
      (env.PROJECTS ? crypto.randomUUID() : shortId()),
    name,
    schemaVersion: CURRENT_PROJECT_FILE_VERSION,
    projectText,
    ...(saveToken ? { saveToken } : {}),
    ...(env.PROJECTS && body.resolveHeads !== undefined
      ? { resolveHeads: body.resolveHeads }
      : {}),
    ...(expectedRevisionMatch
      ? { expectedRevision: Number(expectedRevisionMatch[1]) }
      : {}),
  };
  if (env.regionalProjectCreateTicket && createFormat.write === 1)
    return beginProjectCreate(
      env,
      {
        ...fields,
        updatedAt: new Date().toISOString(),
        ...(body.galleryEntryId === undefined
          ? {}
          : {
              galleryEntryId: body.galleryEntryId,
              mayEditGallery:
                user.isAdmin === true || user.role === "moderator",
            }),
      },
      env.regionalProjectCreateTicket,
      () => catchUpProjectQuota(env),
    );
  const receipt = env.regionalProjectCreateTicket
    ? {
        ticket: env.regionalProjectCreateTicket,
        userId: user.id,
        id: fields.id,
        intent: projectCreateIntent({
          ...fields,
          galleryEntryId: body.galleryEntryId,
        }),
      }
    : null;
  if (receipt) {
    const claimed = await callGallery(
      env,
      "cloud-project-claim-create",
      receipt,
    );
    if (claimed.status !== 200)
      return Response.json(claimed.payload, { status: claimed.status });
  }
  if (request.method === "PUT") {
    // The DO decides idempotency and conflicts before expensive preview work.
    // Changed writes still repeat the revision check at the atomic commit.
    const checked = await callGallery(
      env,
      "cloud-project-check-update",
      fields,
    );
    if (checked.status !== 202)
      return Response.json(checked.payload, { status: checked.status });
  }
  // The shelf shows the circuit, not its name, so the thumbnail is rendered
  // once here on save rather than on every read. A drawing the renderer
  // cannot handle still saves; the shelf draws a placeholder tile instead.
  let previewSvg = "";
  try {
    previewSvg = await renderPreview(
      project,
      createProjectSymbolResolver(project, builtInSymbols),
    );
  } catch {
    previewSvg = "";
  }
  const reserved =
    env.PROJECTS && request.method === "POST"
      ? await reserveRegionalProject(env, fields.id, user.id)
      : null;
  if (reserved instanceof Response) return reserved;
  if (reserved && "refusedBeforeReservation" in reserved) {
    if (receipt) await callGallery(env, "cloud-project-refuse-create", receipt);
    return reserved.refusedBeforeReservation;
  }
  const { status, payload } = await callGallery(env, operation, {
    ...fields,
    ...(receipt ? { ticket: receipt.ticket } : {}),
    ...(reserved ?? {}),
    mayEditGallery: user.isAdmin === true || user.role === "moderator",
    ...(body.galleryEntryId === undefined
      ? {}
      : {
          galleryEntryId: body.galleryEntryId,
        }),
    updatedAt: new Date().toISOString(),
    previewSvg,
  });
  return Response.json(payload, { status });
}

/** Private save history uses the same account boundary and revision gate as Save. */
async function handleCloudProjectHistory(
  request: Request,
  env: GalleryEnv,
  projectId: string,
  versionId?: string,
  action?: string,
): Promise<Response> {
  if (request.method !== "GET" && !sameOrigin(request))
    return Response.json({ error: "forbidden" }, { status: 403 });
  const user = await sessionUserOf(request, env);
  if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
  const headers = { "cache-control": "private, no-store" };
  const result = await callGallery(env, "cloud-project-versions", {
    userId: user.id,
    id: projectId,
    ...(versionId ? { versionId } : {}),
  });
  if (result.status !== 200 || !versionId)
    return Response.json(result.payload, { status: result.status, headers });
  const payload = result.payload as {
    version: { project_text: string; preview_svg: string; name: string };
  };
  if (request.method === "GET" && action === "preview.svg")
    return new Response(
      await recoverFormulaPreview(
        payload.version.preview_svg,
        payload.version.project_text,
      ),
      {
        headers: { ...headers, "content-type": "image/svg+xml" },
      },
    );
  if (request.method === "GET" && action === "project")
    return Response.json(
      { projectText: payload.version.project_text },
      { headers },
    );
  if (request.method === "POST" && action === "restore") {
    // Route through Save, including parsing, rendering, compare-and-swap and
    // snapshotting the displaced draft. Apply the compact byte limit to the
    // archive read from storage, which may still use the older readable layout.
    return handleCloudProjects(
      new Request(request.url, {
        method: "PUT",
        headers: request.headers,
      }),
      env,
      projectId,
      { name: payload.version.name, projectText: payload.version.project_text },
    );
  }
  return Response.json({ error: "not-found" }, { status: 404, headers });
}

/**
 * One shelf thumbnail. Private by construction: the Durable Object scopes the
 * read to the signed-in account, and the response is marked private so no
 * shared cache ever holds another member's drawing.
 */
async function handleCloudProjectPreview(
  request: Request,
  env: GalleryEnv,
  projectId: string,
): Promise<Response> {
  const user = await sessionUserOf(request, env);
  if (!user) {
    return Response.json(
      { error: "unauthorized" },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  }
  const { status, payload } = await callGallery<{
    previewSvg?: string;
    revision?: number;
  }>(env, "cloud-project-preview", { userId: user.id, id: projectId });
  if (status !== 200) {
    return Response.json(
      { error: "not-found" },
      { status: 404, headers: { "cache-control": "no-store" } },
    );
  }
  const needsBackfill = !payload.previewSvg;
  if (needsBackfill || formulaPreviewNeedsRefresh(payload.previewSvg!)) {
    // Backfill empty legacy thumbnails. Existing formula previews are repaired
    // only in the response; saved Projects, previews and history stay intact.
    const opened = await callGallery<{
      project?: { projectText?: string; revision?: number };
    }>(env, "cloud-project-open", { userId: user.id, id: projectId });
    const projectText = opened.payload.project?.projectText;
    if (opened.status === 200 && typeof projectText === "string") {
      try {
        const project = parseProject(projectText);
        const rendered = await renderPreview(
          project,
          createProjectSymbolResolver(project, builtInSymbols),
        );
        if (rendered) {
          payload.previewSvg = rendered;
          const openedRevision = opened.payload.project?.revision;
          if (typeof openedRevision === "number") {
            payload.revision = openedRevision;
          }
          if (needsBackfill && !env.PROJECTS) {
            await callGallery(env, "cloud-project-preview-store", {
              userId: user.id,
              id: projectId,
              revision: opened.payload.project?.revision,
              previewSvg: rendered,
            });
          }
        }
      } catch {
        // The renderer cannot draw this Project; the shelf shows its
        // placeholder tile instead.
      }
    }
  }
  if (!payload.previewSvg) {
    return Response.json(
      { error: "not-found" },
      { status: 404, headers: { "cache-control": "no-store" } },
    );
  }
  // A matching revision names immutable bytes, so a shelf that has not been
  // saved since costs nothing to redraw.
  const requestedRevision = new URL(request.url).searchParams.get("v");
  const immutable =
    !env.PROJECTS &&
    typeof payload.revision === "number" &&
    requestedRevision === String(payload.revision);
  return new Response(payload.previewSvg, {
    headers: {
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": immutable
        ? "private, max-age=31536000, immutable"
        : env.PROJECTS
          ? "private, no-store"
          : "private, no-cache",
    },
  });
}

/** `/api/projects*`: an account's private Cloud Projects. */
export async function routeCloudProjects(
  request: Request,
  env: GalleryEnv,
  url: URL,
): Promise<Response | null> {
  if (
    env.PROJECTS &&
    (env.PROJECT_REGION_USERS !== undefined ||
      env.PROJECT_SYNC_EXPANSION !== undefined) &&
    (url.pathname === "/api/projects" ||
      url.pathname.startsWith("/api/projects/"))
  ) {
    const user = await sessionUserOf(request, env);
    try {
      if (
        user &&
        !includesProjectOwner(
          env.PROJECT_REGION_USERS,
          user.id,
          env.PROJECT_SYNC_EXPANSION,
        )
      ) {
        if (env.PROJECT_REGION !== "overseas")
          return Response.json(
            { error: "owner-not-admitted" },
            { status: 403 },
          );
        env = { ...env };
        delete env.PROJECTS;
      }
    } catch {
      return Response.json({ error: "region-not-configured" }, { status: 503 });
    }
  }
  if (url.pathname === "/api/projects/shelf/layout") {
    const read = request.method === "GET";
    if (!read && (request.method !== "POST" || !sameOrigin(request)))
      return Response.json({ error: "forbidden" }, { status: 403 });
    const user = await sessionUserOf(request, env);
    if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
    const { status, payload } = await callGallery(env, "cloud-project-shelf", {
      userId: user.id,
      read,
      action: read ? null : await request.json().catch(() => null),
    });
    return Response.json(payload, {
      status,
      headers: { "cache-control": "no-store" },
    });
  }
  if (url.pathname === "/api/projects") {
    if (request.method === "GET" || request.method === "POST") {
      return handleCloudProjects(request, env, null);
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  if (url.pathname.startsWith("/api/projects/")) {
    const projectId = url.pathname.slice("/api/projects/".length);
    const historyMatch =
      /^([^/]+)\/versions(?:\/([^/]+)\/(project|preview\.svg|restore))?$/u.exec(
        projectId,
      );
    if (
      historyMatch &&
      (request.method === "GET" ||
        (request.method === "POST" && historyMatch[3] === "restore"))
    )
      return handleCloudProjectHistory(
        request,
        env,
        historyMatch[1]!,
        historyMatch[2] ? decodeURIComponent(historyMatch[2]) : undefined,
        historyMatch[3],
      );
    const previewMatch = /^([^/]+)\/preview\.svg$/u.exec(projectId);
    if (previewMatch && request.method === "GET") {
      return handleCloudProjectPreview(request, env, previewMatch[1]!);
    }
    if (
      (request.method === "GET" ||
        request.method === "PUT" ||
        request.method === "PATCH" ||
        request.method === "DELETE") &&
      projectId.length > 0
    ) {
      return handleCloudProjects(request, env, projectId);
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  return null;
}
