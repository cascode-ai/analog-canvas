import { validGalleryFields } from "../apps/editor/src/gallery-search";
import { contributorImage } from "./contributor-image";
import { galleryRights } from "./usage-policy";
import {
  GALLERY_READER_HEADER,
  galleryReaderScope,
} from "../apps/editor/src/gallery-reader-scope";
import {
  publicSummaryResponse,
  type EncodePublishedBody,
} from "./public-summary-response";
// Public Gallery HTTP entry: `routeGalleryRequest` authenticates and maps API
// requests. It serves the wall, entries, previews, likes and moderation here
// and hands the rest to the route modules: gallery-publishing,
// gallery-cloud-projects, gallery-maintenance, gallery-datasets and
// gallery-documents, with shared helpers in gallery-requests. Durable storage
// is `GalleryDO` (gallery-do.ts); its operations live in gallery-store*.ts.

import type { RejectionAuthor } from "./gallery-rejection-notice";
import { formulaPreviewNeedsRefresh } from "./gallery-preview";
import { readCurationRequest } from "./gallery-curation";
import {
  presentationBody,
  readGalleryPresentation,
} from "./gallery-presentation";
import { createDesignNetlistExport } from "@icm/netlist";
import {
  treeResponse,
  bylinesResponse,
  contributorProfiles,
  directoryResponse,
  portfolioResponse,
} from "./gallery-portfolio";
import { publicMeasurement } from "./gallery-measurement";
import { parseProject } from "@icm/project-protocol";
import { type CircuitProject } from "@icm/model";
import {
  hasBearer,
  ownerTokenUserOf,
  sessionUserOf,
  type SessionUser,
} from "./auth";
import {
  GALLERY_SOURCES,
  gallerySourceByKey,
  gallerySourceOfEntryId,
} from "./gallery-sources";
import { routeComparisons } from "./gallery-comparisons";
import { routeReviews } from "./gallery-reviews";
import { routeReference } from "./gallery-references";
import { galleryDownload } from "./gallery-download";
import { spiceNetlistOf } from "./gallery-netlist";
import {
  managedGalleryPresentation,
  ownerData,
  wallList,
  wallStoresOf,
  wallTagCounts,
} from "./gallery-wall-merge";
import { sameOrigin } from "./same-origin";
import { llmsUsagePolicy, robotsTxt } from "./usage-policy";
import {
  GALLERY_MAX_REJECT_REASON_LENGTH,
  aiSeatOf,
  type GalleryEntrySummary,
  type GalleryEnv,
} from "./gallery-store";
import {
  PUBLIC_GALLERY_DOCUMENTS_ENABLED,
  escapeHtml,
  publicGalleryCatalog,
  publicGalleryEntry,
} from "./gallery-documents";
import {
  callGallery,
  canReview,
  entryManager,
  exactRevisionRefusal,
  fieldText,
  isAdmin,
  readsAsOwner,
  readsTestbench,
  readsPublishedSimulation,
  recoverFormulaPreview,
} from "./gallery-requests";
import { withTestbench, withoutTestbench } from "./gallery-testbench";
import {
  gallerySourceCounts,
  handleSourceImport,
  withGalleryStore,
} from "./gallery-datasets";
import {
  handleDatasetEntryEdit,
  handleEntryDetails,
  handleEntryUpdate,
  handleSubmission,
  routeGalleryPublishing,
} from "./gallery-publishing";
import { routeCloudProjects } from "./gallery-cloud-projects";
import { routeProjectSync } from "./project-sync";
import {
  recountTransistors,
  routeGalleryMaintenance,
} from "./gallery-maintenance";
import { routeSimulationChecks } from "./gallery-simulation-checks";
import {
  simulationCheckPasses,
  type SimulationCheck,
} from "./gallery-store-simulation-checks";

export * from "./gallery-do";

export interface GalleryPreviewCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface GalleryRouteRuntime {
  /** Injectable in tests; production falls back to Cloudflare's default cache. */
  previewCache?: GalleryPreviewCache | null;
  /**
   * Embeds a preview's text faces (#2427): the Worker entry passes the faces
   * it carries; without one a preview is served as stored, and one that
   * cannot embed is served as stored and not cached.
   */
  previewFonts?: ((svg: string) => Promise<string>) | null;
  encodePublishedBody?: EncodePublishedBody;
}

const PREVIEW_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; font-src data:";

/** The preview as served: its faces embedded when they can be. */
async function servedPreview(
  svg: string,
  runtime: GalleryRouteRuntime,
): Promise<{ svg: string; embedded: boolean }> {
  const embed = runtime.previewFonts;
  if (!embed) return { svg, embedded: true };
  try {
    return { svg: await embed(svg), embedded: true };
  } catch {
    // Fonts are presentation: the stored drawing still serves.
    return { svg, embedded: false };
  }
}

/** A public preview: immutable when its address names the current revision. */
function previewResponse(svg: string, immutable: boolean): Response {
  return new Response(svg, {
    headers: {
      "content-type": "image/svg+xml",
      "cache-control": immutable
        ? "public, max-age=31536000, immutable"
        : "no-store",
      "content-security-policy": PREVIEW_POLICY,
    },
  });
}

/**
 * The address a revision's preview is cached under: the wall's own
 * (galleryPreviewUrl), whose `render` names how the bytes were drawn.
 */
function previewCacheKey(url: URL, id: string, revision: string): Request {
  return new Request(
    `${url.origin}/api/gallery/${id}/preview.svg?v=${encodeURIComponent(revision)}&render=formula-label-v5`,
  );
}

function defaultPreviewCache(): GalleryPreviewCache | null {
  if (typeof caches === "undefined") return null;
  return (
    (caches as CacheStorage & { readonly default?: Cache }).default ?? null
  );
}

async function matchPreviewCache(
  cache: GalleryPreviewCache | null,
  request: Request,
): Promise<Response | undefined> {
  if (!cache) return undefined;
  try {
    return await cache.match(request);
  } catch {
    // A cache outage must degrade to the canonical GalleryDO path.
    return undefined;
  }
}

async function storePreviewCache(
  cache: GalleryPreviewCache | null,
  request: Request,
  response: Response,
): Promise<void> {
  if (!cache) return;
  try {
    await cache.put(request, response);
  } catch {
    // The response is still valid when an edge refuses or evicts the entry.
  }
}

/**
 * Email a rejected entry's author the reason, through the AuthDO, which
 * knows the account's address now; false when no email went.
 */
async function emailRejection(
  env: GalleryEnv,
  author: RejectionAuthor,
  reason: string,
): Promise<boolean> {
  if (!env.AUTH) return false;
  try {
    const response = await env.AUTH.getByName("auth").fetch(
      "https://auth/internal/gallery-rejection",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...author, reason }),
      },
    );
    return (
      response.ok &&
      ((await response.json()) as { sent?: unknown }).sent === true
    );
  } catch {
    return false;
  }
}

/** A reader's copy of a cacheable response: a browser may keep it, a shared cache may not. */
function readerCopy(
  response: Response,
  svg: string,
  request: Request,
  runtime: GalleryRouteRuntime,
): Response {
  const headers = new Headers(response.headers);
  const policy = headers.get("cache-control");
  if (policy?.startsWith("public"))
    headers.set("cache-control", policy.replace(/^public/u, "private"));
  const init = { status: response.status, headers };
  return (
    runtime.encodePublishedBody?.(request, svg, init) ??
    new Response(response.body, init)
  );
}

/**
 * All `/api/gallery*` routing. Returns null for unrelated paths so the
 * worker entry keeps its ordinary dispatch.
 */

/** The part-count sizes a wall request names (`parts=0-5,6-10`). */
function requestedParts(url: URL): string[] {
  return (url.searchParams.get("parts") ?? "")
    .split(",")
    .map((key) => key.trim())
    .filter((key) => key.length > 0)
    .slice(0, 16);
}

/**
 * The filters a wall request names, read once for the wall and the tag counts
 * beside it, so every filter the wall gains narrows those counts too.
 */
function wallFilters(url: URL) {
  const fields = url.searchParams.has("fields")
    ? url.searchParams.getAll("fields").flatMap((value) => value.split(","))
    : undefined;
  if (fields && !validGalleryFields(fields))
    return Response.json({ error: "invalid-fields" }, { status: 400 });
  const rawTier = url.searchParams.get("tier");
  const tier =
    url.searchParams.get("verified") === "1"
      ? "verified"
      : rawTier === "verified" ||
          rawTier === "netlist" ||
          rawTier === "all" ||
          rawTier === "auto"
        ? rawTier
        : null;
  return {
    author: url.searchParams.get("author"),
    ownerUserId: url.searchParams.get("owner"),
    attention: url.searchParams.get("attention") === "1",
    attentionKind: url.searchParams.get("reason"),
    tier,
    // Two marks the reader can narrow by. "Liked" is answered against the
    // session, so signed out it selects nothing rather than everything.
    netlistable: url.searchParams.get("netlistable") === "1",
    withoutNetlist: url.searchParams.get("netlistable") === "0",
    // Circuits whose author has not given a reference image (#2129).
    withoutReference: url.searchParams.get("reference") === "0",
    // The visible Sim marks, filtered before counts and pagination.
    sim: url.searchParams.get("sim") === "1",
    // How a circuit was made: AI-generated (the AI mark), by hand (a
    // community circuit without it), or redrawn from a reference dataset.
    ai:
      url.searchParams.get("ai") === "1"
        ? "ai"
        : url.searchParams.get("ai") === "0"
          ? "human"
          : url.searchParams.get("ai") === "dataset"
            ? "dataset"
            : null,
    // Subcomponents of drawn blocks (#2658): only them (`1`) or hide them (`0`).
    subcomponents:
      url.searchParams.get("subcomponents") === "1"
        ? "only"
        : url.searchParams.get("subcomponents") === "0"
          ? "hide"
          : null,
    liked: url.searchParams.get("liked") === "1",
    // Sizes by part count; several mean any of them.
    parts: requestedParts(url),
    // Concept ids of the taxonomy (#2756), any of each kind, kinds together.
    functions: url.searchParams.get("functions") ?? "",
    implementations: url.searchParams.get("implementations") ?? "",
    attributes: url.searchParams.get("attributes") ?? "",
    fields,
    q: url.searchParams.get("q"),
  };
}

function rawGalleryHeaders(contentType: string, fileName: string): Headers {
  return new Headers({
    "access-control-allow-origin": "*",
    "cache-control": "public, max-age=60, stale-while-revalidate=300",
    "content-disposition": `inline; filename="${fileName}"`,
    "content-type": contentType,
    "x-content-type-options": "nosniff",
  });
}

async function directGalleryResource(
  request: Request,
  env: GalleryEnv,
  runtime: GalleryRouteRuntime,
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const url = new URL(request.url);
  const match =
    /^\/g\/([A-Za-z0-9-]{1,64})\/(project\.icproj\.json|netlist\.(sp|scs)|preview\.svg)\/?$/u.exec(
      url.pathname,
    );
  if (!match) return null;
  if (!PUBLIC_GALLERY_DOCUMENTS_ENABLED) {
    return new Response(null, {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  }
  const id = match[1]!;
  const resource = match[2]!;
  const stored = await publicGalleryEntry(env, id);
  if (!stored) return Response.json({ error: "not-found" }, { status: 404 });
  if (resource === "preview.svg") {
    const response = await routeGalleryRequest(
      new Request(
        `${url.origin}/api/gallery/${encodeURIComponent(id)}/preview.svg?v=${encodeURIComponent(stored.entry.previewRevision)}`,
        { method: request.method },
      ),
      env,
      runtime,
    );
    if (!response)
      return new Response("Preview unavailable\n", { status: 503 });
    const headers = new Headers(response.headers);
    headers.set("access-control-allow-origin", "*");
    headers.set("content-disposition", `inline; filename="${id}.svg"`);
    return new Response(request.method === "HEAD" ? null : response.body, {
      status: response.status,
      headers,
    });
  }
  if (resource === "project.icproj.json") {
    return new Response(request.method === "HEAD" ? null : stored.projectText, {
      headers: rawGalleryHeaders(
        "application/json; charset=utf-8",
        `${id}.icproj.json`,
      ),
    });
  }
  let project: CircuitProject;
  try {
    project = parseProject(stored.projectText);
  } catch (error) {
    return new Response(
      request.method === "HEAD"
        ? null
        : `Project Code cannot be read: ${error instanceof Error ? error.message : String(error)}\n`,
      {
        status: 422,
        headers: rawGalleryHeaders(
          "text/plain; charset=utf-8",
          `${id}.${match[3]}`,
        ),
      },
    );
  }
  const format = match[3] === "scs" ? "spectre" : "spice";
  const result = createDesignNetlistExport(project, { format });
  if (result.status === "blocked") {
    const diagnostics = result.diagnostics
      .map(
        (diagnostic) =>
          `[${diagnostic.severity}] ${diagnostic.code}: ${diagnostic.message}`,
      )
      .join("\n");
    return new Response(
      request.method === "HEAD"
        ? null
        : `Netlist generation is blocked.\n${diagnostics}\n`,
      {
        status: 422,
        headers: rawGalleryHeaders(
          "text/plain; charset=utf-8",
          `${id}.${match[3]}`,
        ),
      },
    );
  }
  return new Response(request.method === "HEAD" ? null : result.file.text, {
    headers: rawGalleryHeaders(
      "text/plain; charset=utf-8",
      `${id}.${match[3]}`,
    ),
  });
}

/**
 * Who asks to curate or present an entry: a same-origin session, or the
 * Owner's token (another account's token: 403 `owner-only`). Each route then
 * checks what that person may change.
 */
async function curatorOf(
  request: Request,
  env: GalleryEnv,
  readSession: () => Promise<SessionUser | null>,
): Promise<SessionUser | Response> {
  const viaToken = hasBearer(request);
  if (!viaToken && !sameOrigin(request))
    return Response.json({ error: "forbidden" }, { status: 403 });
  const user = viaToken
    ? await ownerTokenUserOf(request, env)
    : await readSession();
  if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
  if (viaToken && !user.isOwner)
    return Response.json({ error: "owner-only" }, { status: 403 });
  return user;
}

export async function routeGalleryRequest(
  request: Request,
  env: GalleryEnv,
  runtime: GalleryRouteRuntime = {},
): Promise<Response | null> {
  if (env.PROJECT_REGION === "overseas" && !env.PROJECTS)
    env = { ...env, PROJECTS: env.GALLERY, PROJECTS_STORE_NAME: "gallery" };
  const sync = await routeProjectSync(request, env);
  if (sync) return sync;
  const url = new URL(request.url);
  const directResource = await directGalleryResource(request, env, runtime);
  if (directResource) return directResource;
  if (request.method === "GET" || request.method === "HEAD") {
    if (url.pathname === "/contributors")
      return Response.redirect(new URL("/?contributors=people", url), 302);
    if (url.pathname === "/contributors.svg")
      return contributorImage(env, request.method);
  }
  if (request.method === "GET" && url.pathname === "/robots.txt") {
    return new Response(robotsTxt(), {
      headers: {
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8",
      },
    });
  }
  // llms.txt always states the usage policy; it lists the public resources
  // only while public Gallery documents are on.
  if (
    request.method === "GET" &&
    url.pathname === "/llms.txt" &&
    !PUBLIC_GALLERY_DOCUMENTS_ENABLED
  ) {
    return new Response(`# Analog Canvas\n\n${llmsUsagePolicy()}`, {
      headers: {
        "cache-control": "public, max-age=300",
        "content-type": "text/plain; charset=utf-8",
      },
    });
  }
  if (
    request.method === "GET" &&
    (url.pathname === "/sitemap.xml" || url.pathname === "/llms.txt")
  ) {
    if (!PUBLIC_GALLERY_DOCUMENTS_ENABLED) {
      return new Response(null, {
        status: 404,
        headers: { "cache-control": "no-store" },
      });
    }
    const catalog = await publicGalleryCatalog(env);
    if (!catalog) return new Response("Gallery unavailable\n", { status: 503 });
    if (url.pathname === "/sitemap.xml") {
      const locations = [
        url.origin,
        ...catalog.entries.map(
          (entry) => `${url.origin}/g/${encodeURIComponent(entry.id)}`,
        ),
      ];
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locations.map((location) => `<url><loc>${escapeHtml(location)}</loc></url>`).join("")}</urlset>\n`,
        {
          headers: {
            "cache-control": "public, max-age=300",
            "content-type": "application/xml; charset=utf-8",
          },
        },
      );
    }
    return new Response(
      `# Analog Canvas\n\nPublic analog-circuit Gallery. No account or private Canvas connection is required to read public pages and resources.\n\n- Gallery: ${url.origin}/\n- Public circuits: ${catalog.total}\n- Netlistable circuits: ${catalog.netlistable}\n- Search: ${url.origin}/?q=ota\n- Filter by tag: ${url.origin}/?tags=bandgap\n- Circuit page: ${url.origin}/g/{id}\n- Project Code: ${url.origin}/g/{id}/project.icproj.json\n- SPICE: ${url.origin}/g/{id}/netlist.sp\n- Spectre: ${url.origin}/g/{id}/netlist.scs\n- Complete URL index: ${url.origin}/sitemap.xml\n\nPrivate Projects and all edits require an explicitly authorized Editor connection.\n\n${llmsUsagePolicy()}`,
      {
        headers: {
          "cache-control": "public, max-age=300",
          "content-type": "text/plain; charset=utf-8",
        },
      },
    );
  }
  const cloudProjects = await routeCloudProjects(request, env, url);
  if (cloudProjects) return cloudProjects;
  if (!url.pathname.startsWith("/api/gallery")) return null;
  const segments = url.pathname.split("/").filter(Boolean).slice(2);
  // Only a fresh read from this HTTP request is reusable for personal data.
  // The preview gate's one-minute cache must not supply list permissions.
  let session: Promise<SessionUser | null> | undefined;
  const readSession = () => (session ??= sessionUserOf(request, env));
  if (
    segments.length === 1 &&
    segments[0] === "presentation" &&
    request.method === "GET"
  ) {
    const user = await readSession();
    if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (!user.isAdmin)
      return Response.json({ error: "forbidden" }, { status: 403 });
    return managedGalleryPresentation(env);
  }
  if (
    segments.length === 1 &&
    segments[0] === "bookmarks" &&
    request.method === "GET"
  ) {
    const user = await readSession();
    if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
    const { status, payload } = await callGallery(env, "bookmarks", {
      userId: user.id,
    });
    return Response.json(payload, {
      status,
      headers: { "cache-control": "no-store" },
    });
  }
  // Public Gallery reads work signed in or out.

  // Reviews reach any store, a dataset's too, before its read-only rule.
  const reviews = await routeReviews(request, env, segments, readSession);
  if (reviews) return reviews;
  const reference = await routeReference(request, env, segments, readSession);
  if (reference) return reference;
  // A bookmark is a reader's own note, kept in the circuit's store: a
  // dataset's entries take it too.
  if (
    segments.length === 2 &&
    segments[1] === "bookmark" &&
    request.method === "POST"
  ) {
    if (!sameOrigin(request)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    const user = await sessionUserOf(request, env);
    if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
    const kept = gallerySourceOfEntryId(segments[0]!);
    const bookmark = (await request.json().catch(() => null)) as {
      saved?: unknown;
      expectedVersion?: unknown;
      accountId?: unknown;
    } | null;
    if (bookmark?.accountId !== undefined && bookmark.accountId !== user.id)
      return Response.json({ error: "account-changed" }, { status: 409 });
    const { status, payload } = await callGallery(
      kept ? withGalleryStore(env, kept) : env,
      "toggle-bookmark",
      {
        id: segments[0],
        userId: user.id,
        at: new Date().toISOString(),
        ...(bookmark?.saved === undefined ? {} : { saved: bookmark.saved }),
        ...(bookmark?.expectedVersion === undefined
          ? {}
          : { expectedVersion: bookmark.expectedVersion }),
        ...(request.headers.get("idempotency-key")
          ? { commandId: request.headers.get("idempotency-key") }
          : {}),
      },
    );
    return Response.json(payload, { status });
  }
  // A like is a reader's mark, not a change of the circuit: a dataset's
  // entries take it too, in their own store. The Owner's accounts give a
  // heart more each time, and `?take=1` takes one back (toggleLike).
  if (
    segments.length === 2 &&
    segments[1] === "like" &&
    request.method === "POST"
  ) {
    if (!sameOrigin(request)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    const user = await sessionUserOf(request, env);
    if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
    const likedSource = gallerySourceOfEntryId(segments[0]!);
    const { status, payload } = await callGallery(
      likedSource ? withGalleryStore(env, likedSource) : env,
      "toggle-like",
      {
        id: segments[0],
        userId: user.id,
        at: new Date().toISOString(),
        owner: user.isOwner === true,
        take: url.searchParams.get("take") === "1",
      },
    );
    return Response.json(payload, { status });
  }
  // A view (#3095): a browser showing a public circuit sends it once a day.
  // A token's request is a script's or an Agent's read, never a view.
  if (
    segments.length === 2 &&
    segments[1] === "view" &&
    request.method === "POST"
  ) {
    // A browser's POST always says where it comes from; one that says
    // nothing is a script's.
    const declared =
      request.headers.has("Origin") || request.headers.has("Sec-Fetch-Site");
    if (!declared || !sameOrigin(request))
      return Response.json({ error: "forbidden" }, { status: 403 });
    if (hasBearer(request)) return Response.json({ recorded: false });
    const viewed = gallerySourceOfEntryId(segments[0]!);
    const { status, payload } = await callGallery(
      viewed ? withGalleryStore(env, viewed) : env,
      "record-view",
      {
        entryId: segments[0],
        day: new Date().toISOString().slice(0, 10),
        viewerId: (await sessionUserOf(request, env))?.id ?? "",
      },
    );
    return Response.json(payload, {
      status,
      headers: { "cache-control": "no-store" },
    });
  }

  if (request.method === "GET") {
    try {
      if (segments.length === 2 && segments[0] === "portfolio")
        return await portfolioResponse(
          env,
          segments[1] ?? "",
          url.searchParams,
          (await readSession())?.id,
        );
      if (segments.length === 1 && segments[0] === "contributors")
        return await directoryResponse(env, url.searchParams);
      if (segments.length === 1 && segments[0] === "contributor-profiles")
        return await contributorProfiles(
          env,
          (url.searchParams.get("ids") ?? "").split(","),
        );
      if (segments.length === 1 && segments[0] === "bylines")
        return await bylinesResponse(
          env,
          (url.searchParams.get("ids") ?? "").split(","),
        );
      if (segments.length === 2 && segments[1] === "tree")
        return await treeResponse(env, segments[0] ?? "");
    } catch {
      return Response.json({ error: "credit-unavailable" }, { status: 503 });
    }
  }
  // Reference datasets (#1510). Each lives in a store of its own: a request
  // reaches it by the import route, its entry's id, or the wall's `source`.
  // Nothing writes there but the Owner's import.
  if (segments[0] === "sources") {
    if (segments.length === 1 && request.method === "GET")
      return Response.json(
        { sources: await gallerySourceCounts(env) },
        { headers: { "cache-control": "no-store" } },
      );
    const named = gallerySourceByKey(segments[1]);
    if (
      named &&
      segments.length === 3 &&
      segments[2] === "entries" &&
      request.method === "POST"
    )
      return handleSourceImport(request, env, named);
    // The circuits of this dataset the reader keeps.
    if (
      named &&
      segments.length === 3 &&
      segments[2] === "bookmarks" &&
      request.method === "GET"
    ) {
      const user = await sessionUserOf(request, env);
      if (!user)
        return Response.json({ error: "unauthorized" }, { status: 401 });
      const { status, payload } = await callGallery(
        withGalleryStore(env, named),
        "bookmarks",
        { userId: user.id },
      );
      return Response.json(payload, {
        status,
        headers: { "cache-control": "no-store" },
      });
    }
    if (named && segments[2] === "comparisons")
      return routeComparisons(request, env, named, segments.slice(3));
    return Response.json({ error: "not-found" }, { status: 404 });
  }
  const source =
    (segments[0] ? gallerySourceOfEntryId(segments[0]) : null) ??
    gallerySourceByKey(url.searchParams.get("source"));
  // The feed and tags read `source=<key>`; a key the Gallery does not have is
  // an error, never the whole Gallery (#2149).
  const askedSource = url.searchParams.get("source");
  if (
    request.method === "GET" &&
    (segments.length === 0 ||
      (segments.length === 1 && segments[0] === "tags")) &&
    askedSource &&
    askedSource !== "community" &&
    !gallerySourceByKey(askedSource)
  )
    return Response.json(
      {
        error: "unknown-source",
        message: `No dataset is named ${JSON.stringify(askedSource.slice(0, 64))}. Leave source out for the whole Gallery, use community, or a key from /api/gallery/sources.`,
        sources: ["community", ...GALLERY_SOURCES.map(({ key }) => key)],
      },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  // A dataset's drawing, fixed in the editor by an account that may.
  const editedSource = segments[0] ? gallerySourceOfEntryId(segments[0]) : null;
  if (editedSource && segments.length === 1 && request.method === "PUT")
    return handleDatasetEntryEdit(request, env, editedSource, segments[0]!);
  const isDatasetMetadata =
    Boolean(editedSource) &&
    segments.length === 2 &&
    (segments[1] === "curation" || segments[1] === "presentation") &&
    request.method === "PATCH";
  if (source) {
    if (
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      !isDatasetMetadata
    )
      return Response.json({ error: "dataset-read-only" }, { status: 403 });
    env = withGalleryStore(env, source);
  }
  // The community wall holds the datasets' circuits too (#1697), unless a
  // reader asks for the community's alone (`source=community`).
  const wallStores = wallStoresOf(
    env,
    source,
    url.searchParams.get("source") === "community",
  );

  if (segments.length === 0 && request.method === "GET") {
    // Signed in, the feed says which circuits this account has already
    // thumbed; signed out it simply carries the counts.
    const viewer = await readSession();
    const filters = wallFilters(url);
    if (filters instanceof Response) return filters;
    if (filters.attention && !viewer)
      return Response.json({ error: "unauthorized" }, { status: 401 });
    const listing = {
      ...filters,
      simOwner: viewer?.isOwner === true,
      simSeat: !!aiSeatOf(viewer),
      isAdmin: viewer?.isAdmin === true,
      viewerId: viewer?.id ?? "",
      limit: url.searchParams.get("limit"),
      cursor: url.searchParams.get("cursor"),
      // The wall's order (#1615); without one, newest first.
      order: url.searchParams.get("order"),
      // Only the pinned circuits these filters keep: the wall's head (#2758).
      pinned: url.searchParams.get("pinned") === "1",
      seed: url.searchParams.get("seed"),
      tags: (url.searchParams.get("tags") ?? "")
        .split(",")
        .filter((tag) => tag.length > 0),
    };
    const payload = (await wallList(wallStores, listing)) as {
      entries: GalleryEntrySummary[];
    };
    // During a deployment an older store can still return unscoped Sim marks.
    for (const entry of payload.entries)
      if (
        !readsPublishedSimulation("public", entry) &&
        !readsTestbench(viewer, entry)
      )
        delete entry.simVerified;
    return publicSummaryResponse(
      request,
      payload,
      runtime.encodePublishedBody,
      { [GALLERY_READER_HEADER]: galleryReaderScope(viewer) },
    );
  }
  if (
    segments.length === 1 &&
    segments[0] === "submissions" &&
    request.method === "POST"
  ) {
    return handleSubmission(request, env);
  }
  if (
    segments.length === 1 &&
    segments[0] === "recycled" &&
    request.method === "GET"
  ) {
    if (!(await isAdmin(request, env))) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const { payload } = await callGallery(env, "recycled", {});
    return Response.json(payload, {
      headers: { "cache-control": "no-store" },
    });
  }
  if (
    segments.length === 1 &&
    segments[0] === "owner-data" &&
    request.method === "GET"
  ) {
    // The Owner's own accounts only, not every administrator (#1446).
    const user = await sessionUserOf(request, env);
    if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (!user.isOwner)
      return Response.json({ error: "owner-only" }, { status: 403 });
    return Response.json(await ownerData(env, url.searchParams.get("author")), {
      headers: { "cache-control": "no-store" },
    });
  }
  if (
    segments.length === 2 &&
    segments[0] === "owner-data" &&
    segments[1] === "recount" &&
    request.method === "POST"
  ) {
    // The Data tab's Recount: one batch of device counts per request, the
    // community's then each dataset's, resumed from `store` and `after`
    // until `next` is null.
    if (!sameOrigin(request))
      return Response.json({ error: "forbidden" }, { status: 403 });
    const user = await sessionUserOf(request, env);
    if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (!user.isOwner)
      return Response.json({ error: "owner-only" }, { status: 403 });
    const body = (await request.json().catch(() => null)) as {
      store?: unknown;
      after?: unknown;
    } | null;
    const { status, payload } = await recountTransistors(
      env,
      typeof body?.store === "string" ? body.store : "community",
      typeof body?.after === "string" ? body.after : "",
    );
    return Response.json(payload, {
      status,
      headers: { "cache-control": "no-store" },
    });
  }
  if (
    segments.length === 1 &&
    segments[0] === "rejected" &&
    request.method === "GET"
  ) {
    if (!(await isAdmin(request, env))) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const { payload } = await callGallery(env, "rejected", {});
    return Response.json(payload, {
      headers: { "cache-control": "no-store" },
    });
  }
  const maintenance = await routeGalleryMaintenance(
    request,
    env,
    url,
    segments,
  );
  if (maintenance) return maintenance;
  const simulationChecks = await routeSimulationChecks(request, env, segments);
  if (simulationChecks) return simulationChecks;
  if (
    segments.length === 1 &&
    segments[0] === "tags" &&
    request.method === "GET"
  ) {
    // Tag counts follow every filter of the wall except its tag choice;
    // concept counts follow that too. The personal two, and Sim before its
    // mark is public, need the session; the public counts stay a plain read.
    const filters = wallFilters(url);
    if (filters instanceof Response) return filters;
    const viewer =
      filters.attention || filters.liked || filters.sim
        ? await readSession()
        : null;
    if (filters.attention && !viewer)
      return Response.json({ error: "unauthorized" }, { status: 401 });
    const counting = {
      ...filters,
      tags: (url.searchParams.get("tags") ?? "")
        .split(",")
        .filter((tag) => tag.length > 0),
      simOwner: viewer?.isOwner === true,
      simSeat: !!aiSeatOf(viewer),
      isAdmin: viewer?.isAdmin === true,
      viewerId: viewer?.id ?? "",
    };
    const payload = await wallTagCounts(wallStores, counting);
    return publicSummaryResponse(request, payload, runtime.encodePublishedBody);
  }
  if (
    segments.length === 1 &&
    segments[0] === "authors" &&
    request.method === "GET"
  ) {
    const { payload } = await callGallery(env, "authors", {});
    return Response.json(payload, { headers: { "cache-control": "no-store" } });
  }
  const publishing = await routeGalleryPublishing(request, env, segments);
  if (publishing) return publishing;
  if (segments.length === 2 && segments[1] === "preview.svg") {
    const requestedRevision = url.searchParams.get("v");
    // A HEAD request answers from the same copies, so it draws nothing twice.
    const previewCache =
      request.method === "GET" || request.method === "HEAD"
        ? runtime.previewCache === undefined
          ? defaultPreviewCache()
          : runtime.previewCache
        : null;
    // One copy per revision, under the wall's own address, answers whatever
    // address asked. Its bytes are immutable but its publication is not: the
    // tiny access row comes first, so a withdrawn, rejected or deleted entry
    // is never served from the cache and a new drawing replaces the old one.
    if (previewCache) {
      const { status, payload } = await callGallery<{
        status?: string;
        previewRevision?: string;
      }>(env, "preview-access", { id: segments[0] });
      const revision = payload.previewRevision;
      if (status === 200 && payload.status === "public" && revision) {
        const refused = exactRevisionRefusal(url, revision);
        if (refused) return refused;
        const cached = await matchPreviewCache(
          previewCache,
          previewCacheKey(url, segments[0]!, revision),
        );
        const svg = await cached?.text();
        // An entry stored before previews embedded their faces reads as stale.
        if (
          svg !== undefined &&
          !formulaPreviewNeedsRefresh(svg) &&
          (await servedPreview(svg, runtime)).svg === svg
        )
          return readerCopy(
            previewResponse(svg, requestedRevision === revision),
            svg,
            request,
            runtime,
          );
      }
    }
    const { status, payload } = await callGallery<{
      status?: string;
      ownerUserId?: string | null;
      author?: string;
      previewRevision?: string;
      svgText?: string;
      projectText?: string;
    }>(env, "preview", { id: segments[0] });
    if (status !== 200 || !payload.svgText) {
      return Response.json(
        { error: "not-found" },
        { status: 404, headers: { "cache-control": "no-store" } },
      );
    }
    if (payload.status === "public") {
      // A matching revision URL names immutable bytes. Old and unversioned
      // clients still receive the current image, uncached by their reader.
      const currentRevision = payload.previewRevision;
      const refused = exactRevisionRefusal(url, currentRevision);
      if (refused) return refused;
      const immutable =
        typeof currentRevision === "string" &&
        requestedRevision === String(currentRevision);
      const served = await servedPreview(
        await recoverFormulaPreview(payload.svgText, payload.projectText),
        runtime,
      );
      const response = previewResponse(served.svg, immutable);
      // A preview that could not embed is not kept.
      if (currentRevision && served.embedded)
        await storePreviewCache(
          previewCache,
          previewCacheKey(url, segments[0]!, currentRevision),
          previewResponse(served.svg, true),
        );
      return readerCopy(response, served.svg, request, runtime);
    }
    const allowed =
      (await canReview(request, env, readSession)) ||
      readsAsOwner(await readSession(), payload);
    if (!allowed) {
      return Response.json(
        { error: "not-found" },
        { status: 404, headers: { "cache-control": "no-store" } },
      );
    }
    return new Response(
      (
        await servedPreview(
          await recoverFormulaPreview(payload.svgText, payload.projectText),
          runtime,
        )
      ).svg,
      {
        headers: {
          "content-type": "image/svg+xml",
          "cache-control": "no-store",
          "content-security-policy": PREVIEW_POLICY,
        },
      },
    );
  }
  if (segments.length === 1 && request.method === "GET") {
    const reader = await readSession();
    const { status, payload } = await callGallery<{
      entry?: GalleryEntrySummary;
      status?: string;
      ownerUserId?: string | null;
      submitterEmail?: string | null;
      submitterProvider?: string | null;
      projectText?: string;
      testbench?: string | null;
      simulationCheck?: SimulationCheck | null;
    }>(env, "any-entry", { id: segments[0], viewerId: reader?.id ?? "" });
    if (status !== 200) {
      return Response.json({ error: "not-found" }, { status: 404 });
    }
    const publicCard = url.searchParams.get("publicCard") === "1";
    if (publicCard && payload.status !== "public")
      return Response.json({ error: "not-found" }, { status: 404 });
    const curator = !publicCard && (await canReview(request, env, readSession));
    const viewer = publicCard ? null : reader;
    const held = {
      ownerUserId: payload.ownerUserId,
      author: payload.entry?.author,
    };
    if (
      payload.status !== "public" &&
      !curator &&
      !readsAsOwner(viewer, held)
    ) {
      return Response.json({ error: "not-found" }, { status: 404 });
    }
    if (url.searchParams.has("artifact")) return galleryDownload(url, payload);
    const seesAttention =
      viewer &&
      (viewer.isAdmin || viewer.isOwner || viewer.id === payload.ownerUserId);
    if (payload.entry && !seesAttention) {
      delete payload.entry.attention;
      delete payload.entry.assessedPreviewRevision;
    }
    // `summary=1` answers the tile alone — what a link to the wall shows —
    // without the Project Code; with `netlist=spice`, the drawing's netlist
    // alone, as /datasets and Review list it.
    const summary = url.searchParams.get("summary") === "1";
    const download = url.searchParams.get("download") === "1";
    const wantsSpice = url.searchParams.get("netlist") === "spice";
    const netlistAlone = summary && wantsSpice;
    if (wantsSpice) {
      const refused = exactRevisionRefusal(url, payload.entry?.previewRevision);
      if (refused) return refused;
    }
    // Reading a circuit is free and unlimited and never a view: a browser
    // that shows it sends its view itself (`POST /api/gallery/<id>/view`).
    const readsSimulation =
      readsPublishedSimulation(payload.status, payload.entry) ||
      readsTestbench(viewer, held);
    const includeTestbench = !summary && readsSimulation;
    const projectText = summary
      ? ""
      : includeTestbench
        ? withTestbench(payload.projectText ?? "", payload.testbench)
        : withoutTestbench(payload.projectText ?? "");
    const detail = {
      ...(publicCard ? { publicCard: true } : {}),
      ...(publicCard && payload.entry && !summary
        ? {
            measurement: publicMeasurement(
              payload.entry,
              projectText,
              payload.simulationCheck ?? null,
            ),
          }
        : {}),
      rights: payload.entry?.rights ?? galleryRights(segments[0] ?? ""),
      entry: payload.entry && {
        ...payload.entry,
        ...(readsSimulation &&
        simulationCheckPasses(payload.simulationCheck ?? null)
          ? { simVerified: true }
          : {}),
      },
      status: payload.status,
      ownerUserId: payload.ownerUserId ?? null,
      // Traceability data, not feed data: a curator sees who submitted an
      // entry, the public sees only the byline.
      ...(curator
        ? {
            submitterEmail: payload.submitterEmail ?? null,
            submitterProvider: payload.submitterProvider ?? null,
          }
        : {}),
      ...(netlistAlone
        ? { netlist: spiceNetlistOf(payload.projectText ?? "") }
        : {}),
      ...(summary
        ? {}
        : {
            ...(includeTestbench
              ? { simulationCheck: payload.simulationCheck ?? null }
              : {}),
            projectText,
            // Its SPICE netlist on request, for a reader without the
            // editor: the phone's circuit page (2026-10-14).
            ...(wantsSpice
              ? { netlist: spiceNetlistOf(payload.projectText ?? "") }
              : {}),
          }),
    };
    const headers = { "cache-control": "no-store" };
    if (
      download &&
      !summary &&
      payload.status === "public" &&
      !curator &&
      !seesAttention &&
      (!includeTestbench ||
        readsPublishedSimulation(payload.status, payload.entry)) &&
      runtime.encodePublishedBody
    ) {
      return runtime.encodePublishedBody(request, JSON.stringify(detail), {
        headers: { ...headers, "content-type": "application/json" },
      });
    }
    return Response.json(detail, { headers });
  }
  if (
    segments.length === 2 &&
    segments[1] === "presentation" &&
    request.method === "PATCH"
  ) {
    const user = await curatorOf(request, env, readSession);
    if (user instanceof Response) return user;
    // A maintainer, or the Owner.
    if (!user.isAdmin && !user.isOwner)
      return Response.json({ error: "forbidden" }, { status: 403 });
    const change = await readGalleryPresentation(request);
    if (!change)
      return Response.json({ error: "invalid-fields" }, { status: 400 });
    const input = presentationBody(change);
    const commandId =
      request.headers.get("idempotency-key") ?? crypto.randomUUID();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(commandId))
      return Response.json({ error: "invalid-command-id" }, { status: 400 });
    const id = segments[0];
    const { status, payload } = await callGallery<{ superseded?: boolean }>(
      env,
      "lifecycle-command",
      {
        id,
        action: "presentation",
        input,
        commandId,
        user,
        userId: user.id,
        binding: JSON.stringify([id, "presentation", input]),
      },
    );
    return payload.superseded
      ? Response.json({ error: "action-superseded" }, { status: 409 })
      : Response.json(payload, { status });
  }
  if (
    segments.length === 2 &&
    segments[1] === "curation" &&
    request.method === "PATCH"
  ) {
    const user = await curatorOf(request, env, readSession);
    if (user instanceof Response) return user;
    const existing = await callGallery<{ ownerUserId?: string | null }>(
      env,
      "any-entry",
      { id: segments[0] },
    );
    if (existing.status !== 200)
      return Response.json({ error: "not-found" }, { status: 404 });
    const isEntryOwner =
      existing.payload.ownerUserId !== null &&
      existing.payload.ownerUserId === user.id;
    if (!user.isAdmin && !user.isOwner && !isEntryOwner)
      return Response.json({ error: "forbidden" }, { status: 403 });
    const body = await readCurationRequest(request);
    if (body instanceof Response) return body;
    const { status, payload } = await callGallery(env, "curate", {
      ...body,
      id: segments[0],
      userId: user.id,
      at: new Date().toISOString(),
    });
    return Response.json(payload, {
      status,
      headers: { "cache-control": "no-store" },
    });
  }
  if (segments.length === 1 && request.method === "PUT") {
    return handleEntryUpdate(request, env, segments[0]!);
  }
  if (segments.length === 1 && request.method === "PATCH")
    return handleEntryDetails(request, env, segments[0]!);
  if (
    segments.length === 2 &&
    segments[1] === "reject" &&
    request.method === "POST"
  ) {
    if (!sameOrigin(request)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    const reviewer = await sessionUserOf(request, env);
    if (!reviewer?.isAdmin) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const body = (await request.json().catch(() => null)) as {
      reason?: unknown;
      notify?: unknown;
    } | null;
    const reason = fieldText(body?.reason, GALLERY_MAX_REJECT_REASON_LENGTH);
    if (!reason) {
      return Response.json({ error: "invalid-fields" }, { status: 400 });
    }
    const { status, payload } = await callGallery<
      Record<string, unknown> & { author?: RejectionAuthor }
    >(env, "reject", {
      id: segments[0],
      reason,
      at: new Date().toISOString(),
      reviewerId: reviewer.id,
    });
    if (status !== 200) return Response.json(payload, { status });
    const { author, ...rejected } = payload;
    // The curator may email the author the reason; the answer says whether
    // it went, and a failed email leaves the rejection standing.
    if (body?.notify !== true) return Response.json(rejected);
    return Response.json({
      ...rejected,
      emailed: author ? await emailRejection(env, author, reason) : false,
    });
  }
  if (
    segments.length === 2 &&
    segments[0] === "duplicates" &&
    segments[1] === "recycle" &&
    request.method === "POST"
  ) {
    if (!sameOrigin(request)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    const reviewer = await sessionUserOf(request, env);
    if (!reviewer?.isAdmin) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const text = await request.text();
    if (text.length > 32_768) {
      return Response.json({ error: "invalid-fields" }, { status: 400 });
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return Response.json({ error: "invalid-fields" }, { status: 400 });
    }
    const { status, payload } = await callGallery(env, "recycle-duplicates", {
      keep: body?.keep,
      remove: body?.remove,
      at: new Date().toISOString(),
      reviewerId: reviewer.id,
    });
    return Response.json(payload, { status });
  }
  if (segments.length === 2 && request.method === "POST") {
    const [id = "", action] = segments;
    if (action !== "recycle" && action !== "restore") {
      return Response.json({ error: "not-found" }, { status: 404 });
    }
    if (!sameOrigin(request)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    // Admins curate anything. An ordinary owner may withdraw a public entry
    // or restore a voluntary withdrawal, but cannot undo an Owner rejection
    // or an Owner's withdrawal of it (#1540), whoever owns it since.
    const viewer = await readSession();
    const admin = viewer?.isAdmin === true;
    const access = await entryManager(request, env, id, readSession);
    if (!access.found) {
      return Response.json({ error: "not-found" }, { status: 404 });
    }
    if (!admin) {
      if (!access.owner) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      const validOwnerTransition =
        action === "recycle"
          ? access.status === "public"
          : access.status === "recycled" &&
            access.rejectReason === null &&
            !access.withdrawnByCurator;
      if (!validOwnerTransition) {
        return Response.json({ error: "invalid-status" }, { status: 409 });
      }
    }
    const { status, payload } = await callGallery(env, "set-status", {
      id,
      status: action === "recycle" ? "recycled" : "public",
      at: new Date().toISOString(),
      // The Owner withdrawing someone else's entry records it as theirs; an
      // owner's own withdrawal, the Owner's included, stays voluntary.
      ...(action === "recycle" && admin && !access.owner
        ? { reviewerId: viewer.id }
        : {}),
    });
    return Response.json(payload, { status });
  }
  if (segments.length === 1 && request.method === "DELETE") {
    if (!sameOrigin(request)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    // An author owns their own work: removing it is theirs to do, not a
    // favour to ask a curator for. The daily quota counts entries that still
    // exist, so deleting gives the allowance back — that is the point.
    const admin = await isAdmin(request, env, readSession);
    if (!admin) {
      const access = await entryManager(
        request,
        env,
        segments[0]!,
        readSession,
      );
      if (!access.found) {
        return Response.json({ error: "not-found" }, { status: 404 });
      }
      if (!access.owner) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
    }
    const { status, payload } = await callGallery(env, "delete", {
      id: segments[0],
      // The curator's bin keeps its withdraw-then-empty step; an author
      // removing their own entry does it in one.
      requireRecycled: admin,
    });
    return Response.json(payload, { status });
  }
  return Response.json({ error: "not-found" }, { status: 404 });
}
